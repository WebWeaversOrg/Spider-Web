'use strict';

/*
UWM Loan Status Lambda - stage-ready

What this Lambda does
---------------------
1. Parses direct Lambda events and API Gateway / Function URL events
2. Accepts a ready bearer access token from your separate auth Lambda
3. Validates Loan Status request shape before calling UWM
4. Supports both UWM Loan Status operations:
   - POST /public/v1/CurrentStatusForLoans
   - GET  /public/v1/loans/{loanNumber}/loanstatuses
5. Enforces HTTPS and optional outbound host allowlisting
6. Retries once on HTTP 429 (optionally honoring Retry-After)
7. Normalizes UWM responses into a stable Salesforce/AWS-friendly shape
8. Supports deterministic self-tests and mock mode for wiring proof

Why this version is stage-safe
------------------------------
- No silent fallback to a live URL when FORCE_URL_CONFIG=true
- Optional host allowlist so the Lambda can only call approved UWM hosts
- Safer logging with masked loan numbers and no token logging
- Clear normalization for:
  - known loan found
  - empty result / no accessible loan returned
  - invalid loan number
  - unauthorized loan access
  - rate limiting
- Base64 body support for API Gateway
- Converts network/TLS/DNS failures into stable application errors
*/

const https = require('https');
const crypto = require('crypto');

/**
 * ============================================================
 * Constants
 * ============================================================
 */

const DEFAULT_ALLOWED_HEADERS =
  'Content-Type,Authorization,correlationid,correlation-id';
const DEFAULT_ALLOWED_METHODS = 'POST,OPTIONS';
const DEFAULT_ALLOWED_ORIGIN = '*';

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_RETRY_429_DELAY_MS = 30000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60000;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_USER_AGENT = 'uwm-loan-status-staging/1.0';

/**
 * ============================================================
 * Generic helpers
 * ============================================================
 */

/**
 * Build CORS headers once so every response is consistent.
 */
function getCorsHeaders(config) {
  return {
    'Access-Control-Allow-Origin':
      config.allowedOrigin || DEFAULT_ALLOWED_ORIGIN,
    'Access-Control-Allow-Headers':
      config.allowedHeaders || DEFAULT_ALLOWED_HEADERS,
    'Access-Control-Allow-Methods':
      config.allowedMethods || DEFAULT_ALLOWED_METHODS
  };
}

/**
 * Standard JSON response helper.
 */
function jsonResponse(statusCode, payload, config) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      ...getCorsHeaders(config)
    },
    body: JSON.stringify(payload, null, 2)
  };
}

/**
 * Create a typed application error.
 */
function createError(statusCode, message, code, extra = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code || 'APP_ERROR';
  Object.assign(error, extra);
  return error;
}

/**
 * Safely trim string values.
 */
function safeTrim(value) {
  return typeof value === 'string' ? value.trim() : value;
}

/**
 * Convert a value to boolean with a default.
 */
function coerceBoolean(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }

  if (typeof value === 'boolean') {
    return value;
  }

  const normalized = String(value).trim().toLowerCase();

  if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) {
    return true;
  }

  if (['false', '0', 'no', 'n', 'off'].includes(normalized)) {
    return false;
  }

  return defaultValue;
}

/**
 * Convert a value to integer with a default.
 */
function toInteger(value, defaultValue) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

/**
 * Promise-based sleep helper.
 */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Truncate long strings for safe responses and logs.
 */
function truncate(value, maxChars) {
  const text = String(value ?? '');
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}...[truncated]`
    : text;
}

/**
 * Lower-case headers for case-insensitive access.
 */
function lowerCaseHeaders(headers) {
  const result = {};

  Object.entries(headers || {}).forEach(([key, value]) => {
    result[String(key).toLowerCase()] = value;
  });

  return result;
}

/**
 * Mask a loan number for logs.
 */
function maskLoanNumber(loanNumber) {
  const text = String(loanNumber ?? '');

  if (!text) {
    return null;
  }

  if (text.length <= 4) {
    return '*'.repeat(text.length);
  }

  return `${'*'.repeat(Math.max(0, text.length - 4))}${text.slice(-4)}`;
}

/**
 * Pull or generate a correlation ID.
 */
function getCorrelationId(event) {
  const headers = lowerCaseHeaders(event?.headers || {});

  return (
    headers.correlationid ||
    headers['correlation-id'] ||
    headers['x-correlation-id'] ||
    `cid-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
  );
}

