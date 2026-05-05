'use strict';

/*
UWM Attachment Submission Lambda - stage-ready

Veteran Gamer edition: less panic, more boss-fight telemetry.

What this Lambda does
---------------------
1. Parses direct Lambda events and API Gateway proxy events
2. Accepts an access token from either Authorization header or request body
3. Validates the Attachment Submission request shape
4. Performs local token sanity checks before calling UWM
5. Posts the request to UWM
6. Retries once after a 429 using UWM's documented 30-second backoff
7. Normalizes upstream responses into one stable shape
8. Supports self-tests and mock mode so you can prove wiring before live calls
9. Safely logs JWT claim hints and auth headers for 401 debugging

What this Lambda does NOT do
----------------------------
- Create OAuth tokens
- Verify JWT signatures locally

Additional actions (v2 — document-upload):
- document-upload: POST file to UWM Documents API sub-endpoint, return
  integer documentId for use in subsequent attachment submissions.
  URL pattern: /public/v1/deal/loans/{loanNumber}/documents
  Same auth (Authorization Code grant, same bearer token).
*/

const https = require('https');

/**
 * ============================================================
 * Constants
 * ============================================================
 */

const DEFAULT_ALLOWED_ORIGIN = '*';
const DEFAULT_ALLOWED_HEADERS =
  'Content-Type,Authorization,correlationid,correlation-id';
const DEFAULT_ALLOWED_METHODS = 'POST,OPTIONS';

const DEFAULT_STAGE_SAFE_URL_TEMPLATE =
  'https://api.uwm.com/public/v1/deal/loans/{loanNumber}/condition-attachments-submissions';

const DEFAULT_DOCUMENT_UPLOAD_URL_TEMPLATE =
  'https://api.uwm.com/public/v1/deal/loans/{loanNumber}/documents';

const ALLOWED_DOCUMENT_TYPES = new Set([
  'All Conditions',
  'Underwriter II Conditions',
  'Senior Underwriter Conditions',
  'Project Review Conditions',
  'Disclosures/Compliance Conditions',
  'Master Conditions'
]);

const SENSITIVE_KEYS = new Set([
  'authorization',
  'accesstoken',
  'token',
  'password',
  'clientsecret',
  'client_secret',
  'refresh_token'
]);

/**
 * ============================================================
 * Generic helpers
 * ============================================================
 */

/**
 * Build a consistent API Gateway response.
 */
function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin':
        process.env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN,
      'Access-Control-Allow-Headers':
        process.env.ALLOWED_HEADERS || DEFAULT_ALLOWED_HEADERS,
      'Access-Control-Allow-Methods':
        process.env.ALLOWED_METHODS || DEFAULT_ALLOWED_METHODS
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
 * Safely trim strings.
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
 * Require a non-empty string value.
 */
function requireNonEmptyString(value, fieldName) {
  const trimmed = safeTrim(value);

  if (!trimmed || typeof trimmed !== 'string') {
    throw createError(400, `${fieldName} is required.`, 'MISSING_REQUIRED_FIELD');
  }

  return trimmed;
}

/**
 * Fill a URL template using {token} placeholders.
 */
function fillTemplate(template, tokens) {
  let output = String(template || '');

  for (const [key, value] of Object.entries(tokens || {})) {
    output = output.replaceAll(`{${key}}`, encodeURIComponent(String(value)));
  }

  return output;
}

/**
 * Get a normalized copy of headers.
 */
function normalizeHeaders(headers) {
  const normalized = {};

  for (const [key, value] of Object.entries(headers || {})) {
    normalized[String(key).toLowerCase()] = value;
  }

  return normalized;
}

/**
 * Read a header value case-insensitively.
 */
function getHeaderCaseInsensitive(headers, headerName) {
  const normalized = normalizeHeaders(headers || {});
  return normalized[String(headerName || '').toLowerCase()] ?? null;
}

/**
 * Pull or generate a correlation ID.
 */
