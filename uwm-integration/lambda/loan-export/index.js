'use strict';

/*
UWM Loan Export Lambda - stage-ready

What this Lambda does
---------------------
1. Parses direct Lambda events and API Gateway / Function URL events
2. Accepts a ready bearer access token from your separate auth Lambda
3. Validates the Loan Export request shape
4. POSTs the request to UWM over HTTPS only
5. Retries once on HTTP 429 (optionally honoring Retry-After)
6. Detects successful ULAD XML responses
7. Returns either:
   - normalized JSON metadata + XML preview, or
   - raw XML passthrough for downstream consumers
8. Supports self-tests and deterministic mock mode for proofing wiring

Hardening added for stage
-------------------------
- No silent default to production URL for live calls
- Optional outbound host allowlist
- HTTPS enforcement
- Safer logging with masked loan numbers and no token logging
- Response size guardrail
- Tighter error normalization
- Handles base64-encoded API Gateway bodies
- Converts low-level DNS / socket / TLS failures into stable app errors
*/

const https = require('https');
const crypto = require('crypto');
const {
  safeTrim,
  coerceBoolean,
  toInteger,
  wait,
  truncate,
  lowerCaseHeaders,
  maskLoanNumber,
  getCorrelationId,
  parseEvent,
  tryParseJson,
  requireNonEmptyString,
  isPositiveInteger,
  redactObject,
  redactSensitiveString
} = require('./shared/utils');
// (removed: createError defined locally below; shared/errors doesn't export it)
const response = require('./shared/response');

// Local CORS defaults (originally expected from shared/utils which doesn't export them)
const DEFAULT_ALLOWED_ORIGIN = '*';
const DEFAULT_ALLOWED_HEADERS = 'Content-Type,Authorization,correlationid,correlation-id';

// ── Inlined helpers (originally expected in shared/utils — not exported there) ──
function normalizeAction(action) {
  const normalized = String(action || '').toLowerCase().trim();
  const aliases = {
    'loan-export': 'export',
    'export': 'export',
    'selftest': 'selftest',
    'self-test': 'selftest',
    'validate': 'validate'
  };
  return aliases[normalized] || normalized;
}

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': process.env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN,
      'Access-Control-Allow-Headers': process.env.ALLOWED_HEADERS || DEFAULT_ALLOWED_HEADERS,
      'Access-Control-Allow-Methods': process.env.ALLOWED_METHODS || DEFAULT_ALLOWED_METHODS
    },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  };
}

// createError — factory wrapping UwmError class (originally expected from shared/errors)
const { UwmError } = require('./shared/errors');
function createError(statusCode, message, code, details) {
  return new UwmError(message, statusCode, code || 'INTERNAL_ERROR', details || null);
}
const DEFAULT_ALLOWED_METHODS = 'POST,OPTIONS';

/**
 * ============================================================
 * Constants
 * ============================================================
 */

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_RETRY_429_DELAY_MS = 30000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60000;
const DEFAULT_MAX_XML_PREVIEW_CHARS = 4000;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * ============================================================
 * Generic helpers
 * ============================================================
 */


/**
 * Convert low-level network errors into clearer application errors.
 * This keeps stage responses stable and easier to diagnose.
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

    exportUrl: safeTrim(process.env.UWM_LOAN_EXPORT_URL) || null,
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

    defaultBlobContainer:
      safeTrim(process.env.DEFAULT_BLOB_CONTAINER) || 'loanexport',

    defaultNotifyWhenComplete: coerceBoolean(
      process.env.DEFAULT_NOTIFY_WHEN_COMPLETE,
      false
    ),

    useMock: coerceBoolean(process.env.USE_MOCK_LOAN_EXPORT, false),
    strictValidation: coerceBoolean(process.env.STRICT_VALIDATION, true),
    includeXmlInJson: coerceBoolean(process.env.INCLUDE_XML_IN_JSON, false),
    maxXmlPreviewChars: toInteger(
      process.env.MAX_XML_PREVIEW_CHARS,
      DEFAULT_MAX_XML_PREVIEW_CHARS
    ),
    maxResponseBytes: toInteger(
      process.env.MAX_RESPONSE_BYTES,
      DEFAULT_MAX_RESPONSE_BYTES
    ),

    logRequestBody: coerceBoolean(process.env.LOG_REQUEST_BODY, false),
    logResponseBody: coerceBoolean(process.env.LOG_RESPONSE_BODY, false),
    includeUpstreamErrorBody: coerceBoolean(
      process.env.INCLUDE_UPSTREAM_ERROR_BODY,
      false
    ),
    maskSensitiveLogs: coerceBoolean(process.env.MASK_SENSITIVE_LOGS, true)
  };
}

/**
 * Validate config. Only require URL for live export calls.
 */
