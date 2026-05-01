'use strict';

/**
 * Stage-ready UWM TRAC+ Eligibility Lambda
 *
 * Why this version is stage-ready:
 * - Uses Secrets Manager by default for UWM credentials
 * - Supports warm-container token caching to reduce auth churn
 * - Supports refresh-token reuse before falling back to password grant
 * - Retries one time on 429 after the 30-second delay documented by UWM
 * - Keeps request/response logging off by default for safer staging
 * - Normalizes API Gateway and direct Lambda invoke events
 * - Includes self-test, validation-only mode, and mock mode
 * - Converts Secrets Manager failures into clean app errors
 * - Adds upstream request metadata for easier 404/debug investigation
 *
 * Runtime:
 * - Node.js 20.x
 *
 * Dependency:
 * - npm i @aws-sdk/client-secrets-manager
 */

const {
  SecretsManagerClient,
  GetSecretValueCommand,
} = require('@aws-sdk/client-secrets-manager');

/**
 * ============================================================
 * Shared clients / warm-cache
 * ============================================================
 */

// Reuse the Secrets Manager client across invocations.
const secretsClient = new SecretsManagerClient({});

// Reuse auth state across warm Lambda invocations.
// This reduces unnecessary password-grant calls under bursty traffic.
let cachedAuth = {
  accessToken: null,
  accessTokenExpiresAt: 0,
  refreshToken: null,
  refreshTokenExpiresAt: 0,
  resource: null,
};

/**
 * ============================================================
 * Constants
 * ============================================================
 */

const DEFAULT_ALLOWED_ORIGIN = '*';
const DEFAULT_ALLOWED_HEADERS =
  'Content-Type,Authorization,correlationid,correlation-id';
const DEFAULT_ALLOWED_METHODS = 'POST,OPTIONS';

const DEFAULT_HTTP_TIMEOUT_MS = 30000;
const DEFAULT_RETRY_429_DELAY_MS = 30000;

const DEFAULT_UWM_TOKEN_URL = 'https://sso.uwm.com/adfs/oauth2/token';
const DEFAULT_UWM_TRAC_ELIGIBILITY_URL =
  'https://api.uwm.com/instantpricequote/v1/eligibilitywidgetstatus';

// NOTE:
// The TRAC+ guide visibly lists loanTypeId "5" twice.
// To avoid making the Lambda stricter than the guide,
// the allowed values are configurable via env var.
const DEFAULT_ALLOWED_LOAN_TYPE_IDS = '1,2,3,4,5,11';
const DEFAULT_ALLOWED_PROPERTY_TYPE_IDS =
  '22,25,30,32,34,38,48,52,53,54,55,56,57';

const SCOPE_BY_ENV = {
  prod: 'https://api.uwm.com/loanorigination',
  production: 'https://api.uwm.com/loanorigination',
  stage: 'https://api.uwm.com/loanorigination-stg',
  stg: 'https://api.uwm.com/loanorigination-stg',
  'dev-int': 'https://api.uwm.com/loanorigination-int',
  dev: 'https://api.uwm.com/loanorigination-int',
  int: 'https://api.uwm.com/loanorigination-int',
};

/**
 * ============================================================
 * Generic helpers
 * ============================================================
 */

/**
 * Sleep helper for retry flow.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parse boolean env flags safely.
 */
function toBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }

  const normalized = String(value).trim().toLowerCase();
  return ['1', 'true', 'yes', 'y', 'on'].includes(normalized);
}

/**
 * Parse integer env values safely.
 */
function toInteger(value, fallback) {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Build a standard JSON response.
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
        process.env.ALLOWED_METHODS || DEFAULT_ALLOWED_METHODS,
    },
    body: JSON.stringify(payload, null, 2),
  };
}

/**
 * Normalize environment name.
 */
function resolveUwmEnv() {
  return String(process.env.UWM_ENV || 'stage').trim().toLowerCase();
}

/**
 * Resolve the OAuth scope.
 */
function resolveUwmScope() {
  const explicitScope = process.env.UWM_SCOPE;
  if (explicitScope) {
    return explicitScope;
  }

  return SCOPE_BY_ENV[resolveUwmEnv()] || SCOPE_BY_ENV.stage;
}

/**
 * Resolve integer allow-lists from env.
 */