/**
 * Parse direct Lambda events and API Gateway payloads.
 */
function parseEvent(event) {
  if (!event) {
    return {};
  }

  if (typeof event.body === 'string') {
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body;

    if (!rawBody.trim()) {
      return {};
    }

    try {
      return JSON.parse(rawBody);
    } catch {
      throw createError(400, 'Request body is not valid JSON.', 'INVALID_JSON');
    }
  }

  if (event.body && typeof event.body === 'object') {
    return event.body;
  }

  return event;
}

/**
 * Safely parse JSON without throwing.
 */
function tryParseJson(value) {
  if (typeof value !== 'string') {
    return null;
  }

  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * Require a non-empty string.
 */
function requireNonEmptyString(value, fieldName) {
  const trimmed = safeTrim(value);

  if (!trimmed || typeof trimmed !== 'string') {
    throw createError(
      400,
      `${fieldName} is required.`,
      'MISSING_REQUIRED_FIELD'
    );
  }

  return trimmed;
}

/**
 * Normalize action aliases.
 */
function normalizeAction(value) {
  const raw = String(value || '').trim().toLowerCase();

  const map = {
    selftest: 'selftest',
    validate: 'validate',
    currentstatus: 'currentStatus',
    'current-status': 'currentStatus',
    batch: 'currentStatus',
    batches: 'currentStatus',
    statushistory: 'statusHistory',
    'status-history': 'statusHistory',
    history: 'statusHistory'
  };

  return map[raw] || raw;
}

/**
 * Normalize lookup mode aliases.
 */
function normalizeLookupMode(value) {
  const raw = String(value || '').trim().toLowerCase();

  const map = {
    currentstatus: 'currentStatus',
    'current-status': 'currentStatus',
    batch: 'currentStatus',
    batches: 'currentStatus',
    statushistory: 'statusHistory',
    'status-history': 'statusHistory',
    history: 'statusHistory'
  };

  return map[raw] || raw;
}

/**
 * Determine whether a value is a plain object.
 */
function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Convert low-level network errors into clearer application errors.
 */
function normalizeNetworkError(error, targetUrl) {
  const host = (() => {
    try {
      return new URL(targetUrl).hostname;
    } catch {
      return targetUrl;
    }
  })();

  if (error?.code === 'ENOTFOUND') {
    return createError(
      502,
      `DNS resolution failed for '${host}'. Confirm the endpoint hostname with UWM or verify whether the host is private/internal only.`,
      'UPSTREAM_DNS_RESOLUTION_FAILED',
      {
        originalCode: error.code
      }
    );
  }

  if (error?.code === 'EAI_AGAIN') {
    return createError(
      502,
      `Temporary DNS resolution failure for '${host}'.`,
      'UPSTREAM_DNS_TEMPORARY_FAILURE',
      {
        originalCode: error.code
      }
    );
  }

  if (error?.code === 'ETIMEDOUT' || error?.code === 'ESOCKETTIMEDOUT') {
    return createError(
      504,
      `Connection to '${host}' timed out.`,
      'UPSTREAM_CONNECTION_TIMEOUT',
      {
        originalCode: error.code
      }
    );
  }

  if (error?.code === 'ECONNREFUSED') {
    return createError(
      502,
      `Connection to '${host}' was refused.`,
      'UPSTREAM_CONNECTION_REFUSED',
      {
        originalCode: error.code
      }
    );
  }

  if (error?.code === 'ECONNRESET') {
    return createError(
      502,
      `Connection to '${host}' was reset.`,
      'UPSTREAM_CONNECTION_RESET',
      {
        originalCode: error.code
      }
    );
  }

  if (
    error?.code === 'CERT_HAS_EXPIRED' ||
    error?.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    error?.code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    error?.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    error?.code === 'ERR_TLS_CERT_ALTNAME_INVALID'
  ) {
    return createError(
      502,
      `TLS validation failed for '${host}'.`,
      'UPSTREAM_TLS_ERROR',
      {
        originalCode: error.code
      }
    );
  }

  return error;
}

/**
 * ============================================================
 * Configuration
 * ============================================================
 */

/**
 * Read Lambda configuration from environment variables.
 */
function getConfig() {
  const allowedHosts = String(process.env.UWM_ALLOWED_HOSTS || '')
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

  return {
    allowedOrigin: safeTrim(process.env.ALLOWED_ORIGIN) || DEFAULT_ALLOWED_ORIGIN,
    allowedHeaders:
      safeTrim(process.env.ALLOWED_HEADERS) || DEFAULT_ALLOWED_HEADERS,
    allowedMethods:
      safeTrim(process.env.ALLOWED_METHODS) || DEFAULT_ALLOWED_METHODS,

    loanStatusUrl: safeTrim(process.env.UWM_LOAN_STATUS_URL) || null,
    loanStatusHistoryUrlTemplate:
      safeTrim(process.env.UWM_LOAN_STATUS_HISTORY_URL_TEMPLATE) || null,
    allowedHosts,

    forceUrlConfig: coerceBoolean(process.env.FORCE_URL_CONFIG, true),
    allowOnlyHttps: coerceBoolean(process.env.ALLOW_ONLY_HTTPS, true),

    timeoutMs: toInteger(process.env.HTTP_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    retry429Once: coerceBoolean(process.env.RETRY_429_ONCE, true),
    retry429DelayMs: toInteger(
      process.env.RETRY_429_DELAY_MS,
      DEFAULT_RETRY_429_DELAY_MS
    ),
    maxRetryDelayMs: toInteger(
      process.env.MAX_RETRY_DELAY_MS,
      DEFAULT_MAX_RETRY_DELAY_MS
    ),
    maxResponseBytes: toInteger(
      process.env.MAX_RESPONSE_BYTES,
      DEFAULT_MAX_RESPONSE_BYTES
    ),

    useMock: coerceBoolean(process.env.USE_MOCK_LOAN_STATUS, false),
    strictValidation: coerceBoolean(process.env.STRICT_VALIDATION, true),

    includeUpstreamError: coerceBoolean(
      process.env.INCLUDE_UPSTREAM_ERROR,
      false
    ),

    logRequestBody: coerceBoolean(process.env.LOG_REQUEST_BODY, false),
    logResponseBody: coerceBoolean(process.env.LOG_RESPONSE_BODY, false),
    maskSensitiveLogs: coerceBoolean(process.env.MASK_SENSITIVE_LOGS, true),

    userAgent: safeTrim(process.env.USER_AGENT) || DEFAULT_USER_AGENT
  };
}

/**
 * Validate config.
 */
function validateConfig(config, options = {}) {
  const { requireLiveUrls = false } = options;

  if (config.timeoutMs <= 0) {
    throw createError(500, 'HTTP_TIMEOUT_MS must be greater than 0.', 'INVALID_CONFIG');
  }

  if (config.maxResponseBytes <= 0) {
    throw createError(500, 'MAX_RESPONSE_BYTES must be greater than 0.', 'INVALID_CONFIG');
  }

  if (!requireLiveUrls) {
    return;
  }

  const missing = [];

  if (!config.loanStatusUrl) {
    missing.push('UWM_LOAN_STATUS_URL');
  }

  if (!config.loanStatusHistoryUrlTemplate) {
    missing.push('UWM_LOAN_STATUS_HISTORY_URL_TEMPLATE');
  }

  if (config.forceUrlConfig && missing.length > 0) {
    throw createError(
      500,
      `Missing required environment variable(s): ${missing.join(', ')}`,
      'MISSING_CONFIG'
    );
  }
}

/**
 * ============================================================
 * Request validation and descriptor building
 * ============================================================
 */

/**
 * Normalize loan number values.
 */
function normalizeLoanNumber(value, fieldName = 'loanNumber') {
  const trimmed = requireNonEmptyString(value, fieldName);

  if (!/^\d{1,20}$/.test(trimmed)) {
    throw createError(
      400,
      `${fieldName} must be a string of 1 to 20 digits.`,
      'INVALID_LOAN_NUMBER'
    );
  }

  return trimmed;
}

/**
 * Validate and normalize a loans array.
 */
function normalizeLoansArray(loans) {
  if (!Array.isArray(loans) || loans.length === 0) {
    throw createError(
      400,
      'loans must be a non-empty array of loan numbers.',
      'INVALID_LOANS_ARRAY'
    );
  }

  return loans.map((loanNumber, index) =>
    normalizeLoanNumber(loanNumber, `loans[${index}]`)
  );
}

/**
 * Resolve the effective action.
 */
function resolveAction(request) {
  const action = normalizeAction(request?.action);

  if (action === 'validate') {
    const lookupMode = normalizeLookupMode(request?.lookupMode);

    if (!lookupMode) {
      throw createError(
        400,
        'lookupMode is required when action is validate.',
        'MISSING_LOOKUP_MODE'
      );
    }

    if (!['currentStatus', 'statusHistory'].includes(lookupMode)) {
      throw createError(
        400,
        `Unsupported lookupMode '${lookupMode}'.`,
        'UNSUPPORTED_LOOKUP_MODE'
      );
    }

    return lookupMode;
  }

  if (!['selftest', 'currentStatus', 'statusHistory'].includes(action)) {
    throw createError(
      400,
      `Unsupported action '${action}'.`,
      'UNSUPPORTED_ACTION'
    );
  }

  return action;
}

/**
 * Build a descriptor describing the UWM request.
 */
function buildRequestDescriptor(action, request, config) {
  if (action === 'currentStatus') {
    const loans = normalizeLoansArray(request?.loans || request?.Loans);

    return {
      action,
      method: 'POST',
      url: requireNonEmptyString(config.loanStatusUrl, 'UWM_LOAN_STATUS_URL'),
      body: { Loans: loans },
      loans,
      summary: {
        loanCount: loans.length,
        firstLoanNumber: loans[0]
      }
    };
  }

  if (action === 'statusHistory') {
    const loanNumber = normalizeLoanNumber(request?.loanNumber || request?.LoanNumber, 'loanNumber');
    const template = requireNonEmptyString(
      config.loanStatusHistoryUrlTemplate,
      'UWM_LOAN_STATUS_HISTORY_URL_TEMPLATE'
    );

    return {
      action,
      method: 'GET',
      url: template.replace('{loanNumber}', encodeURIComponent(loanNumber)),
      body: null,
      loanNumber,
      summary: {
        loanNumber
      }
    };
  }

  throw createError(400, `Unsupported action '${action}'.`, 'UNSUPPORTED_ACTION');
}

/**
 * Enforce HTTPS and allowed hosts.
 */
function validateDescriptorUrl(descriptor, config) {
  let parsedUrl;

  try {
    parsedUrl = new URL(descriptor.url);
  } catch {
    throw createError(500, `Invalid upstream URL '${descriptor.url}'.`, 'INVALID_UPSTREAM_URL');
  }

  if (config.allowOnlyHttps && parsedUrl.protocol !== 'https:') {
    throw createError(
      500,
      `Only HTTPS upstream URLs are allowed. Received '${descriptor.url}'.`,
      'HTTPS_REQUIRED'
    );
  }

  if (
    Array.isArray(config.allowedHosts) &&
    config.allowedHosts.length > 0 &&
    !config.allowedHosts.includes(parsedUrl.hostname.toLowerCase())
  ) {
    throw createError(
      500,
      `Upstream host '${parsedUrl.hostname}' is not in UWM_ALLOWED_HOSTS.`,
      'UPSTREAM_HOST_NOT_ALLOWED'
    );
  }
}

/**
 * ============================================================
 * HTTP
 * ============================================================
 */

/**
 * Perform a raw HTTPS request.
 */
function httpRequest({ method, url, headers, timeoutMs, body, maxResponseBytes }) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);

    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers,
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;

        res.on('data', (chunk) => {
          totalBytes += chunk.length;

          if (totalBytes > maxResponseBytes) {
            req.destroy(
              createError(
                502,
                `Upstream response exceeded MAX_RESPONSE_BYTES (${maxResponseBytes}).`,
                'UPSTREAM_RESPONSE_TOO_LARGE'
              )
            );
            return;
          }

          chunks.push(chunk);
        });

        res.on('end', () => {
          const responseBody = Buffer.concat(chunks).toString('utf8');
          const responseHeaders = lowerCaseHeaders(res.headers || {});

          resolve({
            statusCode: res.statusCode,
            headers: responseHeaders,
            body: responseBody
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(
        createError(
          504,
          `Request timed out after ${timeoutMs}ms.`,
          'UPSTREAM_TIMEOUT'
        )
      );
    });

    req.on('error', reject);

    if (body) {
      req.write(body);
    }

    req.end();
  });
}