function validateConfig(config, options = {}) {
  const { requireExportUrl = false } = options;

  if (requireExportUrl && config.forceUrlConfig && !config.exportUrl) {
    throw createError(
      500,
      'UWM_LOAN_EXPORT_URL is required for live export calls.',
      'CONFIG_ERROR'
    );
  }

  if (!config.exportUrl) {
    return;
  }

  let parsedUrl;

  try {
    parsedUrl = new URL(config.exportUrl);
  } catch {
    throw createError(
      500,
      'UWM_LOAN_EXPORT_URL is not a valid URL.',
      'CONFIG_ERROR'
    );
  }

  if (config.allowOnlyHttps && parsedUrl.protocol !== 'https:') {
    throw createError(
      500,
      'UWM_LOAN_EXPORT_URL must use HTTPS.',
      'CONFIG_ERROR'
    );
  }

  if (
    Array.isArray(config.allowedHosts) &&
    config.allowedHosts.length > 0 &&
    !config.allowedHosts.includes(parsedUrl.hostname.toLowerCase())
  ) {
    throw createError(
      500,
      `UWM_LOAN_EXPORT_URL host '${parsedUrl.hostname}' is not allowlisted.`,
      'CONFIG_ERROR'
    );
  }
}

/**
 * ============================================================
 * Request normalization
 * ============================================================
 */

/**
 * Resolve loanRecordId from common locations.
 */
function getLoanRecordId(request) {
  const value =
    request?.loanRecordId ??
    request?.payload?.loanRecordId ??
    null;

  if (Number.isInteger(value)) {
    return value;
  }

  return Number.parseInt(String(value ?? ''), 10);
}

/**
 * Resolve loanNumber from common locations.
 */
function getLoanNumber(request) {
  return (
    safeTrim(request?.loanNumber) ||
    safeTrim(request?.payload?.loanNumber) ||
    null
  );
}

/**
 * Resolve blobContainer from common locations.
 */
function getBlobContainer(request, config) {
  return (
    safeTrim(request?.blobContainer) ||
    safeTrim(request?.payload?.blobContainer) ||
    config.defaultBlobContainer
  );
}

/**
 * Resolve blobTags from common locations.
 */
function getBlobTags(request) {
  if (Array.isArray(request?.blobTags)) {
    return request.blobTags;
  }

  if (Array.isArray(request?.payload?.blobTags)) {
    return request.payload.blobTags;
  }

  return [];
}

/**
 * Resolve notifyWhenComplete from common locations.
 */
function getNotifyWhenComplete(request, config) {
  if (request?.notifyWhenComplete !== undefined) {
    return coerceBoolean(
      request.notifyWhenComplete,
      config.defaultNotifyWhenComplete
    );
  }

  if (request?.payload?.notifyWhenComplete !== undefined) {
    return coerceBoolean(
      request.payload.notifyWhenComplete,
      config.defaultNotifyWhenComplete
    );
  }

  return config.defaultNotifyWhenComplete;
}

/**
 * Build a normalized request view.
 */
function normalizeInput(request, config) {
  return {
    loanRecordId: getLoanRecordId(request),
    loanNumber: getLoanNumber(request),
    blobContainer: getBlobContainer(request, config),
    blobTags: getBlobTags(request),
    notifyWhenComplete: getNotifyWhenComplete(request, config)
  };
}