function parseAllowedIdSet(envName, fallbackCsv) {
  const raw = process.env[envName] || fallbackCsv;

  return new Set(
    String(raw)
      .split(',')
      .map((value) => Number.parseInt(value.trim(), 10))
      .filter((value) => Number.isFinite(value))
  );
}

/**
 * Normalize headers to a lower-cased lookup object.
 */
function normalizeHeaders(headers = {}) {
  const normalized = {};

  for (const [key, value] of Object.entries(headers || {})) {
    normalized[String(key).toLowerCase()] = value;
  }

  return normalized;
}

/**
 * Case-insensitive header lookup.
 */
function getHeader(headers, name) {
  return normalizeHeaders(headers)[String(name).toLowerCase()];
}

/**
 * Safely parse JSON.
 */
function safeJsonParse(value, fallback = null) {
  if (typeof value !== 'string') {
    return fallback;
  }

  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * Create a correlation ID.
 */
function buildCorrelationId() {
  return `cid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Redact sensitive fields from objects before logging.
 */
function redactObject(value) {
  if (!value || typeof value !== 'object') {
    return value;
  }

  const cloned = Array.isArray(value) ? [...value] : { ...value };

  const sensitiveKeys = new Set([
    'authorization',
    'auth',
    'password',
    'client_secret',
    'access_token',
    'refresh_token',
    'id_token',
    'token',
  ]);

  for (const key of Object.keys(cloned)) {
    const lower = key.toLowerCase();

    if (sensitiveKeys.has(lower)) {
      cloned[key] = '[REDACTED]';
      continue;
    }

    if (typeof cloned[key] === 'object' && cloned[key] !== null) {
      cloned[key] = redactObject(cloned[key]);
    }
  }

  return cloned;
}

/**
 * Parse API Gateway and direct Lambda events into one normalized shape.
 */
function parseIncomingEvent(event) {
  const method =
    event?.requestContext?.http?.method ||
    event?.httpMethod ||
    event?.method ||
    'DIRECT';

  const path =
    event?.requestContext?.http?.path ||
    event?.path ||
    null;

  const headers = event?.headers || {};
  const rawBody = typeof event?.body === 'string' ? event.body : null;

  let body = {};

  if (typeof event?.body === 'string') {
    body = safeJsonParse(event.body, {});
  } else if (event?.body && typeof event.body === 'object') {
    body = event.body;
  } else if (event && typeof event === 'object') {
    // Direct invoke support:
    // allow top-level action/payload fields without requiring body.
    body = { ...event };
    delete body.headers;
    delete body.requestContext;
    delete body.httpMethod;
    delete body.method;
    delete body.path;
    delete body.body;
  }

  return {
    method: String(method).toUpperCase(),
    path,
    headers,
    body,
    rawBody,
  };
}

/**
 * Normalize the request payload.
 */
function normalizePayload(body = {}) {
  const address =
    body.address ??
    body.subjectAddress ??
    body.zipCode ??
    body.zip ??
    null;

  return {
    address:
      address !== null && address !== undefined ? String(address).trim() : '',
    loanAmount:
      body.loanAmount !== undefined ? Number(body.loanAmount) : NaN,
    loanTypeId:
      body.loanTypeId !== undefined ? Number(body.loanTypeId) : NaN,
    propertyTypeId:
      body.propertyTypeId !== undefined ? Number(body.propertyTypeId) : NaN,
  };
}

/**
 * Very light ZIP check.
 * This allows either a full address containing ZIP or a ZIP-only string.
 */
function containsZip(address) {
  return /\b\d{5}(?:-\d{4})?\b/.test(String(address || ''));
}

/**
 * Validate request payload.
 */
function validatePayload(body = {}, strictValidation = true) {
  const payload = normalizePayload(body);
  const errors = [];

  const allowedLoanTypeIds = parseAllowedIdSet(
    'ALLOWED_LOAN_TYPE_IDS',
    DEFAULT_ALLOWED_LOAN_TYPE_IDS
  );

  const allowedPropertyTypeIds = parseAllowedIdSet(
    'ALLOWED_PROPERTY_TYPE_IDS',
    DEFAULT_ALLOWED_PROPERTY_TYPE_IDS
  );

  if (!payload.address) {
    errors.push('address is required. A ZIP-only string is acceptable.');
  } else if (strictValidation && !containsZip(payload.address)) {
    errors.push(
      'address must include a ZIP Code because the guide says ZIP is required.'
    );
  }

  if (!Number.isFinite(payload.loanAmount) || payload.loanAmount <= 0) {
    errors.push('loanAmount must be a positive number.');
  }

  if (!Number.isInteger(payload.loanTypeId)) {
    errors.push('loanTypeId must be an integer.');
  } else if (strictValidation && !allowedLoanTypeIds.has(payload.loanTypeId)) {
    errors.push(
      `loanTypeId must be one of: ${Array.from(allowedLoanTypeIds)
        .sort((a, b) => a - b)
        .join(', ')}`
    );
  }

  if (!Number.isInteger(payload.propertyTypeId)) {
    errors.push('propertyTypeId must be an integer.');
  } else if (
    strictValidation &&
    !allowedPropertyTypeIds.has(payload.propertyTypeId)
  ) {
    errors.push(
      `propertyTypeId must be one of: ${Array.from(allowedPropertyTypeIds)
        .sort((a, b) => a - b)
        .join(', ')}`
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    payload,
  };
}

/**
 * Truncate large strings for safer logs / debug output.
 */
function truncate(value, maxLength = 800) {
  const text = String(value ?? '');
  return text.length <= maxLength
    ? text
    : `${text.slice(0, maxLength)}...`;
}

/**
 * Helper for throwing structured app errors.
 */
function appError(statusCode, code, message, debug = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  error.debug = debug;
  return error;
}

/**
 * ============================================================
 * Secrets / credentials
 * ============================================================
 */

/**
 * Load UWM credentials.
 *
 * Preferred:
 * - Secrets Manager JSON via UWM_SECRET_ID
 *
 * Fallback:
 * - Plain env vars
 */
async function getUwmCredentials() {
  if (process.env.UWM_SECRET_ID) {
    try {
      const response = await secretsClient.send(
        new GetSecretValueCommand({
          SecretId: process.env.UWM_SECRET_ID,
        })
      );

      const secretString = response.SecretString || '{}';
      const secret = safeJsonParse(secretString, {});

      return {
        username:
          secret.username ||
          secret.UWM_USERNAME ||
          process.env.UWM_USERNAME,
        password:
          secret.password ||
          secret.UWM_PASSWORD ||
          process.env.UWM_PASSWORD,
        clientId:
          secret.client_id ||
          secret.clientId ||
          process.env.UWM_CLIENT_ID,
        clientSecret:
          secret.client_secret ||
          secret.clientSecret ||
          process.env.UWM_CLIENT_SECRET,
      };
    } catch (error) {
      // Convert AWS permission / lookup failures into a clean app error.
      throw appError(
        500,
        'SECRET_READ_FAILED',
        `Unable to read Secrets Manager secret: ${process.env.UWM_SECRET_ID}`,
        {
          awsErrorName: error.name || null,
          awsErrorMessage: error.message || null,
        }
      );
    }
  }

  return {
    username: process.env.UWM_USERNAME,
    password: process.env.UWM_PASSWORD,
    clientId: process.env.UWM_CLIENT_ID,
    clientSecret: process.env.UWM_CLIENT_SECRET,
  };
}

/**
 * Ensure required credentials exist.
 */
function validateCredentials(credentials) {
  const missing = [];

  if (!credentials.username) missing.push('username');
  if (!credentials.password) missing.push('password');
  if (!credentials.clientId) missing.push('clientId');
  if (!credentials.clientSecret) missing.push('clientSecret');

  if (missing.length > 0) {
    throw appError(
      500,
      'MISSING_UWM_CREDENTIALS',
      `Missing required UWM credentials: ${missing.join(', ')}`,
      { missing }
    );
  }
}

/**
 * ============================================================
 * HTTP helpers
 * ============================================================
 */

/**
 * POST form-urlencoded.
 */
async function httpPostForm(
  url,
  formData,
  headers = {},
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...headers,
      },
      body: new URLSearchParams(formData).toString(),
      signal: controller.signal,
    });

    const text = await response.text();

    return {
      status: response.status,
      ok: response.ok,
      headers: Object.fromEntries(response.headers.entries()),
      text,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * POST JSON.
 */
async function httpPostJson(
  url,
  body,
  headers = {},
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await response.text();

    return {
      status: response.status,
      ok: response.ok,
      headers: Object.fromEntries(response.headers.entries()),
      text,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Detect whether a response body looks like HTML.
 */
function looksLikeHtml(text = '', contentType = '') {
  return (
    String(contentType).toLowerCase().includes('text/html') ||
    String(text).trimStart().toLowerCase().startsWith('<!doctype html') ||
    String(text).trimStart().toLowerCase().startsWith('<html')
  );
}

/**
 * ============================================================
 * UWM auth
 * ============================================================
 */

/**
 * Request a new UWM token using password grant.
 */
async function requestPasswordGrant(correlationId) {
  const tokenUrl = process.env.UWM_TOKEN_URL || DEFAULT_UWM_TOKEN_URL;
  const timeoutMs = toInteger(
    process.env.HTTP_TIMEOUT,
    DEFAULT_HTTP_TIMEOUT_MS
  );

  const credentials = await getUwmCredentials();
  validateCredentials(credentials);

  const scope = resolveUwmScope();

  const response = await httpPostForm(
    tokenUrl,
    {
      grant_type: 'password',
      username: credentials.username,
      password: credentials.password,
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      scope,
    },
    {
      correlationid: correlationId,
    },
    timeoutMs
  );

  const contentType = response.headers['content-type'] || '';
  const json = safeJsonParse(response.text, null);

  if (looksLikeHtml(response.text, contentType)) {
    throw appError(
      502,
      'TOKEN_REQUEST_FAILED',
      'UWM token endpoint returned HTML instead of JSON.',
      {
        status: response.status,
        bodySnippet: truncate(response.text),
      }
    );
  }

  if (!response.ok || !json?.access_token) {
    throw appError(
      502,
      'TOKEN_REQUEST_FAILED',
      'Failed to obtain UWM access token.',
      {
        status: response.status,
        body: json || truncate(response.text),
      }
    );
  }

  const now = Date.now();

  cachedAuth = {
    accessToken: json.access_token,
    accessTokenExpiresAt:
      now + Math.max((json.expires_in || 3600) - 60, 30) * 1000,
    refreshToken: json.refresh_token || null,
    refreshTokenExpiresAt: json.refresh_token_expires_in
      ? now +
        Math.max((json.refresh_token_expires_in || 57599) - 60, 30) * 1000
      : 0,
    resource: json.resource || null,
  };

  return cachedAuth.accessToken;
}

/**
 * Request a new UWM token using refresh token.
 */
async function requestRefreshGrant(correlationId) {
  const tokenUrl = process.env.UWM_TOKEN_URL || DEFAULT_UWM_TOKEN_URL;
  const timeoutMs = toInteger(
    process.env.HTTP_TIMEOUT,
    DEFAULT_HTTP_TIMEOUT_MS
  );

  const credentials = await getUwmCredentials();
  validateCredentials(credentials);

  if (
    !cachedAuth.refreshToken ||
    Date.now() >= cachedAuth.refreshTokenExpiresAt
  ) {
    throw appError(
      401,
      'REFRESH_TOKEN_UNAVAILABLE',
      'No valid refresh token is available.'
    );
  }

  const response = await httpPostForm(
    tokenUrl,
    {
      grant_type: 'refresh_token',
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      refresh_token: cachedAuth.refreshToken,
    },
    {
      correlationid: correlationId,
    },
    timeoutMs
  );

  const contentType = response.headers['content-type'] || '';
  const json = safeJsonParse(response.text, null);

  if (looksLikeHtml(response.text, contentType)) {
    throw appError(
      502,
      'REFRESH_REQUEST_FAILED',
      'UWM refresh-token request returned HTML instead of JSON.',
      {
        status: response.status,
        bodySnippet: truncate(response.text),
      }
    );
  }

  if (!response.ok || !json?.access_token) {
    throw appError(
      502,
      'REFRESH_REQUEST_FAILED',
      'Failed to refresh UWM access token.',
      {
        status: response.status,
        body: json || truncate(response.text),
      }
    );
  }

  const now = Date.now();

  cachedAuth.accessToken = json.access_token;
  cachedAuth.accessTokenExpiresAt =
    now + Math.max((json.expires_in || 3600) - 60, 30) * 1000;
  cachedAuth.resource = json.resource || cachedAuth.resource;

  return cachedAuth.accessToken;
}

/**
 * Resolve an access token:
 * 1) Use caller-supplied token, if provided
 * 2) Use warm-cache token, if still valid
 * 3) Try refresh token
 * 4) Fall back to password grant
 */
async function resolveAccessToken(correlationId, providedAccessToken = null) {
  if (providedAccessToken) {
    return providedAccessToken;
  }

  if (cachedAuth.accessToken && Date.now() < cachedAuth.accessTokenExpiresAt) {
    return cachedAuth.accessToken;
  }

  try {
    return await requestRefreshGrant(correlationId);
  } catch {
    return requestPasswordGrant(correlationId);
  }
}

/**
 * ============================================================
 * UWM TRAC+ call
 * ============================================================
 */

/**
 * Call UWM TRAC+ eligibility.
 *
 * Returns:
 * - normal HTTP response fields
 * - requestMeta to make upstream debugging easier
 */
async function callTracEligibility(correlationId, accessToken, payload) {
  const tracUrl =
    process.env.UWM_TRAC_ELIGIBILITY_URL || DEFAULT_UWM_TRAC_ELIGIBILITY_URL;

  const timeoutMs = toInteger(
    process.env.HTTP_TIMEOUT,
    DEFAULT_HTTP_TIMEOUT_MS
  );

  const sendLegacyAuthHeader = toBoolean(
    process.env.SEND_LEGACY_AUTH_HEADER,
    false
  );

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    correlationid: correlationId,
  };

  // The guide examples may vary between "Authorization" and "Auth".
  // Leave the legacy header off by default, but allow it via env flag.
  if (sendLegacyAuthHeader) {
    headers.Auth = `BEARER ${accessToken}`;
  }

  const response = await httpPostJson(tracUrl, payload, headers, timeoutMs);

  return {
    ...response,
    requestMeta: {
      tracUrl,
      legacyAuthHeaderEnabled: sendLegacyAuthHeader,
      sentHeaderNames: Object.keys(headers),
    },
  };
}

/**
 * Normalize success response into a stable app shape.
 */
function normalizeSuccessPayload(upstreamJson) {
  return {
    tracEligibility: upstreamJson?.TracEligibility ?? null,
    tracIneligibleReason: upstreamJson?.TracIneligibleReason ?? '',
    tracFeeAmount: upstreamJson?.TracFeeAmount ?? null,
    tracPlusEligibility: upstreamJson?.TracPlusEligibility ?? null,
    tracPlusIneligibleReason: upstreamJson?.TracPlusIneligibleReason ?? '',
    tracPlusFeeAmount: upstreamJson?.TracPlusFeeAmount ?? null,
    tracPlusCreditAmount: upstreamJson?.TracPlusCreditAmount ?? null,
    county: upstreamJson?.County ?? '',
    tracPlusExpectedSavings: upstreamJson?.TracPlusExpectedSavings ?? null,
    loIncentive: upstreamJson?.LoIncentive ?? '',
    estTitleDocTurnTime: upstreamJson?.EstTitleDocTurnTime ?? '',
    upstream: upstreamJson,
  };
}

/**
 * ============================================================
 * Mock / self-test helpers
 * ============================================================
 */

/**
 * Mock response for safe wiring tests.
 */
function buildMockEligibility(payload) {
  return {
    TracEligibility: true,
    TracIneligibleReason: '',
    TracFeeAmount: 1600.0,
    TracPlusEligibility: true,
    TracPlusIneligibleReason: '',
    TracPlusFeeAmount: 1995.0,
    TracPlusCreditAmount: 500.0,
    County: 'Oakland',
    TracPlusExpectedSavings: 615.32,
    LoIncentive: '9,500 Loan Officer Partner Points',
    EstTitleDocTurnTime: '1 business day or less',
    MockEcho: payload,
  };
}

/**
 * Lightweight self-test that proves local Lambda logic.
 */
function runSelfTest() {
  const results = [];

  // Save original env so self-test does not pollute warm invocations.
  const originalEnv = process.env.UWM_ENV;
  const originalScope = process.env.UWM_SCOPE;

  try {
    // Test 1: scope mapping
    delete process.env.UWM_SCOPE;
    process.env.UWM_ENV = 'stage';

    results.push({
      name: 'resolveUwmScope returns stage scope',
      passed:
        resolveUwmScope() === 'https://api.uwm.com/loanorigination-stg',
    });

    // Test 2: header lookup
    results.push({
      name: 'getHeader is case-insensitive',
      passed:
        getHeader({ CorrelationId: 'abc123' }, 'correlationid') === 'abc123',
    });

    // Test 3: valid payload passes
    const valid = validatePayload(
      {
        address: '123 Main St, Troy, MI 48084',
        loanAmount: 200000,
        loanTypeId: 1,
        propertyTypeId: 22,
      },
      true
    );

    results.push({
      name: 'validation accepts valid payload',
      passed: valid.ok === true,
    });

    // Test 4: invalid ZIP fails
    const invalidZip = validatePayload(
      {
        address: '123 Main St, Troy, MI',
        loanAmount: 200000,
        loanTypeId: 1,
        propertyTypeId: 22,
      },
      true
    );

    results.push({
      name: 'strict validation rejects address without ZIP',
      passed: invalidZip.ok === false,
    });

    // Test 5: redaction works
    const redacted = redactObject({
      Authorization: 'Bearer secret',
      nested: { refresh_token: 'secret2' },
    });

    results.push({
      name: 'redactObject masks secrets',
      passed:
        redacted.Authorization === '[REDACTED]' &&
        redacted.nested.refresh_token === '[REDACTED]',
    });

    return {
      passed: results.every((item) => item.passed),
      testsRun: results.length,
      results,
    };
  } finally {
    // Restore original env values.
    process.env.UWM_ENV = originalEnv;

    if (originalScope === undefined) {
      delete process.env.UWM_SCOPE;
    } else {
      process.env.UWM_SCOPE = originalScope;
    }
  }
}

/**
 * ============================================================
 * Lambda handler
 * ============================================================
 */

exports.handler = async (event) => {
  const request = parseIncomingEvent(event);
  const body = request.body || {};
  const headers = request.headers || {};

  const correlationId =
    body.correlationId ||
    getHeader(headers, 'correlationid') ||
    getHeader(headers, 'correlation-id') ||
    buildCorrelationId();

  const strictValidation = toBoolean(process.env.STRICT_VALIDATION, true);
  const logRequestBody = toBoolean(process.env.LOG_REQUEST_BODY, false);
  const logResponseBody = toBoolean(process.env.LOG_RESPONSE_BODY, false);
  const retry429Once = toBoolean(process.env.RETRY_429_ONCE, true);
  const retry429DelayMs = toInteger(
    process.env.RETRY_429_DELAY_MS,
    DEFAULT_RETRY_429_DELAY_MS
  );
  const useMock = toBoolean(process.env.USE_MOCK_TRAC_ELIGIBILITY, false);

  try {
    // Handle CORS preflight.
    if (request.method === 'OPTIONS') {
      return jsonResponse(204, {
        success: true,
        correlationId,
        message: 'CORS preflight OK.',
      });
    }

    // Only POST is supported for the functional route.
    if (!['POST', 'DIRECT'].includes(request.method)) {
      return jsonResponse(405, {
        success: false,
        correlationId,
        code: 'METHOD_NOT_ALLOWED',
        message: `Unsupported method: ${request.method}`,
      });
    }

    if (logRequestBody) {
      console.log(`[${correlationId}] trac-eligibility request received`, {
        method: request.method,
        path: request.path,
        body: redactObject(body),
      });
    } else {
      console.log(`[${correlationId}] trac-eligibility request received`, {
        method: request.method,
        path: request.path,
        action: body.action || null,
      });
    }

    // Built-in self-test.
    if (String(body.action || '').toLowerCase() === 'selftest') {
      return jsonResponse(200, {
        success: true,
        correlationId,
        action: 'selftest',
        metadata: {
          timeoutMs: toInteger(
            process.env.HTTP_TIMEOUT,
            DEFAULT_HTTP_TIMEOUT_MS
          ),
          retry429Once,
          retry429DelayMs,
          uwmEnv: resolveUwmEnv(),
          uwmScope: resolveUwmScope(),
        },
        selfTest: runSelfTest(),
      });
    }

    // Normalize and validate request payload.
    const validation = validatePayload(body, strictValidation);

    if (
      String(body.action || '').toLowerCase() === 'validate' ||
      String(body.action || '').toLowerCase() === 'validateonly'
    ) {
      return jsonResponse(validation.ok ? 200 : 400, {
        success: validation.ok,
        correlationId,
        action: 'validateOnly',
        validation,
      });
    }

    if (!validation.ok) {
      return jsonResponse(400, {
        success: false,
        correlationId,
        code: 'VALIDATION_FAILED',
        message: 'Request validation failed.',
        validationErrors: validation.errors,
        normalizedPayload: validation.payload,
      });
    }

    // Mock path for safe staging smoke tests.
    if (useMock || String(body.action || '').toLowerCase() === 'mock') {
      const mockData = buildMockEligibility(validation.payload);

      return jsonResponse(200, {
        success: true,
        correlationId,
        env: resolveUwmEnv(),
        mocked: true,
        data: normalizeSuccessPayload(mockData),
      });
    }

    // Real UWM call.
    const accessToken = await resolveAccessToken(
      correlationId,
      body.accessToken
    );

    let upstream = await callTracEligibility(
      correlationId,
      accessToken,
      validation.payload
    );

    // Retry exactly once on 429.
    if (upstream.status === 429 && retry429Once) {
      console.warn(`[${correlationId}] upstream returned 429; retrying once`, {
        retryAfterMs: retry429DelayMs,
      });

      await sleep(retry429DelayMs);

      upstream = await callTracEligibility(
        correlationId,
        accessToken,
        validation.payload
      );
    }

    const contentType = upstream.headers['content-type'] || '';
    const upstreamJson = safeJsonParse(upstream.text, null);

    if (upstream.ok && upstreamJson) {
      const responsePayload = {
        success: true,
        correlationId,
        env: resolveUwmEnv(),
        data: normalizeSuccessPayload(upstreamJson),
      };

      if (logResponseBody) {
        console.log(`[${correlationId}] trac-eligibility upstream success`, {
          status: upstream.status,
          body: redactObject(responsePayload),
        });
      } else {
        console.log(`[${correlationId}] trac-eligibility upstream success`, {
          status: upstream.status,
        });
      }

      return jsonResponse(200, responsePayload);
    }

    // Pass through useful upstream details without leaking secrets.
    const normalizedError = {
      success: false,
      correlationId,
      env: resolveUwmEnv(),
      code:
        upstream.status === 429
          ? 'RATE_LIMIT_EXCEEDED'
          : upstream.status === 400
          ? 'UPSTREAM_VALIDATION_FAILED'
          : upstream.status === 404
          ? 'UPSTREAM_RESOURCE_NOT_FOUND'
          : upstream.status === 500
          ? 'UPSTREAM_INTERNAL_ERROR'
          : 'UPSTREAM_REQUEST_FAILED',
      message:
        upstream.status === 404
          ? 'UWM TRAC+ endpoint was not found.'
          : upstream.status === 429
          ? 'UWM rate limit exceeded.'
          : 'UWM TRAC+ eligibility request failed.',
      upstreamStatus: upstream.status,
      upstreamBody: upstreamJson || truncate(upstream.text),
      upstreamContentType: contentType,
      upstreamUrl: upstream.requestMeta?.tracUrl || null,
      legacyAuthHeaderEnabled:
        upstream.requestMeta?.legacyAuthHeaderEnabled ?? null,
      sentHeaderNames: upstream.requestMeta?.sentHeaderNames || [],
    };

    console.warn(`[${correlationId}] trac-eligibility upstream non-200`, {
      status: upstream.status,
      body: redactObject(normalizedError),
    });

    return jsonResponse(
      [400, 401, 403, 404, 429, 500].includes(upstream.status)
        ? upstream.status
        : 502,
      normalizedError
    );
  } catch (error) {
    console.error(`[${correlationId}] trac-eligibility handler failed`, {
      code: error.code || 'UNHANDLED_ERROR',
      message: error.message,
      debug: redactObject(error.debug || null),
    });

    return jsonResponse(error.statusCode || 500, {
      success: false,
      correlationId,
      code: error.code || 'UNHANDLED_ERROR',
      message: error.message || 'Unexpected error.',
      debug: redactObject(error.debug || null),
    });
  }
};