/**
 * Resolve retry delay, optionally honoring Retry-After.
 */
function getRetryDelayMs(responseHeaders, config) {
  const retryAfterHeader = responseHeaders?.['retry-after'];

  if (!retryAfterHeader) {
    return config.retry429DelayMs;
  }

  const parsedSeconds = Number.parseInt(String(retryAfterHeader), 10);

  if (Number.isFinite(parsedSeconds) && parsedSeconds >= 0) {
    return Math.min(parsedSeconds * 1000, config.maxRetryDelayMs);
  }

  return config.retry429DelayMs;
}

/**
 * Execute the UWM request and optionally retry once after a 429.
 */
async function executeUwmRequest({ descriptor, accessToken, config, correlationId }) {
  const bodyString =
    descriptor.body === null || descriptor.body === undefined
      ? null
      : JSON.stringify(descriptor.body);

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json, text/plain, */*',
    'X-Correlation-Id': correlationId,
    'User-Agent': config.userAgent
  };

  if (bodyString) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(bodyString);
  }

  if (config.logRequestBody) {
    console.log(`[${correlationId}] loan-status upstream request`, {
      action: descriptor.action,
      method: descriptor.method,
      url: descriptor.url,
      body: descriptor.body
    });
  } else {
    console.log(`[${correlationId}] loan-status upstream request`, {
      action: descriptor.action,
      method: descriptor.method,
      url: descriptor.url,
      loanNumberMasked: descriptor.loanNumber
        ? (config.maskSensitiveLogs
          ? maskLoanNumber(descriptor.loanNumber)
          : descriptor.loanNumber)
        : null,
      loanCount: Array.isArray(descriptor.loans) ? descriptor.loans.length : null,
      firstLoanMasked: Array.isArray(descriptor.loans) && descriptor.loans.length > 0
        ? (config.maskSensitiveLogs
          ? maskLoanNumber(descriptor.loans[0])
          : descriptor.loans[0])
        : null
    });
  }

  const firstResponse = await httpRequest({
    method: descriptor.method,
    url: descriptor.url,
    headers,
    timeoutMs: config.timeoutMs,
    body: bodyString,
    maxResponseBytes: config.maxResponseBytes
  });

  if (
    firstResponse.statusCode === 429 &&
    config.retry429Once &&
    config.retry429DelayMs > 0
  ) {
    const retryDelayMs = getRetryDelayMs(firstResponse.headers, config);

    console.warn(`[${correlationId}] loan-status received 429, retrying once`, {
      retryDelayMs
    });

    await wait(retryDelayMs);

    return httpRequest({
      method: descriptor.method,
      url: descriptor.url,
      headers,
      timeoutMs: config.timeoutMs,
      body: bodyString,
      maxResponseBytes: config.maxResponseBytes
    });
  }

  return firstResponse;
}

/**
 * ============================================================
 * Mock mode
 * ============================================================
 */

/**
 * Mock response generator.
 */
function buildMockUwmResponse(action, request) {
  if (action === 'currentStatus') {
    const loans = normalizeLoansArray(request?.loans || request?.Loans);

    if (coerceBoolean(request?.mockEmpty, false)) {
      return {
        statusCode: 200,
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({ Loans: [] })
      };
    }

    return {
      statusCode: 200,
      headers: {
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        Loans: loans.map((loanNumber, index) => ({
          LoanIdentifier: {
            LoanIdentifierType: 'LenderLoan',
            Value: loanNumber
          },
          LoanStatus: {
            LoanStatusDate: '2026-03-24T12:00:00.000',
            LoanStatusIdentifier: {
              IdentifierOwnerURI: 'uwm.com',
              Value: index === 0
                ? 'Wholesale - File Imported'
                : 'Wholesale - Underwriting'
            }
          }
        }))
      })
    };
  }

  if (action === 'statusHistory') {
    const loanNumber = normalizeLoanNumber(request?.loanNumber || request?.LoanNumber, 'loanNumber');

    if (coerceBoolean(request?.mockInvalidLoan, false)) {
      return {
        statusCode: 404,
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify('Invalid Loan Number')
      };
    }

    if (coerceBoolean(request?.mockForbidden, false)) {
      return {
        statusCode: 403,
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify('User does not have access to Loan Number')
      };
    }

    return {
      statusCode: 200,
      headers: {
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        LoanIdentifier: {
          LoanIdentifierType: 'LenderLoan',
          Value: loanNumber
        },
        LoanStatuses: [
          {
            LoanStatusDate: '2026-03-24T12:00:00.000',
            LoanStatusIdentifier: {
              IdentifierOwnerURI: 'uwm.com',
              Value: 'Wholesale - Underwriting'
            }
          },
          {
            LoanStatusDate: '2026-03-24T10:00:00.000',
            LoanStatusIdentifier: {
              IdentifierOwnerURI: 'uwm.com',
              Value: 'Wholesale - File Imported'
            }
          }
        ]
      })
    };
  }

  throw createError(400, `Unsupported action '${action}' for mock mode.`, 'UNSUPPORTED_ACTION');
}