/**
 * Validate blobTags collection.
 */
function validateBlobTags(blobTags, errors) {
  if (!Array.isArray(blobTags)) {
    errors.push('blobTags must be an array when provided.');
    return;
  }

  blobTags.forEach((tag, index) => {
    if (!tag || typeof tag !== 'object' || Array.isArray(tag)) {
      errors.push(`blobTags[${index}] must be an object.`);
      return;
    }

    const key = safeTrim(tag.key);
    const value = safeTrim(tag.value);

    if (!key) {
      errors.push(`blobTags[${index}].key is required.`);
    }

    if (!value) {
      errors.push(`blobTags[${index}].value is required.`);
    }

    if (key && key.length > 128) {
      errors.push(`blobTags[${index}].key exceeds 128 characters.`);
    }

    if (value && value.length > 256) {
      errors.push(`blobTags[${index}].value exceeds 256 characters.`);
    }
  });
}

/**
 * Validate the request.
 */
function validateRequest(action, request, config, useMock) {
  const errors = [];
  const warnings = [];

  const normalized = normalizeInput(request, config);

  if (!['selftest', 'validate'].includes(action) && !useMock) {
    if (!safeTrim(request?.accessToken)) {
      errors.push('accessToken is required.');
    }
  }

  if (action === 'export' || action === 'validate') {
    if (!isPositiveInteger(normalized.loanRecordId)) {
      errors.push('loanRecordId is required and must be a positive integer.');
    }

    if (!normalized.loanNumber) {
      errors.push('loanNumber is required.');
    }

    if (
      normalized.loanNumber &&
      config.strictValidation &&
      !/^[A-Za-z0-9\-]+$/.test(normalized.loanNumber)
    ) {
      errors.push(
        'loanNumber contains unsupported characters. Use letters, numbers, or hyphens only.'
      );
    }

    if (!normalized.blobContainer || typeof normalized.blobContainer !== 'string') {
      errors.push('blobContainer is required and must be a string.');
    }

    if (
      normalized.blobContainer &&
      config.strictValidation &&
      !/^[A-Za-z0-9._-]+$/.test(normalized.blobContainer)
    ) {
      errors.push(
        'blobContainer contains unsupported characters. Use letters, numbers, period, underscore, or hyphen only.'
      );
    }

    if (request?.blobTags !== undefined || request?.payload?.blobTags !== undefined) {
      validateBlobTags(normalized.blobTags, errors);
    }

    if (typeof normalized.notifyWhenComplete !== 'boolean') {
      errors.push('notifyWhenComplete must be boolean.');
    }

    if (normalized.notifyWhenComplete === true) {
      warnings.push(
        'notifyWhenComplete=true is unusual for most integrations.'
      );
    }
  }

  return {
    isValid: errors.length === 0,
    errorCount: errors.length,
    warningCount: warnings.length,
    errors,
    warnings,
    normalizedRequest: normalized
  };
}

/**
 * Build the outbound request descriptor.
 */
function buildRequestDescriptor(action, request, config) {
  const normalized = normalizeInput(request, config);

  if (action !== 'export') {
    throw createError(
      400,
      `Unsupported action '${action}'.`,
      'UNSUPPORTED_ACTION'
    );
  }

  return {
    action,
    method: 'POST',
    url: config.exportUrl,
    body: {
      loanRecordId: normalized.loanRecordId,
      loanNumber: normalized.loanNumber,
      blobContainer: normalized.blobContainer,
      blobTags: normalized.blobTags,
      notifyWhenComplete: normalized.notifyWhenComplete
    }
  };
}

/**
 * ============================================================
 * HTTP execution
 * ============================================================
 */

/**
 * Low-level HTTPS request helper.
 */