function getCorrelationId(event) {
  const headers = normalizeHeaders(event?.headers || {});

  return (
    headers.correlationid ||
    headers['correlation-id'] ||
    `cid-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  );
}

/**
 * Parse direct Lambda events and API Gateway body payloads.
 */
function parseEvent(event) {
  if (!event) {
    return {};
  }

  if (typeof event.body === 'string') {
    const raw = event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body;

    if (!raw.trim()) {
      return {};
    }

    try {
      return JSON.parse(raw);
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
 * Redact sensitive values before writing to logs.
 */
function redactValue(value) {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    if (value.length <= 8) {
      return '[REDACTED]';
    }

    return `${value.slice(0, 4)}...[REDACTED]...${value.slice(-4)}`;
  }

  return '[REDACTED]';
}

/**
 * Recursively redact sensitive keys.
 */
function redactObject(value, parentKey = '') {
  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, parentKey));
  }

  if (!value || typeof value !== 'object') {
    if (SENSITIVE_KEYS.has(String(parentKey).toLowerCase())) {
      return redactValue(value);
    }

    return value;
  }

  const output = {};

  for (const [key, innerValue] of Object.entries(value)) {
    if (SENSITIVE_KEYS.has(String(key).toLowerCase())) {
      output[key] = redactValue(innerValue);
      continue;
    }

    output[key] = redactObject(innerValue, key);
  }

  return output;
}

/**
 * Convert a Unix epoch seconds value to ISO for safer logs.
 */
function epochSecondsToIso(epochSeconds) {
  if (!Number.isFinite(epochSeconds)) {
    return null;
  }

  try {
    return new Date(epochSeconds * 1000).toISOString();
  } catch {
    return null;
  }
}

/**
 * Safely decode the middle section of a JWT without verifying signature.
 * This is ONLY for debugging claim hints. Never trust this for auth decisions.
 */
function decodeJwtClaimsUnsafe(token) {
  try {
    const parts = String(token || '').split('.');

    if (parts.length < 2) {
      return null;
    }

    const base64 = parts[1]
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(Math.ceil(parts[1].length / 4) * 4, '=');

    const json = Buffer.from(base64, 'base64').toString('utf8');
    const payload = JSON.parse(json);

    const exp = Number.isFinite(Number(payload.exp)) ? Number(payload.exp) : null;
    const nbf = Number.isFinite(Number(payload.nbf)) ? Number(payload.nbf) : null;
    const iat = Number.isFinite(Number(payload.iat)) ? Number(payload.iat) : null;
    const nowEpoch = Math.floor(Date.now() / 1000);

    return {
      iss: payload.iss || null,
      aud: payload.aud || null,
      scp: payload.scp || payload.scope || null,
      exp,
      expIso: epochSecondsToIso(exp),
      nbf,
      nbfIso: epochSecondsToIso(nbf),
      iat,
      iatIso: epochSecondsToIso(iat),
      client_id: payload.client_id || payload.azp || null,
      expired: exp !== null ? exp <= nowEpoch : null
    };
  } catch {
    return null;
  }
}

/**
 * Fail fast if the token is obviously expired or aimed at the wrong environment.
 * This is a local sanity check only, not full auth verification.
 */
function validateTokenHintsForEnv(tokenClaims, config) {
  const issues = [];

  if (!tokenClaims) {
    return issues;
  }

  if (tokenClaims.expired === true) {
    issues.push('Access token is expired.');
  }

  if (
    config.uwmEnv === 'stage' &&
    typeof tokenClaims.aud === 'string' &&
    tokenClaims.aud.includes('loanorigination-int')
  ) {
    issues.push(
      'Access token audience is loanorigination-int while UWM_ENV=stage.'
    );
  }

  return issues;
}

/**
 * Normalize action aliases.
 */
function normalizeAction(value) {
  const raw = String(value || '').trim().toLowerCase();

  const map = {
    selftest: 'selftest',
    submit: 'submit',
    attachmentsubmit: 'submit',
    'attachment-submit': 'submit',
    attachmentsubmission: 'submit',
    'document-upload': 'document-upload',
    documentupload: 'document-upload',
    upload: 'document-upload'
  };

  return map[raw] || raw;
}

/**
 * Read Lambda configuration from environment variables.
 */
function getConfig() {
  const retry429Ms =
    process.env.RETRY_429_ONCE_MS ?? process.env.RETRY_429_DELAY_MS;

  return {
    uwmEnv: safeTrim(process.env.UWM_ENV) || 'stage',
    submitUrlTemplate:
      safeTrim(process.env.UWM_ATTACHMENT_SUBMIT_URL_TEMPLATE) ||
      DEFAULT_STAGE_SAFE_URL_TEMPLATE,
    timeoutMs: toInteger(process.env.HTTP_TIMEOUT_MS, 30000),
    retry429Once: coerceBoolean(process.env.RETRY_429_ONCE, true),
    retry429OnceMs: toInteger(retry429Ms, 30000),
    useMock: coerceBoolean(process.env.USE_MOCK_ATTACHMENT_SUBMIT, false),
    strictValidation: coerceBoolean(process.env.STRICT_VALIDATION, true),
    logRequestBody: coerceBoolean(process.env.LOG_REQUEST_BODY, false),
    logResponseBody: coerceBoolean(process.env.LOG_RESPONSE_BODY, false),
    requireAccessToken: coerceBoolean(process.env.REQUIRE_ACCESS_TOKEN, true),
    allowWildcardOriginInStage: coerceBoolean(
      process.env.ALLOW_WILDCARD_ORIGIN_IN_STAGE,
      false
    ),
    logTokenDebug: coerceBoolean(process.env.LOG_TOKEN_DEBUG, false),
    documentUploadUrlTemplate:
      safeTrim(process.env.UWM_DOCUMENT_UPLOAD_URL_TEMPLATE) ||
      DEFAULT_DOCUMENT_UPLOAD_URL_TEMPLATE
  };
}

/**
 * ============================================================
 * Request extraction
 * ============================================================
 */

/**
 * Normalize attachments input from common locations.
 */
function getAttachments(request) {
  if (Array.isArray(request?.attachments)) {
    return request.attachments;
  }

  if (Array.isArray(request?.payload?.attachments)) {
    return request.payload.attachments;
  }

  return null;
}

/**
 * Resolve loan number from common locations.
 */
function getLoanNumber(request) {
  return (
    safeTrim(request?.loanNumber) ||
    safeTrim(request?.payload?.loanNumber) ||
    null
  );
}

/**
 * Pull access token from Authorization header first, then request body.
 */
function getAccessToken(event, request) {
  const headers = normalizeHeaders(event?.headers || {});
  const authHeader = safeTrim(headers.authorization);

  if (authHeader && /^bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^bearer\s+/i, '').trim();
  }

  return safeTrim(request?.accessToken) || safeTrim(request?.payload?.accessToken) || null;
}

/**
 * ============================================================
 * Validation
 * ============================================================
 */

/**
 * Validate a single attachment object.
 */
function validateAttachment(attachment, index, errors) {
  if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) {
    errors.push(`attachments[${index}] must be an object.`);
    return;
  }

  const documentType = safeTrim(attachment.documentType);
  const comments = attachment.comments;
  const files = attachment.files;
  const conditions = attachment.conditions;

  if (!documentType) {
    errors.push(`attachments[${index}].documentType is required.`);
  } else if (!ALLOWED_DOCUMENT_TYPES.has(documentType)) {
    errors.push(
      `attachments[${index}].documentType must be one of: ${Array.from(ALLOWED_DOCUMENT_TYPES).join(', ')}.`
    );
  }

  if (comments !== undefined && typeof comments !== 'string') {
    errors.push(`attachments[${index}].comments must be a string when provided.`);
  }

  if (!Array.isArray(files) || files.length === 0) {
    errors.push(`attachments[${index}].files must be a non-empty array.`);
  } else {
    files.forEach((file, fileIndex) => {
      if (!file || typeof file !== 'object' || Array.isArray(file)) {
        errors.push(`attachments[${index}].files[${fileIndex}] must be an object.`);
        return;
      }

      if (!Number.isInteger(file.documentId) || file.documentId <= 0) {
        errors.push(
          `attachments[${index}].files[${fileIndex}].documentId must be a positive integer.`
        );
      }
    });
  }

  if (!Array.isArray(conditions) || conditions.length === 0) {
    errors.push(`attachments[${index}].conditions must be a non-empty array.`);
  } else {
    conditions.forEach((conditionId, conditionIndex) => {
      if (typeof conditionId !== 'string' || !conditionId.trim()) {
        errors.push(
          `attachments[${index}].conditions[${conditionIndex}] must be a non-empty string.`
        );
      }
    });
  }
}

/**
 * Validate the overall request.
 */
function validateRequest({ action, event, request, config, useMock }) {
  const errors = [];
  const warnings = [];
  const attachments = getAttachments(request);
  const loanNumber = getLoanNumber(request);
  const accessToken = getAccessToken(event, request);

  if (
    action !== 'selftest' &&
    !useMock &&
    config.requireAccessToken &&
    !safeTrim(accessToken)
  ) {
    errors.push('accessToken is required either in Authorization header or request body.');
  }

  if (action === 'submit') {
    if (!loanNumber) {
      errors.push('loanNumber is required.');
    }

    if (!Array.isArray(attachments) || attachments.length === 0) {
      errors.push('attachments must be a non-empty array.');
    } else {
      attachments.forEach((attachment, index) => validateAttachment(attachment, index, errors));
    }
  }

  if (action === 'document-upload') {
    if (!loanNumber) {
      errors.push('loanNumber is required.');
    }

    const file = request?.file;
    if (!file || typeof file !== 'object') {
      errors.push('file is required (object with fileName, contentBase64).');
    } else {
      if (!file.fileName || typeof file.fileName !== 'string') {
        errors.push('file.fileName is required.');
      }
      if (!file.contentBase64 || typeof file.contentBase64 !== 'string') {
        errors.push('file.contentBase64 is required (base64-encoded file content).');
      }
      // Lambda request body limit is ~6MB; base64 adds ~33% overhead
      if (file.contentBase64 && file.contentBase64.length > 7_000_000) {
        errors.push('file exceeds Lambda payload limit. Use S3 pre-signed upload for large files.');
      }
    }
  }

  const allowedOrigin = safeTrim(process.env.ALLOWED_ORIGIN) || DEFAULT_ALLOWED_ORIGIN;

  if (
    config.uwmEnv === 'stage' &&
    allowedOrigin === '*' &&
    !config.allowWildcardOriginInStage
  ) {
    warnings.push(
      'ALLOWED_ORIGIN is set to * while UWM_ENV=stage. Lock this down to your real Salesforce or web origin before live stage testing.'
    );
  }

  return {
    isValid: errors.length === 0,
    errorCount: errors.length,
    warningCount: warnings.length,
    errors,
    warnings
  };
}

/**
 * Build the outbound request descriptor.
 */
function buildRequestDescriptor(action, request, config) {
  const loanNumber = getLoanNumber(request);
  const attachments = getAttachments(request);

  switch (action) {
    case 'submit':
      return {
        action,
        method: 'POST',
        url: fillTemplate(config.submitUrlTemplate, { loanNumber }),
        body: {
          attachments
        }
      };

    case 'document-upload': {
      const file = request?.file || {};
      const fileBuffer = Buffer.from(file.contentBase64 || '', 'base64');
      const fileName = safeTrim(file.fileName) || 'document.pdf';
      const contentType = safeTrim(file.contentType) || 'application/pdf';
      const boundary = `----UWMDoc${Date.now()}${Math.random().toString(36).slice(2, 8)}`;

      // Build multipart/form-data body — standard pattern for file upload APIs
      const parts = [];
      parts.push(`--${boundary}`);
      parts.push(`Content-Disposition: form-data; name="file"; filename="${fileName}"`);
      parts.push(`Content-Type: ${contentType}`);
      parts.push('');

      // Combine text header + binary file content + closing boundary
      const headerBuf = Buffer.from(parts.join('\r\n') + '\r\n', 'utf8');
      const closingBuf = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
      const rawBody = Buffer.concat([headerBuf, fileBuffer, closingBuf]);

      return {
        action,
        method: 'POST',
        url: fillTemplate(config.documentUploadUrlTemplate, { loanNumber }),
        contentType: `multipart/form-data; boundary=${boundary}`,
        rawBody
      };
    }

    default:
      throw createError(400, `Unsupported action '${action}'.`, 'UNSUPPORTED_ACTION');
  }
}

/**
 * ============================================================
 * HTTP execution
 * ============================================================
 */

/**
 * Low-level HTTPS request helper using built-in Node modules only.
 */
function httpRequest({ method, url, headers, timeoutMs, body }) {
  return new Promise((resolve, reject) => {
    let target;

    try {
      target = new URL(url);
    } catch {
      reject(createError(500, `Invalid target URL '${url}'.`, 'INVALID_UPSTREAM_URL'));
      return;
    }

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
        let responseBody = '';

        res.on('data', (chunk) => {
          responseBody += chunk;
        });

        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: responseBody
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });

    req.on('error', (error) => {
      if (error?.code === 'ENOTFOUND') {
        reject(
          createError(
            502,
            `DNS resolution failed for '${target.hostname}'. Confirm the stage endpoint hostname with UWM.`,
            'UPSTREAM_DNS_RESOLUTION_FAILED',
            { originalCode: error.code }
          )
        );
        return;
      }

      if (error?.message?.includes('timed out')) {
        reject(
          createError(504, error.message, 'UPSTREAM_TIMEOUT', {
            originalCode: error.code || 'TIMEOUT'
          })
        );
        return;
      }

      reject(
        createError(502, error.message || 'Upstream request failed.', 'UPSTREAM_REQUEST_FAILED', {
          originalCode: error.code || null
        })
      );
    });

    if (body) {
      req.write(body);
    }

    req.end();
  });
}

/**
 * Execute the UWM request and optionally retry once after a 429.
 */
async function executeUwmRequest({ descriptor, accessToken, config, correlationId }) {
  const bodyString = descriptor.body ? JSON.stringify(descriptor.body) : null;

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json'
  };

  if (descriptor.rawBody) {
    headers['Content-Type'] = descriptor.contentType;
    headers['Content-Length'] = descriptor.rawBody.length;
  } else if (bodyString) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(bodyString);
  }

  const requestLogPayload = {
    action: descriptor.action,
    method: descriptor.method,
    url: descriptor.url,
    body: config.logRequestBody
      ? redactObject(descriptor.body)
      : {
          attachmentCount: Array.isArray(descriptor.body?.attachments)
            ? descriptor.body.attachments.length
            : 0
        }
  };

  console.log(`[${correlationId}] attachment-submit upstream request`, requestLogPayload);

  const requestBody = descriptor.rawBody || bodyString;

  const firstResponse = await httpRequest({
    method: descriptor.method,
    url: descriptor.url,
    headers,
    timeoutMs: config.timeoutMs,
    body: requestBody
  });

  if (
    firstResponse.statusCode === 429 &&
    config.retry429Once &&
    config.retry429OnceMs > 0
  ) {
    console.warn(`[${correlationId}] attachment-submit hit 429; retrying once`, {
      retryAfterMs: config.retry429OnceMs
    });

    await wait(config.retry429OnceMs);

    return httpRequest({
      method: descriptor.method,
      url: descriptor.url,
      headers,
      timeoutMs: config.timeoutMs,
      body: requestBody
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
 * Build deterministic mock responses so stage wiring can be proven safely.
 */
function buildMockUwmResponse(action, request) {
  const attachments = getAttachments(request) || [];
  const submittedDocumentTypes = attachments
    .map((item) => safeTrim(item?.documentType))
    .filter(Boolean);

  const mockOutcome = String(request?.mockOutcome || 'success').trim().toLowerCase();

  if (action === 'document-upload') {
    return {
      statusCode: 200,
      headers: {},
      body: JSON.stringify({
        documentId: 100000 + Math.floor(Math.random() * 99999),
        fileName: request?.file?.fileName || 'mock-document.pdf',
        status: 'uploaded'
      })
    };
  }

  if (action !== 'submit') {
    return {
      statusCode: 400,
      headers: {},
      body: JSON.stringify({
        documentTypes: [],
        errors: [`No mock exists for action '${action}'.`]
      })
    };
  }

  switch (mockOutcome) {
    case 'success':
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          documentTypes: submittedDocumentTypes,
          errors: []
        })
      };

    case 'unprocessable':
      return {
        statusCode: 422,
        headers: {},
        body: JSON.stringify({
          documentTypes: submittedDocumentTypes,
          errors: ['Unprocessable Content']
        })
      };

    case 'badrequest':
      return {
        statusCode: 400,
        headers: {},
        body: JSON.stringify({
          documentTypes: [],
          errors: ['Bad Request']
        })
      };

    default:
      return {
        statusCode: 400,
        headers: {},
        body: JSON.stringify({
          documentTypes: [],
          errors: [`Unsupported mockOutcome '${mockOutcome}'.`]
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
 * Map the upstream status to a stable code.
 */
function mapUpstreamCode(statusCode) {
  switch (statusCode) {
    case 200:
      return 'ATTACHMENT_SUBMIT_OK';
    case 400:
      return 'UPSTREAM_BAD_REQUEST';
    case 401:
      return 'UPSTREAM_UNAUTHORIZED';
    case 403:
      return 'UPSTREAM_FORBIDDEN';
    case 404:
      return 'UPSTREAM_NOT_FOUND';
    case 422:
      return 'UPSTREAM_UNPROCESSABLE_CONTENT';
    case 429:
      return 'UPSTREAM_RATE_LIMIT_EXCEEDED';
    default:
      if (statusCode >= 500) {
        return 'UPSTREAM_SERVER_ERROR';
      }

      return 'UPSTREAM_RESPONSE';
  }
}

/**
 * Convert the UWM response into one stable shape.
 */
function normalizeUwmResponse({ action, response, request, descriptor, correlationId, useMock }) {
  const parsedBody = tryParseJson(response.body) || response.body;
  const documentTypes = Array.isArray(parsedBody?.documentTypes) ? parsedBody.documentTypes : [];
  const errors = Array.isArray(parsedBody?.errors) ? parsedBody.errors : [];
  const attachments = getAttachments(request) || [];

  return {
    success: response.statusCode >= 200 && response.statusCode < 300,
    correlationId,
    action,
    code: mapUpstreamCode(response.statusCode || 0),
    env: safeTrim(process.env.UWM_ENV) || 'stage',
    request: {
      loanNumber: getLoanNumber(request),
      attachmentCount: attachments.length,
      submittedDocumentTypes: attachments
        .map((item) => safeTrim(item?.documentType))
        .filter(Boolean),
      usedMock: useMock
    },
    normalized: {
      fullySubmitted:
        response.statusCode >= 200 && response.statusCode < 300 && errors.length === 0,
      partiallySubmitted:
        response.statusCode >= 200 && response.statusCode < 300 && errors.length > 0,
      rejected: response.statusCode >= 400,
      documentTypes,
      errorCount: errors.length,
      errors
    },
    uwm: {
      httpStatus: response.statusCode,
      method: descriptor?.method || null,
      url: descriptor?.url || null,
      authHint: getHeaderCaseInsensitive(response?.headers, 'www-authenticate'),
      raw: parsedBody
    }
  };
}

/**
 * ============================================================
 * Self-tests
 * ============================================================
 */

/**
 * Run internal self-tests that do not call UWM.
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
    assert(normalizeAction('submit') === 'submit', 'submit alias failed');
    assert(normalizeAction('attachment-submit') === 'submit', 'attachment-submit alias failed');
    assert(normalizeAction('selftest') === 'selftest', 'selftest alias failed');
  });

  record('template replacement works', () => {
    const built = fillTemplate(
      'https://example.com/deal/loans/{loanNumber}/condition-attachments-submissions',
      { loanNumber: '1234567890' }
    );

    assert(
      built ===
        'https://example.com/deal/loans/1234567890/condition-attachments-submissions',
      'template replacement failed'
    );
  });

  record('validation rejects invalid documentType', () => {
    const validation = validateRequest({
      action: 'submit',
      event: { headers: {} },
      request: {
        accessToken: 'fake-token',
        loanNumber: '1234567890',
        attachments: [
          {
            documentType: 'Wrong Type',
            comments: 'hello',
            files: [{ documentId: 1234 }],
            conditions: ['123456789_1_123']
          }
        ]
      },
      config,
      useMock: false
    });

    assert(validation.isValid === false, 'Expected invalid request');
    assert(
      validation.errors.some((item) => item.includes('documentType')),
      'Expected documentType validation error'
    );
  });

  record('validation accepts Authorization header token', () => {
    const validation = validateRequest({
      action: 'submit',
      event: { headers: { Authorization: 'Bearer abc123xyz' } },
      request: {
        loanNumber: '1234567890',
        attachments: [
          {
            documentType: 'Underwriter II Conditions',
            comments: 'GG',
            files: [{ documentId: 1234 }],
            conditions: ['123456789_1_123']
          }
        ]
      },
      config,
      useMock: false
    });

    assert(validation.isValid === true, 'Expected request to be valid');
  });

  record('mock success normalization works', () => {
    const request = {
      action: 'submit',
      loanNumber: '1234567890',
      attachments: [
        {
          documentType: 'Underwriter II Conditions',
          comments: 'Please see page 3 of the tax returns.',
          files: [{ documentId: 1234 }],
          conditions: ['123456789_1_123']
        }
      ]
    };

    const descriptor = buildRequestDescriptor('submit', request, config);
    const response = buildMockUwmResponse('submit', request);
    const normalized = normalizeUwmResponse({
      action: 'submit',
      response,
      request,
      descriptor,
      correlationId: 'selftest',
      useMock: true
    });

    assert(normalized.success === true, 'Expected success=true');
    assert(normalized.normalized.errorCount === 0, 'Expected zero errors');
    assert(
      normalized.normalized.documentTypes[0] === 'Underwriter II Conditions',
      'Expected normalized document type'
    );
  });

  record('token decoder handles non-jwt safely', () => {
    const decoded = decodeJwtClaimsUnsafe('not-a-jwt');
    assert(decoded === null, 'Expected null for non-JWT input');
  });

  record('local token validation flags expired token', () => {
    const issues = validateTokenHintsForEnv(
      {
        aud: 'https://api.uwm.com/loanorigination-stg',
        expired: true
      },
      { uwmEnv: 'stage' }
    );

    assert(issues.includes('Access token is expired.'), 'Expected expired token issue');
  });

  record('local token validation flags int audience in stage', () => {
    const issues = validateTokenHintsForEnv(
      {
        aud: 'https://api.uwm.com/loanorigination-int',
        expired: false
      },
      { uwmEnv: 'stage' }
    );

    assert(
      issues.includes(
        'Access token audience is loanorigination-int while UWM_ENV=stage.'
      ),
      'Expected wrong audience issue'
    );
  });

  return {
    passed: results.every((item) => item.passed),
    testsRun: results.length,
    results
  };
}

/**
 * ============================================================
 * Main Lambda handler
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

    if (String(method).toUpperCase() === 'OPTIONS') {
      return jsonResponse(200, { ok: true, correlationId });
    }

    const request = parseEvent(event);
    const action = normalizeAction(
      request?.action || (Object.keys(request || {}).length === 0 ? 'selftest' : (request?.file ? 'document-upload' : 'submit'))
    );

    if (!action) {
      throw createError(400, 'action is required.', 'MISSING_ACTION');
    }

    console.log(`[${correlationId}] attachment-submit request received`, {
      action,
      env: config.uwmEnv,
      useMockRequest: coerceBoolean(request?.useMock, false),
      useMockEnv: config.useMock
    });

    if (action === 'selftest') {
      const selfTest = runSelfTests(config);

      return jsonResponse(selfTest.passed ? 200 : 500, {
        success: selfTest.passed,
        correlationId,
        action,
        metadata: {
          uwmEnv: config.uwmEnv,
          submitUrlTemplate: config.submitUrlTemplate,
          timeoutMs: config.timeoutMs,
          retry429Once: config.retry429Once,
          retry429OnceMs: config.retry429OnceMs,
          strictValidation: config.strictValidation,
          wildcardOriginAllowedInStage: config.allowWildcardOriginInStage,
          logTokenDebug: config.logTokenDebug
        },
        selfTest
      });
    }

    const useMock = coerceBoolean(request?.useMock, false) || config.useMock;
    const validation = validateRequest({
      action,
      event,
      request,
      config,
      useMock
    });

    if (!validation.isValid) {
      return jsonResponse(422, {
        success: false,
        correlationId,
        action,
        code: 'VALIDATION_FAILED',
        validation
      });
    }

    const descriptor = buildRequestDescriptor(action, request, config);

    let upstreamResponse;

    if (useMock) {
      upstreamResponse = buildMockUwmResponse(action, request);
    } else {
      const accessToken = requireNonEmptyString(
        getAccessToken(event, request),
        'accessToken'
      );

      // Decode the token locally for safe debug hints and fail-fast checks.
      const tokenClaims = decodeJwtClaimsUnsafe(accessToken);

      if (config.logTokenDebug) {
        console.log(`[${correlationId}] attachment-submit token debug`, {
          hasToken: Boolean(accessToken),
          tokenLength: accessToken.length,
          tokenLooksLikeJwt: accessToken.includes('.'),
          tokenClaims
        });
      }

      // Fail fast on obviously bad tokens so we do not waste upstream calls.
      const tokenIssues = validateTokenHintsForEnv(tokenClaims, config);

      if (tokenIssues.length > 0) {
        return jsonResponse(401, {
          success: false,
          correlationId,
          action,
          code: 'LOCAL_TOKEN_VALIDATION_FAILED',
          message: 'Access token failed local validation.',
          tokenIssues,
          tokenClaims: config.logTokenDebug ? tokenClaims : undefined
        });
      }

      upstreamResponse = await executeUwmRequest({
        descriptor,
        accessToken,
        config,
        correlationId
      });

      console.log(`[${correlationId}] attachment-submit upstream auth hint`, {
        statusCode: upstreamResponse.statusCode,
        wwwAuthenticate: getHeaderCaseInsensitive(
          upstreamResponse?.headers,
          'www-authenticate'
        )
      });
    }

    if (config.logResponseBody) {
      console.log(`[${correlationId}] attachment-submit upstream response`, {
        statusCode: upstreamResponse.statusCode,
        body: redactObject(tryParseJson(upstreamResponse.body) || { raw: upstreamResponse.body })
      });
    } else {
      console.log(`[${correlationId}] attachment-submit upstream response`, {
        statusCode: upstreamResponse.statusCode,
        bodyLength: String(upstreamResponse.body || '').length
      });
    }

    const normalized = normalizeUwmResponse({
      action,
      response: upstreamResponse,
      request,
      descriptor,
      correlationId,
      useMock
    });

    return jsonResponse(upstreamResponse.statusCode || 200, normalized);
  } catch (error) {
    console.error(`[${correlationId}] attachment-submit failure`, {
      message: error?.message,
      code: error?.code,
      statusCode: error?.statusCode,
      originalCode: error?.originalCode || null,
      stack: error?.stack
    });

    return jsonResponse(error?.statusCode || 500, {
      success: false,
      correlationId,
      code: error?.code || 'UNHANDLED_ERROR',
      message: error?.message || 'Unhandled attachment-submit error.',
      originalCode: error?.originalCode || null
    });
  }
};