/**
 * ============================================================
 * Response normalization
 * ============================================================
 */

/**
 * Parse UWM response body.
 */
function parseUwmBody(response) {
  const contentType = lowerCaseHeaders(response?.headers || {})['content-type'] || '';
  const parsedJson = tryParseJson(response?.body);

  return {
    contentType,
    parsed: parsedJson,
    rawBody: response?.body ?? ''
  };
}

/**
 * Extract a useful message from a UWM response.
 */
function extractMessage(parsedBody, rawBody) {
  if (typeof parsedBody === 'string') {
    return parsedBody;
  }

  if (isPlainObject(parsedBody)) {
    if (typeof parsedBody.message === 'string' && parsedBody.message.trim()) {
      return parsedBody.message.trim();
    }

    if (
      typeof parsedBody.error_description === 'string' &&
      parsedBody.error_description.trim()
    ) {
      return parsedBody.error_description.trim();
    }

    if (typeof parsedBody.error === 'string' && parsedBody.error.trim()) {
      return parsedBody.error.trim();
    }
  }

  const trimmedRaw = safeTrim(rawBody);
  return trimmedRaw || null;
}

/**
 * Normalize current status success payload.
 */
function normalizeCurrentStatusSuccess(parsedBody, descriptor) {
  const rawLoans = Array.isArray(parsedBody?.Loans) ? parsedBody.Loans : [];

  const loans = rawLoans.map((loan) => ({
    loanNumber: safeTrim(loan?.LoanIdentifier?.Value) || null,
    loanIdentifierType: safeTrim(loan?.LoanIdentifier?.LoanIdentifierType) || null,
    statusDate: safeTrim(loan?.LoanStatus?.LoanStatusDate) || null,
    status: safeTrim(loan?.LoanStatus?.LoanStatusIdentifier?.Value) || null,
    statusIdentifierOwnerUri:
      safeTrim(loan?.LoanStatus?.LoanStatusIdentifier?.IdentifierOwnerURI) || null
  }));

  const requestedLoans = Array.isArray(descriptor.loans) ? descriptor.loans : [];
  const returnedLoanNumbers = new Set(loans.map((loan) => loan.loanNumber).filter(Boolean));
  const missingLoanNumbers = requestedLoans.filter((loanNumber) => !returnedLoanNumbers.has(loanNumber));

  return {
    mode: 'currentStatus',
    requestedLoanCount: requestedLoans.length,
    returnedLoanCount: loans.length,
    knownLoanFound: loans.length > 0,
    emptyResult: loans.length === 0,
    missingLoanNumbers,
    loans,
    firstLoan: loans[0] || null
  };
}