function httpRequest({ method, url, headers, timeoutMs, body, maxResponseBytes }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);

    const req = https.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        path: `${target.pathname}${target.search}`,
        method,
        headers,
        timeout: timeoutMs
      },
      (res) => {
        const responseHeaders = lowerCaseHeaders(res.headers || {});
        let responseBody = '';
        let responseBytes = 0;

        res.on('data', (chunk) => {
          responseBytes += chunk.length;

          if (responseBytes > maxResponseBytes) {
            req.destroy(
              createError(
                502,
                `Upstream response exceeded ${maxResponseBytes} bytes.`,
                'UPSTREAM_RESPONSE_TOO_LARGE'
              )
            );
            return;
          }

          responseBody += chunk.toString('utf8');
        });

        res.on('end', () => {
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
    Accept: 'application/xml, text/xml, application/octet-stream, */*',
    'X-Correlation-Id': correlationId,
    'User-Agent': 'loan-export-lambda/stage'
  };

  if (bodyString) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(bodyString);
  }

  if (config.logRequestBody) {
    console.log(`[${correlationId}] loan-export upstream request`, {
      action: descriptor.action,
      method: descriptor.method,
      url: descriptor.url,
      body: descriptor.body
    });
  } else {
    console.log(`[${correlationId}] loan-export upstream request`, {
      action: descriptor.action,
      method: descriptor.method,
      url: descriptor.url,
      loanRecordId: descriptor.body?.loanRecordId,
      loanNumberMasked: config.maskSensitiveLogs
        ? maskLoanNumber(descriptor.body?.loanNumber)
        : descriptor.body?.loanNumber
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

    console.warn(`[${correlationId}] loan-export received 429, retrying once`, {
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
 * Build a deterministic sample ULAD XML body for success tests.
 */
function buildMockXml(loanNumber) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<MESSAGE xmlns="http://www.mismo.org/residential/2009/schemas">',
    '  <ABOUT_VERSIONS>',
    '    <ABOUT_VERSION>',
    '      <CreatedDatetime>2026-03-17T10:00:00-04:00</CreatedDatetime>',
    '    </ABOUT_VERSION>',
    '  </ABOUT_VERSIONS>',
    '  <DEAL_SETS>',
    '    <DEAL_SET>',
    '      <DEALS>',
    '        <DEAL>',
    `          <LOAN LoanIdentifier="${loanNumber}" />`,
    '        </DEAL>',
    '      </DEALS>',
    '    </DEAL_SET>',
    '  </DEAL_SETS>',
    '</MESSAGE>'
  ].join('\n');
}

/**
 * Return deterministic mock responses.
 */
function buildMockUwmResponse(action, request) {
  const loanNumber = getLoanNumber(request) || '1234567890';
  const mockOutcome = String(request?.mockOutcome || 'success')
    .trim()
    .toLowerCase();

  if (action !== 'export') {
    return {
      statusCode: 400,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        error: `No mock exists for action '${action}'.`
      })
    };
  }

  switch (mockOutcome) {
    case 'success':
      return {
        statusCode: 200,
        headers: {
          'content-type': 'application/xml',
          'content-disposition': `attachment; filename="ulad_${loanNumber}.xml"`
        },
        body: buildMockXml(loanNumber)
      };

    case 'unauthorized':
      return {
        statusCode: 401,
        headers: { 'content-type': 'text/plain' },
        body: 'Unauthorized'
      };

    case 'badrequest':
      return {
        statusCode: 400,
        headers: { 'content-type': 'text/plain' },
        body: 'Bad Request'
      };

    case 'forbidden':
      return {
        statusCode: 403,
        headers: { 'content-type': 'text/plain' },
        body: 'Forbidden'
      };

    case 'notfound':
      return {
        statusCode: 404,
        headers: { 'content-type': 'text/plain' },
        body: 'Not Found'
      };

    case 'ratelimit':
      return {
        statusCode: 429,
        headers: { 'content-type': 'text/plain', 'retry-after': '1' },
        body: 'Rate limit is exceeded'
      };

    case 'servererror':
      return {
        statusCode: 500,
        headers: { 'content-type': 'text/plain' },
        body: 'Internal Server Error'
      };

    default:
      return {
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          error: `Unsupported mockOutcome '${mockOutcome}'.`
        })
      };
  }
}

/**
 * ============================================================
 * Response normalization
 * ============================================================
 */

/**
 * Detect whether the response looks like XML.
 */
function isXmlResponse(response) {
  const headers = lowerCaseHeaders(response?.headers || {});
  const contentType = String(headers['content-type'] || '').toLowerCase();
  const body = String(response?.body || '').trim();

  return (
    contentType.includes('xml') ||
    body.startsWith('<?xml') ||
    body.startsWith('<MESSAGE')
  );
}

/**
 * Extract a filename from content-disposition.
 */
function getFileNameFromHeaders(response, loanNumber) {
  const headers = lowerCaseHeaders(response?.headers || {});
  const header = String(headers['content-disposition'] || '');
  const match = header.match(/filename="?([^"]+)"?/i);

  if (match && match[1]) {
    return match[1];
  }

  return `ulad_${loanNumber || 'unknown'}.xml`;
}

/**
 * Map upstream status into a stable code.
 */
function mapUpstreamCode(statusCode, xmlDetected) {
  if (statusCode >= 200 && statusCode < 300 && xmlDetected) {
    return 'OK';
  }

  switch (statusCode) {
    case 400:
      return 'UPSTREAM_BAD_REQUEST';
    case 401:
      return 'UPSTREAM_UNAUTHORIZED';
    case 403:
      return 'UPSTREAM_FORBIDDEN';
    case 404:
      return 'UPSTREAM_NOT_FOUND';
    case 429:
      return 'UPSTREAM_RATE_LIMIT';
    case 500:
    case 502:
    case 503:
    case 504:
      return 'UPSTREAM_SERVER_ERROR';
    default:
      return 'UPSTREAM_UNEXPECTED_RESPONSE';
  }
}

/**
 * Normalize the UWM response.
 */
function normalizeUwmResponse({
  response,
  request,
  descriptor,
  config,
  correlationId
}) {
  const loanNumber = getLoanNumber(request) || descriptor?.body?.loanNumber || null;
  const parsedJson = tryParseJson(response.body);
  const xmlDetected = isXmlResponse(response);
  const fileName = getFileNameFromHeaders(response, loanNumber);
  const success =
    response.statusCode >= 200 &&
    response.statusCode < 300 &&
    xmlDetected;

  const upstreamBodyPreview =
    !xmlDetected && response?.body
      ? truncate(response.body, config.maxXmlPreviewChars)
      : null;

  return {
    success,
    correlationId,
    action: descriptor.action,
    code: mapUpstreamCode(response.statusCode, xmlDetected),

    request: {
      loanRecordId: getLoanRecordId(request),
      loanNumber: config.maskSensitiveLogs ? maskLoanNumber(loanNumber) : loanNumber,
      blobContainer: descriptor?.body?.blobContainer || null,
      blobTagCount: Array.isArray(descriptor?.body?.blobTags)
        ? descriptor.body.blobTags.length
        : 0,
      notifyWhenComplete: descriptor?.body?.notifyWhenComplete ?? null,
      usedMock: coerceBoolean(request?.useMock, false)
    },

    normalized: {
      fileName,
      contentType: lowerCaseHeaders(response?.headers || {})['content-type'] || null,
      isXml: xmlDetected,
      xmlLength: xmlDetected ? String(response.body || '').length : 0,
      xmlPreview: xmlDetected
        ? truncate(response.body, config.maxXmlPreviewChars)
        : null,
      message:
        !xmlDetected && typeof parsedJson === 'object'
          ? parsedJson?.message || null
          : !xmlDetected
            ? truncate(response.body, config.maxXmlPreviewChars)
            : null
    },

    uwm: {
      httpStatus: response.statusCode,
      method: descriptor?.method || null,
      url: descriptor?.url || null,
      upstreamBodyPreview:
        config.includeUpstreamErrorBody && !success
          ? upstreamBodyPreview
          : null
    }
  };
}

/**
 * ============================================================
 * Self-tests
 * ============================================================
 */

/**
 * Internal self-tests that do not call UWM.
 */