/**
 * Normalize status history success payload.
 */
function normalizeStatusHistorySuccess(parsedBody, descriptor) {
  const history = Array.isArray(parsedBody?.LoanStatuses)
    ? parsedBody.LoanStatuses.map((entry) => ({
        statusDate: safeTrim(entry?.LoanStatusDate) || null,
        status: safeTrim(entry?.LoanStatusIdentifier?.Value) || null,
        statusIdentifierOwnerUri:
          safeTrim(entry?.LoanStatusIdentifier?.IdentifierOwnerURI) || null
      }))
    : [];

  return {
    mode: 'statusHistory',
    loanNumber: safeTrim(parsedBody?.LoanIdentifier?.Value) || descriptor.loanNumber || null,
    loanIdentifierType:
      safeTrim(parsedBody?.LoanIdentifier?.LoanIdentifierType) || null,
    historyCount: history.length,
    knownLoanFound: history.length > 0,
    emptyResult: history.length === 0,
    latestStatus: history[0] || null,
    history
  };
}

/**
 * Normalize an entire UWM response.
 */
function normalizeUwmResponse({ response, descriptor, config, correlationId }) {
  const parsedBodyInfo = parseUwmBody(response);
  const message = extractMessage(parsedBodyInfo.parsed, parsedBodyInfo.rawBody);
  const statusCode = Number(response?.statusCode || 0);

  const base = {
    success: statusCode >= 200 && statusCode < 300,
    correlationId,
    action: descriptor.action,
    httpStatus: statusCode,
    message,
    normalized: null,
    upstream: {
      contentType: parsedBodyInfo.contentType || null
    }
  };

  if (config.includeUpstreamError || base.success) {
    base.upstream.body = isPlainObject(parsedBodyInfo.parsed) || Array.isArray(parsedBodyInfo.parsed)
      ? parsedBodyInfo.parsed
      : parsedBodyInfo.rawBody || null;
  }

  if (descriptor.action === 'currentStatus') {
    if (statusCode === 200) {
      base.normalized = normalizeCurrentStatusSuccess(parsedBodyInfo.parsed, descriptor);
      base.success = true;
      return base;
    }

    if (statusCode === 429) {
      base.success = false;
      base.code = 'RATE_LIMITED';
      base.normalized = {
        mode: 'currentStatus',
        rateLimited: true,
        retryable: true,
        requestedLoanCount: Array.isArray(descriptor.loans) ? descriptor.loans.length : 0,
        loans: []
      };
      return base;
    }
  }

  if (descriptor.action === 'statusHistory') {
    if (statusCode === 200) {
      base.normalized = normalizeStatusHistorySuccess(parsedBodyInfo.parsed, descriptor);
      base.success = true;
      return base;
    }

    if (statusCode === 403) {
      base.success = false;
      base.code = 'FORBIDDEN_LOAN_ACCESS';
      base.normalized = {
        mode: 'statusHistory',
        loanNumber: descriptor.loanNumber || null,
        unauthorized: true,
        knownLoanFound: false,
        emptyResult: true,
        history: []
      };
      return base;
    }

    if (statusCode === 404) {
      base.success = false;
      base.code = 'INVALID_LOAN_NUMBER';
      base.normalized = {
        mode: 'statusHistory',
        loanNumber: descriptor.loanNumber || null,
        invalidLoanNumber: true,
        knownLoanFound: false,
        emptyResult: true,
        history: []
      };
      return base;
    }

    if (statusCode === 429) {
      base.success = false;
      base.code = 'RATE_LIMITED';
      base.normalized = {
        mode: 'statusHistory',
        loanNumber: descriptor.loanNumber || null,
        rateLimited: true,
        retryable: true,
        history: []
      };
      return base;
    }
  }

  base.success = false;
  base.code = 'UPSTREAM_REQUEST_FAILED';
  base.normalized = {
    mode: descriptor.action,
    retryable: statusCode === 429 || statusCode >= 500
  };

  return base;
}