function runSelfTests(config) {
  const results = [];

  function record(name, fn) {
    try {
      fn();
      results.push({ name, passed: true });
    } catch (error) {
      results.push({
        name,
        passed: false,
        message: error.message
      });
    }
  }

  function assert(condition, message) {
    if (!condition) {
      throw new Error(message);
    }
  }

  record('normalizeAction maps aliases correctly', () => {
    assert(normalizeAction('export') === 'export', 'export alias failed');
    assert(normalizeAction('loan-export') === 'export', 'loan-export alias failed');
    assert(normalizeAction('selftest') === 'selftest', 'selftest alias failed');
  });

  record('validation rejects missing loanRecordId', () => {
    const validation = validateRequest(
      'export',
      { loanNumber: '1234567890' },
      config,
      true
    );

    assert(validation.isValid === false, 'Expected invalid request');
    assert(
      validation.errors.some((x) => x.includes('loanRecordId')),
      'Expected loanRecordId validation error'
    );
  });

  record('blobTags validation rejects missing key', () => {
    const validation = validateRequest(
      'export',
      {
        loanRecordId: 1234567,
        loanNumber: '1234567890',
        blobTags: [{ value: 'abc' }]
      },
      config,
      true
    );

    assert(validation.isValid === false, 'Expected invalid blobTags');
    assert(
      validation.errors.some((x) => x.includes('blobTags[0].key')),
      'Expected blobTags key validation error'
    );
  });

  record('mock success normalizes XML correctly', () => {
    const request = {
      action: 'export',
      loanRecordId: 1234567,
      loanNumber: '1234567890'
    };

    const descriptor = {
      action: 'export',
      method: 'POST',
      url: 'https://example.invalid/GetExportedLoan',
      body: {
        loanRecordId: 1234567,
        loanNumber: '1234567890',
        blobContainer: 'loanexport',
        blobTags: [],
        notifyWhenComplete: false
      }
    };

    const response = buildMockUwmResponse('export', request);
    const normalized = normalizeUwmResponse({
      response,
      request,
      descriptor,
      config,
      correlationId: 'selftest'
    });

    assert(normalized.success === true, 'Expected success=true');
    assert(normalized.normalized.isXml === true, 'Expected XML detection');
    assert(
      normalized.normalized.fileName === 'ulad_1234567890.xml',
      'Expected ULAD file name'
    );
  });

  record('config validation blocks non-https URLs when enabled', () => {
    const badConfig = {
      ...config,
      exportUrl: 'http://example.com/GetExportedLoan',
      allowOnlyHttps: true
    };

    let threw = false;

    try {
      validateConfig(badConfig, { requireExportUrl: true });
    } catch (error) {
      threw = error.code === 'CONFIG_ERROR';
    }

    assert(threw, 'Expected CONFIG_ERROR for non-https URL');
  });

  record('normalizeNetworkError maps ENOTFOUND correctly', () => {
    const mapped = normalizeNetworkError(
      { code: 'ENOTFOUND' },
      'https://biz-loan-export.uwm.com/GetExportedLoan'
    );

    assert(
      mapped.code === 'UPSTREAM_DNS_RESOLUTION_FAILED',
      'Expected DNS resolution error code'
    );
    assert(mapped.statusCode === 502, 'Expected 502 status');
  });

  return {
    passed: results.every((x) => x.passed),
    testsRun: results.length,
    results
  };
}

/**
 * ============================================================
 * Main handler
 * ============================================================
 */

exports.handler = async (event) => {
  const correlationId = getCorrelationId(event);
  const config = getConfig();

  try {
    const method =
      event?.requestContext?.http?.method ||
      event?.httpMethod ||
      'POST';

    if (method === 'OPTIONS') {
      return response.json(200, { ok: true }, config);
    }

    const request = parseEvent(event);
    const action = normalizeAction(
      request?.action || (Object.keys(request || {}).length === 0 ? 'selftest' : 'export')
    );

    console.log(`[${correlationId}] loan-export request received`, {
      action,
      useMockRequest: coerceBoolean(request?.useMock, false),
      useMockEnv: config.useMock
    });

    if (action === 'selftest') {
      const selfTest = runSelfTests(config);

      return jsonResponse(
        selfTest.passed ? 200 : 500,
        {
          success: selfTest.passed,
          correlationId,
          action,
          metadata: {
            timeoutMs: config.timeoutMs,
            retry429Once: config.retry429Once,
            retry429DelayMs: config.retry429DelayMs,
            maxRetryDelayMs: config.maxRetryDelayMs,
            defaultBlobContainer: config.defaultBlobContainer,
            defaultNotifyWhenComplete: config.defaultNotifyWhenComplete,
            exportUrlConfigured: Boolean(config.exportUrl),
            httpsOnly: config.allowOnlyHttps,
            allowedHosts: config.allowedHosts
          },
          selfTest
        },
        config
      );
    }

    const useMock = coerceBoolean(request?.useMock, false) || config.useMock;
    validateConfig(config, { requireExportUrl: !useMock && action === 'export' });

    const validation = validateRequest(action, request, config, useMock);

    if (action === 'validate') {
      return response.json(
        validation.isValid ? 200 : 422,
        {
          success: validation.isValid,
          correlationId,
          action,
          validation
        },
        config
      );
    }

    if (action !== 'export') {
      throw createError(
        400,
        `Unsupported action '${action}'. Use export, validate, or selftest.`,
        'UNSUPPORTED_ACTION'
      );
    }

    if (!validation.isValid) {
      return response.json(
        422,
        {
          success: false,
          correlationId,
          action,
          code: 'VALIDATION_FAILED',
          validation
        },
        config
      );
    }

    const descriptor = buildRequestDescriptor(action, request, config);

    let uwmResponse;

    if (useMock) {
      uwmResponse = buildMockUwmResponse(action, request);
    } else {
      // Require a real bearer token for live calls.
      const accessToken = requireNonEmptyString(request?.accessToken, 'accessToken');

      try {
        uwmResponse = await executeUwmRequest({
          descriptor,
          accessToken,
          config,
          correlationId
        });
      } catch (error) {
        // Re-throw a cleaner stage-friendly network error.
        throw normalizeNetworkError(error, descriptor.url);
      }
    }

    if (config.logResponseBody) {
      console.log(`[${correlationId}] loan-export raw response`, {
        statusCode: uwmResponse.statusCode,
        headers: uwmResponse.headers,
        body: uwmResponse.body
      });
    } else {
      console.log(`[${correlationId}] loan-export response received`, {
        statusCode: uwmResponse.statusCode,
        bodyLength: String(uwmResponse.body || '').length,
        contentType: lowerCaseHeaders(uwmResponse.headers || {})['content-type'] || null
      });
    }

    const normalized = normalizeUwmResponse({
      response: uwmResponse,
      request: {
        ...request,
        useMock
      },
      descriptor,
      config,
      correlationId
    });

    const passthroughXml = coerceBoolean(request?.passthroughXml, false);
    const includeXmlInJson = coerceBoolean(
      request?.includeXmlInJson,
      config.includeXmlInJson
    );

    if (normalized.success && normalized.normalized.isXml && passthroughXml) {
      return response.xml(
        200,
        uwmResponse.body,
        normalized.normalized.fileName,
        config
      );
    }

    const responsePayload = { ...normalized };

    if (normalized.normalized.isXml && includeXmlInJson) {
      responsePayload.normalized.xml = uwmResponse.body;
    }

return response.json(
       normalized.success ? 200 : (uwmResponse.statusCode || 502),
       responsePayload,
       config
     );

  } catch (error) {
    console.error(`[${correlationId}] loan-export failure`, {
      message: error?.message,
      code: error?.code,
      statusCode: error?.statusCode,
      originalCode: error?.originalCode,
      stack: error?.stack
    });

return response.json(
       error?.statusCode || 500,
       {
         success: false,
         correlationId,
         code: error?.code || 'UNHANDLED_ERROR',
         message: error?.message || 'Unhandled loan-export error.',
         originalCode: error?.originalCode || null
       },
       config
     );

  }
};