/**
 * ============================================================
 * Self-tests
 * ============================================================
 */

/**
 * Build a stage-safe self-test payload.
 */
function buildSelfTestPayload(config) {
  const issues = [];

  if (config.forceUrlConfig) {
    if (!config.loanStatusUrl) {
      issues.push('UWM_LOAN_STATUS_URL is not set.');
    }
    if (!config.loanStatusHistoryUrlTemplate) {
      issues.push('UWM_LOAN_STATUS_HISTORY_URL_TEMPLATE is not set.');
    }
  }

  return {
    success: issues.length === 0,
    checks: {
      forceUrlConfig: config.forceUrlConfig,
      allowOnlyHttps: config.allowOnlyHttps,
      strictValidation: config.strictValidation,
      retry429Once: config.retry429Once,
      timeoutMs: config.timeoutMs,
      maxResponseBytes: config.maxResponseBytes,
      hasLoanStatusUrl: !!config.loanStatusUrl,
      hasLoanStatusHistoryUrlTemplate: !!config.loanStatusHistoryUrlTemplate,
      allowedHosts: config.allowedHosts,
      useMock: config.useMock
    },
    issues
  };
}

/**
 * ============================================================
 * Handler
 * ============================================================
 */

exports.handler = async (event) => {
  const correlationId = getCorrelationId(event);
  let config;

  try {
    config = getConfig();

    const request = parseEvent(event);
    const action = resolveAction(request);
    const isValidateOnly = normalizeAction(request?.action) === 'validate';

    if (event?.requestContext?.http?.method === 'OPTIONS') {
      return {
        statusCode: 200,
        headers: getCorsHeaders(config),
        body: ''
      };
    }

    if (action === 'selftest') {
      validateConfig(config, { requireLiveUrls: false });

      return jsonResponse(
        200,
        {
          success: true,
          correlationId,
          action: 'selftest',
          message: 'Loan Status Lambda self-test completed.',
          selfTest: buildSelfTestPayload(config)
        },
        config
      );
    }

    if (!config.useMock) {
      validateConfig(config, { requireLiveUrls: true });
    } else {
      validateConfig(config, { requireLiveUrls: false });
    }

    const descriptor = buildRequestDescriptor(action, request, config);
    validateDescriptorUrl(descriptor, config);

    if (isValidateOnly) {
      return jsonResponse(
        200,
        {
          success: true,
          correlationId,
          action: 'validate',
          message: 'Request shape is valid.',
          descriptor: {
            action: descriptor.action,
            method: descriptor.method,
            url: descriptor.url,
            summary: {
              loanNumberMasked: descriptor.loanNumber
                ? (config.maskSensitiveLogs
                  ? maskLoanNumber(descriptor.loanNumber)
                  : descriptor.loanNumber)
                : null,
              loanCount: Array.isArray(descriptor.loans) ? descriptor.loans.length : null,
              firstLoanMasked: Array.isArray(descriptor.loans) && descriptor.loans.length > 0
                ? (config.maskSensitiveLogs
                  ? maskLoanNumber(descriptor.loans[0])
                  : descriptor.loans[0])
                : null
            }
          }
        },
        config
      );
    }

    let uwmResponse;

    if (config.useMock || coerceBoolean(request?.useMock, false)) {
      uwmResponse = buildMockUwmResponse(action, request);
    } else {
      const accessToken = requireNonEmptyString(request?.accessToken, 'accessToken');

      try {
        uwmResponse = await executeUwmRequest({
          descriptor,
          accessToken,
          config,
          correlationId
        });
      } catch (error) {
        throw normalizeNetworkError(error, descriptor.url);
      }
    }

    if (config.logResponseBody) {
      console.log(`[${correlationId}] loan-status raw response`, {
        statusCode: uwmResponse.statusCode,
        headers: uwmResponse.headers,
        body: uwmResponse.body
      });
    } else {
      console.log(`[${correlationId}] loan-status response received`, {
        statusCode: uwmResponse.statusCode,
        bodyLength: String(uwmResponse.body || '').length,
        contentType:
          lowerCaseHeaders(uwmResponse.headers || {})['content-type'] || null
      });
    }

    const normalized = normalizeUwmResponse({
      response: uwmResponse,
      descriptor,
      config,
      correlationId
    });

    return jsonResponse(
      normalized.success ? 200 : (uwmResponse.statusCode || 502),
      normalized,
      config
    );
  } catch (error) {
    console.error(`[${correlationId}] loan-status failure`, {
      message: error?.message,
      code: error?.code,
      statusCode: error?.statusCode,
      originalCode: error?.originalCode,
      stack: error?.stack
    });

    const safeConfig = config || getConfig();

    return jsonResponse(
      error?.statusCode || 500,
      {
        success: false,
        correlationId,
        code: error?.code || 'UNHANDLED_ERROR',
        message: error?.message || 'Unhandled loan-status error.',
        originalCode: error?.originalCode || null
      },
      safeConfig
    );
  }
};
