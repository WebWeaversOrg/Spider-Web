'use strict';

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand } = require('@aws-sdk/lib-dynamodb');

/**
 * ============================================================
 * Shared clients
 * ============================================================
 *
 * Reuse the DynamoDB client across invocations.
 */

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);

/**
 * ============================================================
 * Constants
 * ============================================================
 */

const DEFAULT_ALLOWED_HEADERS =
  'Content-Type,Authorization,correlationid,correlation-id';

const DEFAULT_LOAN_LOOKUP_PK_NAME = 'loanNumber';
const DEFAULT_EASE_BASE_URL = 'https://ease.stage.uwm.com';
const DEFAULT_STAGE_EASE_HOST = 'ease.stage.uwm.com';
const DEFAULT_MAX_BODY_BYTES = 16 * 1024;
const DEFAULT_LOAN_NUMBER_MAX_LEN = 64;
const DEFAULT_OBFUSCATED_ID_REGEX = '^\\d{1,20}$';

/**
 * ============================================================
 * Generic helpers
 * ============================================================
 */

/**
 * Safely trim string values.
 */
function safeTrim(value) {
  return typeof value === 'string' ? value.trim() : value;
}

/**
 * Normalize an optional primitive into a string.
 *
 * This is intentionally tolerant for direct Lambda test events, where users
 * often pass loanNumber as a number instead of a quoted string.
 */
function normalizeOptionalString(value) {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || null;
  }

  if (
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean'
  ) {
    const normalized = String(value).trim();
    return normalized || null;
  }

  return null;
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
 * Convert a value to a positive integer with a default.
 */
function coercePositiveInt(value, defaultValue) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }

  const parsed = Number.parseInt(String(value).trim(), 10);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return defaultValue;
  }

  return parsed;
}

/**
 * Limit string size to keep logs readable and safer.
 */
function safePreview(value, maxLen = 500) {
  const stringValue = String(value ?? '');
  return stringValue.length <= maxLen
    ? stringValue
    : `${stringValue.slice(0, maxLen)}...[truncated]`;
}

/**
 * Create a standard internal error object.
 */
function createHttpError({
  message,
  statusCode = 500,
  responseData = null,
  userMessage = null,
  code = 'APP_ERROR'
}) {
  const error = new Error(message);
  error.httpStatus = statusCode;
  error.responseData = responseData;
  error.userMessage = userMessage || message;
  error.code = code;
  return error;
}

/**
 * Require a non-empty string.
 */
function requireString(value, fieldName, statusCode = 400) {
  const normalized = normalizeOptionalString(value);

  if (!normalized) {
    throw createHttpError({
      message: `Missing required field: ${fieldName}`,
      statusCode,
      userMessage: `Missing required field: ${fieldName}`,
      code: 'MISSING_REQUIRED_FIELD'
    });
  }

  return normalized;
}

/**
 * Remove accidental inline comments from env var strings.
 */
function stripEnvComments(value) {
  const raw = safeTrim(value);

  if (!raw) {
    return '';
  }

  return raw.split('#')[0].trim();
}

/**
 * Compile a regex from env config safely.
 *
 * Supports either:
 * - ^\\d+$
 * - /^\\d+$/
 */
function compileRegex(value, fieldName, fallbackPattern) {
  let raw = stripEnvComments(value) || fallbackPattern;

  if (raw.startsWith('/') && raw.endsWith('/') && raw.length > 2) {
    raw = raw.slice(1, -1);
  }

  try {
    return new RegExp(raw);
  } catch {
    throw createHttpError({
      message: `Invalid regex in ${fieldName}: ${raw}`,
      statusCode: 500,
      userMessage: `${fieldName} is invalid.`,
      code: 'INVALID_ENV_VAR'
    });
  }
}

/**
 * Mask a sensitive ID for logs/responses.
 */
function maskId(value) {
  const raw = normalizeOptionalString(value);

  if (!raw) {
    return null;
  }

  if (raw.length <= 8) {
    return `${raw.slice(0, 2)}***${raw.slice(-2)}`;
  }

  return `${raw.slice(0, 4)}***${raw.slice(-4)}`;
}

/**
 * Mask a loan number for logs.
 */
function maskLoanNumber(value) {
  return maskId(value);
}

/**
 * Build a sanitized debug object.
 */
function sanitizeDebug(debug = {}) {
  return {
    ...debug,
    loanNumber: maskLoanNumber(debug.loanNumber),
    obfuscatedLenderDatabaseId: maskId(debug.obfuscatedLenderDatabaseId),
    obfuscatedLoanRecordId: maskId(debug.obfuscatedLoanRecordId)
  };
}

/**
 * Lower-case all header keys for reliable lookup.
 */
function getNormalizedHeaders(headers) {
  const normalized = {};

  if (!headers || typeof headers !== 'object') {
    return normalized;
  }

  for (const [key, value] of Object.entries(headers)) {
    normalized[String(key).toLowerCase()] = value;
  }

  return normalized;
}

/**
 * Get a header value case-insensitively.
 */
function getHeaderValue(event, headerNames = []) {
  const headers = getNormalizedHeaders(event?.headers);

  for (const name of headerNames) {
    const value = headers[String(name).toLowerCase()];
    if (value !== undefined && value !== null && value !== '') {
      return value;
    }
  }

  return null;
}

/**
 * Sanitize correlation IDs so they are safe for logs and responses.
 */
function sanitizeCorrelationId(value) {
  const raw = normalizeOptionalString(value);

  if (!raw) {
    return null;
  }

  const cleaned = raw.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 128);
  return cleaned || null;
}

/**
 * Pull a correlation ID from headers or generate one.
 */
function getCorrelationId(event) {
  return (
    sanitizeCorrelationId(
      getHeaderValue(event, ['correlationid', 'correlation-id'])
    ) ||
    `cid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
}

/**
 * Detect whether this is a direct Lambda test invocation.
 */
function isDirectInvokeEvent(event) {
  const httpMethod =
    event?.requestContext?.http?.method || event?.httpMethod || null;

  return !httpMethod;
}

/**
 * Resolve request method.
 */
function getMethod(event) {
  return event?.requestContext?.http?.method || event?.httpMethod || 'DIRECT';
}

/**
 * Sanitize a comma-separated header list.
 */
function sanitizeHeaderList(value) {
  const raw = stripEnvComments(value);

  if (!raw) {
    return DEFAULT_ALLOWED_HEADERS;
  }

  const headers = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part) => /^[A-Za-z0-9-]+$/.test(part));

  const uniqueHeaders = [...new Set(headers)];

  return uniqueHeaders.length > 0
    ? uniqueHeaders.join(',')
    : DEFAULT_ALLOWED_HEADERS;
}

/**
 * Sanitize a comma-separated method list.
 */
function sanitizeAllowedMethods(value, enablePostBodyLookup) {
  const raw = stripEnvComments(value);

  if (!raw) {
    return enablePostBodyLookup ? 'GET,POST,OPTIONS' : 'GET,OPTIONS';
  }

  const allowedSet = new Set(['GET', 'POST', 'OPTIONS']);

  const methods = raw
    .split(',')
    .map((part) => part.trim().toUpperCase())
    .filter(Boolean)
    .filter((part) => allowedSet.has(part));

  const uniqueMethods = [...new Set(methods)];

  if (!uniqueMethods.includes('GET')) {
    uniqueMethods.unshift('GET');
  }

  if (!uniqueMethods.includes('OPTIONS')) {
    uniqueMethods.push('OPTIONS');
  }

  if (enablePostBodyLookup && !uniqueMethods.includes('POST')) {
    uniqueMethods.splice(1, 0, 'POST');
  }

  return uniqueMethods.join(',');
}

/**
 * Sanitize and normalize allowed origins from a comma-separated env var.
 *
 * Returns { wildcard: bool, list: string[] }. Single value is treated as a
 * 1-element list; multi-value support added 2026-04-30 to allow sandbox
 * Lightning origins (devsandbox + qatesting) alongside prod.
 */
function sanitizeAllowedOrigins(value, requireHttps) {
  const raw = stripEnvComments(value);

  if (!raw) {
    return { wildcard: false, list: [] };
  }

  if (raw.trim() === '*') {
    return { wildcard: true, list: [] };
  }

  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  const list = [];
  for (const part of parts) {
    if (part === '*') {
      return { wildcard: true, list: [] };
    }

    let parsed;
    try {
      parsed = new URL(part);
    } catch {
      throw createHttpError({
        message: `Invalid ALLOWED_ORIGIN entry: ${part}`,
        statusCode: 500,
        userMessage: 'CORS origin is invalid.',
        code: 'INVALID_ENV_VAR'
      });
    }

    if (requireHttps && parsed.protocol !== 'https:') {
      throw createHttpError({
        message: `ALLOWED_ORIGIN entry must use HTTPS: ${part}`,
        statusCode: 500,
        userMessage: 'CORS origin must use HTTPS.',
        code: 'INSECURE_ENV_VAR'
      });
    }

    list.push(parsed.origin);
  }

  return { wildcard: false, list };
}

/**
 * Pick the allowed origin for the response based on the inbound request's
 * Origin header. Echoes the matching list entry, falls back to the first
 * allowed origin (legacy behavior) if no header match.
 */
function pickAllowedOrigin(allowedOrigins, event) {
  if (!allowedOrigins) {
    return null;
  }

  if (allowedOrigins.wildcard) {
    return '*';
  }

  if (!Array.isArray(allowedOrigins.list) || allowedOrigins.list.length === 0) {
    return null;
  }

  const headers = event?.headers || {};
  const reqOrigin = headers.origin || headers.Origin || headers.ORIGIN || null;

  if (reqOrigin && allowedOrigins.list.includes(reqOrigin)) {
    return reqOrigin;
  }

  return allowedOrigins.list[0];
}

/**
 * Parse request body if present.
 * Supports API Gateway base64-encoded bodies.
 */
function parseJsonBody(event, config) {
  const body = event?.body;

  if (!body) {
    return {};
  }

  if (typeof body === 'object') {
    return body;
  }

  if (typeof body === 'string') {
    let raw = body;

    if (event?.isBase64Encoded) {
      try {
        raw = Buffer.from(body, 'base64').toString('utf8');
      } catch {
        throw createHttpError({
          message: 'Request body base64 decode failed.',
          statusCode: 400,
          userMessage: 'Request body could not be decoded.',
          code: 'INVALID_REQUEST_BODY'
        });
      }
    }

    if (Buffer.byteLength(raw, 'utf8') > config.maxBodyBytes) {
      throw createHttpError({
        message: `Request body exceeds ${config.maxBodyBytes} bytes.`,
        statusCode: 413,
        userMessage: 'Request body is too large.',
        code: 'REQUEST_BODY_TOO_LARGE'
      });
    }

    if (!raw.trim()) {
      return {};
    }

    try {
      return JSON.parse(raw);
    } catch {
      throw createHttpError({
        message: 'Request body is not valid JSON.',
        statusCode: 400,
        userMessage: 'Request body is not valid JSON.',
        code: 'INVALID_REQUEST_BODY'
      });
    }
  }

  return {};
}

/**
 * Build standard API Gateway JSON response.
 */
function jsonResponse(statusCode, payload, config = null) {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  };

  const allowedOrigin = config?.allowedOrigin || null;

  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
    headers['Access-Control-Allow-Headers'] =
      config?.allowedHeaders || DEFAULT_ALLOWED_HEADERS;
    headers['Access-Control-Allow-Methods'] =
      config?.allowedMethods ||
      (config?.enablePostBodyLookup ? 'GET,POST,OPTIONS' : 'GET,OPTIONS');
  }

  return {
    statusCode,
    headers,
    body: JSON.stringify(payload, null, 2)
  };
}

/**
 * Standardized sanitized error response.
 *
 * By default, stage should not leak debug context to callers.
 * Turn on INCLUDE_ERROR_DEBUG only when actively troubleshooting.
 */
function buildErrorResponse(error, correlationId, step, debug = {}, config = null) {
  const statusCode = error?.httpStatus || 500;

  const payload = {
    success: false,
    correlationId,
    step,
    code: error?.code || 'UNHANDLED_ERROR',
    message: error?.userMessage || 'Unhandled error.'
  };

  if (config?.includeErrorDebug) {
    payload.debug = sanitizeDebug(debug);
  }

  return jsonResponse(statusCode, payload, config);
}

/**
 * ============================================================
 * Config
 * ============================================================
 */

/**
 * Load and validate environment config.
 */
function getConfig() {
  const requireHttps = coerceBoolean(process.env.REQUIRE_HTTPS, true);
  const enablePostBodyLookup = coerceBoolean(
    process.env.ENABLE_POST_BODY_LOOKUP,
    false
  );

  const config = {
    loanLookupTable: normalizeOptionalString(process.env.LOAN_LOOKUP_TABLE),
    loanLookupPkName:
      normalizeOptionalString(process.env.LOAN_LOOKUP_PK_NAME) ||
      DEFAULT_LOAN_LOOKUP_PK_NAME,

    /**
     * Optional composite-key support.
     *
     * If your DynamoDB table has a sort key, set both values.
     * If it does not, leave both unset.
     */
    loanLookupSkName: normalizeOptionalString(process.env.LOAN_LOOKUP_SK_NAME),
    loanLookupSkValue: normalizeOptionalString(process.env.LOAN_LOOKUP_SK_VALUE),

    easeBaseUrl:
      normalizeOptionalString(process.env.EASE_BASE_URL) || DEFAULT_EASE_BASE_URL,
    stageEaseHost:
      normalizeOptionalString(process.env.STAGE_EASE_HOST) ||
      DEFAULT_STAGE_EASE_HOST,

    allowWildcardOrigin: coerceBoolean(
      process.env.ALLOW_WILDCARD_ORIGIN,
      false
    ),
    allowedOrigins: sanitizeAllowedOrigins(process.env.ALLOWED_ORIGIN, requireHttps),
    allowedHeaders: sanitizeHeaderList(process.env.ALLOWED_HEADERS),
    allowedMethods: sanitizeAllowedMethods(
      process.env.ALLOWED_METHODS,
      enablePostBodyLookup
    ),

    enableDirectIdMode: coerceBoolean(process.env.ENABLE_DIRECT_ID_MODE, false),
    enablePostBodyLookup,
    enableSelfTest: coerceBoolean(process.env.ENABLE_SELF_TEST, true),

    includeObfuscatedIdsInResponse: coerceBoolean(
      process.env.INCLUDE_OBFUSCATED_IDS_IN_RESPONSE,
      false
    ),
    includeErrorDebug: coerceBoolean(process.env.INCLUDE_ERROR_DEBUG, false),
    logResponsePayload: coerceBoolean(process.env.LOG_RESPONSE_PAYLOAD, false),
    logStackTraces: coerceBoolean(process.env.LOG_STACK_TRACES, false),

    consistentRead: coerceBoolean(process.env.CONSISTENT_READ, true),
    requireHttps,
    requireStageEaseHost: coerceBoolean(
      process.env.REQUIRE_STAGE_EASE_HOST,
      true
    ),

    maxBodyBytes: coercePositiveInt(
      process.env.MAX_BODY_BYTES,
      DEFAULT_MAX_BODY_BYTES
    ),

    /**
     * Loan numbers are lookup keys here, not business-rule validated values.
     * Keep this intentionally loose.
     */
    loanNumberMaxLen: coercePositiveInt(
      process.env.LOAN_NUMBER_MAX_LEN,
      DEFAULT_LOAN_NUMBER_MAX_LEN
    ),

    /**
     * Stored/direct obfuscated IDs remain stricter by default.
     */
    obfuscatedIdRegex: compileRegex(
      process.env.OBFUSCATED_ID_REGEX,
      'OBFUSCATED_ID_REGEX',
      DEFAULT_OBFUSCATED_ID_REGEX
    )
  };

  validateConfig(config);
  return config;
}

/**
 * Validate environment configuration.
 */
function validateConfig(config) {
  if (!config.loanLookupTable) {
    throw createHttpError({
      message: 'Missing LOAN_LOOKUP_TABLE environment variable.',
      statusCode: 500,
      userMessage: 'Loan lookup table is not configured.',
      code: 'MISSING_ENV_VAR'
    });
  }

  if (!config.loanLookupPkName) {
    throw createHttpError({
      message: 'Missing LOAN_LOOKUP_PK_NAME environment variable.',
      statusCode: 500,
      userMessage: 'Loan lookup key name is not configured.',
      code: 'MISSING_ENV_VAR'
    });
  }

  if (
    (config.loanLookupSkName && !config.loanLookupSkValue) ||
    (!config.loanLookupSkName && config.loanLookupSkValue)
  ) {
    throw createHttpError({
      message:
        'LOAN_LOOKUP_SK_NAME and LOAN_LOOKUP_SK_VALUE must either both be set or both be unset.',
      statusCode: 500,
      userMessage: 'Loan lookup sort key configuration is incomplete.',
      code: 'INVALID_ENV_VAR'
    });
  }

  if (!config.easeBaseUrl) {
    throw createHttpError({
      message: 'Missing EASE_BASE_URL environment variable.',
      statusCode: 500,
      userMessage: 'EASE base URL is not configured.',
      code: 'MISSING_ENV_VAR'
    });
  }

  let parsedEaseUrl;
  try {
    parsedEaseUrl = new URL(config.easeBaseUrl);
  } catch {
    throw createHttpError({
      message: `Invalid EASE_BASE_URL: ${config.easeBaseUrl}`,
      statusCode: 500,
      userMessage: 'EASE base URL is invalid.',
      code: 'INVALID_ENV_VAR'
    });
  }

  if (config.requireHttps && parsedEaseUrl.protocol !== 'https:') {
    throw createHttpError({
      message: `EASE_BASE_URL must use HTTPS: ${config.easeBaseUrl}`,
      statusCode: 500,
      userMessage: 'EASE base URL must use HTTPS.',
      code: 'INSECURE_ENV_VAR'
    });
  }

  if (
    config.requireStageEaseHost &&
    parsedEaseUrl.host.toLowerCase() !== String(config.stageEaseHost).toLowerCase()
  ) {
    throw createHttpError({
      message:
        `EASE_BASE_URL host must match stage host ${config.stageEaseHost}. ` +
        `Received ${parsedEaseUrl.host}.`,
      statusCode: 500,
      userMessage: 'EASE base URL is not pointing at the expected stage host.',
      code: 'INVALID_STAGE_HOST'
    });
  }

  if (
    config.allowedOrigins.list.length === 0 &&
    !config.allowedOrigins.wildcard &&
    !config.allowWildcardOrigin
  ) {
    throw createHttpError({
      message:
        'Missing ALLOWED_ORIGIN environment variable while wildcard origin is disabled.',
      statusCode: 500,
      userMessage: 'CORS origin is not configured.',
      code: 'MISSING_ENV_VAR'
    });
  }

  if (config.allowedOrigins.wildcard && !config.allowWildcardOrigin) {
    throw createHttpError({
      message: 'ALLOWED_ORIGIN cannot be * unless ALLOW_WILDCARD_ORIGIN=true.',
      statusCode: 500,
      userMessage: 'Wildcard CORS origin is not allowed in this configuration.',
      code: 'INSECURE_ENV_VAR'
    });
  }

  if (config.maxBodyBytes < 1024 || config.maxBodyBytes > 1024 * 1024) {
    throw createHttpError({
      message: `MAX_BODY_BYTES out of safe range: ${config.maxBodyBytes}`,
      statusCode: 500,
      userMessage: 'Request body size limit is invalid.',
      code: 'INVALID_ENV_VAR'
    });
  }

  if (config.loanNumberMaxLen < 1 || config.loanNumberMaxLen > 256) {
    throw createHttpError({
      message: `LOAN_NUMBER_MAX_LEN out of safe range: ${config.loanNumberMaxLen}`,
      statusCode: 500,
      userMessage: 'Loan number maximum length is invalid.',
      code: 'INVALID_ENV_VAR'
    });
  }
}

/**
 * ============================================================
 * Request parsing
 * ============================================================
 */

/**
 * Resolve an optional action.
 */
function getAction(event, body) {
  return normalizeOptionalString(
    body?.action ||
      event?.action ||
      event?.queryStringParameters?.action ||
      null
  );
}

/**
 * Resolve the loan number from path params, query params, body, or direct event.
 */
function getLoanNumber(event, body) {
  return normalizeOptionalString(
    event?.pathParameters?.loanNumber ??
      event?.queryStringParameters?.loanNumber ??
      body?.loanNumber ??
      event?.loanNumber ??
      null
  );
}

/**
 * Resolve obfuscated IDs from query params, body, or direct event.
 */
function getDirectIds(event, body) {
  return {
    obfuscatedLenderDatabaseId: normalizeOptionalString(
      event?.queryStringParameters?.obfuscatedLenderDatabaseId ??
        body?.obfuscatedLenderDatabaseId ??
        event?.obfuscatedLenderDatabaseId ??
        null
    ),
    obfuscatedLoanRecordId: normalizeOptionalString(
      event?.queryStringParameters?.obfuscatedLoanRecordId ??
        body?.obfuscatedLoanRecordId ??
        event?.obfuscatedLoanRecordId ??
        null
    )
  };
}

/**
 * Validate a loan number just enough for safe lookup.
 *
 * This Lambda is a lookup/link builder, so it should not enforce strict
 * business rules on loan-number format. It only needs a usable lookup key.
 */
function validateLoanNumber(loanNumber, config) {
  const normalized = requireString(loanNumber, 'loanNumber');

  if (normalized.length > config.loanNumberMaxLen) {
    throw createHttpError({
      message: `loanNumber exceeds max length ${config.loanNumberMaxLen}.`,
      statusCode: 400,
      userMessage: 'Invalid loanNumber.',
      code: 'INVALID_LOAN_NUMBER'
    });
  }

  if (/[\u0000-\u001F\u007F]/.test(normalized)) {
    throw createHttpError({
      message: 'loanNumber contains control characters.',
      statusCode: 400,
      userMessage: 'Invalid loanNumber.',
      code: 'INVALID_LOAN_NUMBER'
    });
  }

  return normalized;
}

/**
 * Validate an obfuscated ID using the configured regex.
 */
function validateObfuscatedId(value, fieldName, config, errorCode) {
  const normalized = requireString(value, fieldName);

  if (!config.obfuscatedIdRegex.test(normalized)) {
    throw createHttpError({
      message: `Invalid ${fieldName}: ${normalized}`,
      statusCode: 400,
      userMessage: `Invalid ${fieldName}.`,
      code: errorCode
    });
  }

  return normalized;
}

/**
 * Validate that the request input is not ambiguous or incomplete.
 */
function validateRequestInputs(loanNumber, directIds, config) {
  const hasLoanNumber = Boolean(loanNumber);
  const hasAnyDirectId = Boolean(
    directIds.obfuscatedLenderDatabaseId || directIds.obfuscatedLoanRecordId
  );
  const hasBothDirectIds = Boolean(
    directIds.obfuscatedLenderDatabaseId && directIds.obfuscatedLoanRecordId
  );

  if (hasLoanNumber && hasAnyDirectId) {
    throw createHttpError({
      message: 'Provide either loanNumber or direct obfuscated IDs, not both.',
      statusCode: 400,
      userMessage:
        'Provide either loanNumber or direct obfuscated IDs, not both.',
      code: 'AMBIGUOUS_INPUT'
    });
  }

  if (hasAnyDirectId && !hasBothDirectIds) {
    throw createHttpError({
      message:
        'Both obfuscatedLenderDatabaseId and obfuscatedLoanRecordId are required together.',
      statusCode: 400,
      userMessage:
        'Both obfuscatedLenderDatabaseId and obfuscatedLoanRecordId are required together.',
      code: 'PARTIAL_DIRECT_IDS'
    });
  }

  if (hasLoanNumber) {
    validateLoanNumber(loanNumber, config);
  }

  if (hasBothDirectIds) {
    validateObfuscatedId(
      directIds.obfuscatedLenderDatabaseId,
      'obfuscatedLenderDatabaseId',
      config,
      'INVALID_OBFUSCATED_ID'
    );

    validateObfuscatedId(
      directIds.obfuscatedLoanRecordId,
      'obfuscatedLoanRecordId',
      config,
      'INVALID_OBFUSCATED_ID'
    );
  }
}

/**
 * ============================================================
 * DynamoDB lookup
 * ============================================================
 */

/**
 * Normalize DynamoDB errors into stable, user-safe app errors.
 */
function normalizeDynamoError(error) {
  if (error?.name === 'ResourceNotFoundException') {
    return createHttpError({
      message: error.message,
      statusCode: 500,
      userMessage: 'Loan lookup table was not found.',
      code: 'DYNAMO_TABLE_NOT_FOUND'
    });
  }

  if (error?.name === 'AccessDeniedException') {
    return createHttpError({
      message: error.message,
      statusCode: 500,
      userMessage: 'Lambda is not authorized to read the loan lookup table.',
      code: 'DYNAMO_ACCESS_DENIED'
    });
  }

  if (error?.name === 'ValidationException') {
    return createHttpError({
      message: error.message,
      statusCode: 500,
      userMessage: 'Loan lookup table key schema does not match the request.',
      code: 'DYNAMO_KEY_SCHEMA_ERROR'
    });
  }

  if (
    error?.name === 'ProvisionedThroughputExceededException' ||
    error?.name === 'ThrottlingException' ||
    error?.name === 'RequestLimitExceeded'
  ) {
    return createHttpError({
      message: error.message,
      statusCode: 503,
      userMessage: 'Loan lookup table is temporarily throttled.',
      code: 'DYNAMO_THROTTLED'
    });
  }

  return error;
}

/**
 * Build the DynamoDB key.
 */
function buildDynamoKey(loanNumber, config) {
  const key = {
    [config.loanLookupPkName]: loanNumber
  };

  if (config.loanLookupSkName) {
    key[config.loanLookupSkName] = config.loanLookupSkValue;
  }

  return key;
}

/**
 * Load saved obfuscated IDs for a loan from DynamoDB.
 *
 * Expected table shape:
 * - Partition key: loanNumber (string) by default
 * - Optional sort key if configured through env vars
 * - Attributes:
 *   - obfuscatedLenderDatabaseId
 *   - obfuscatedLoanRecordId
 */
async function getLoanRecordFromDynamo(loanNumber, correlationId, config) {
  const key = buildDynamoKey(loanNumber, config);

  console.log(`[${correlationId}] looking up loan in DynamoDB`, {
    tableName: config.loanLookupTable,
    loanNumber: maskLoanNumber(loanNumber),
    hasSortKey: Boolean(config.loanLookupSkName)
  });

  try {
    const result = await docClient.send(
      new GetCommand({
        TableName: config.loanLookupTable,
        Key: key,
        ConsistentRead: config.consistentRead,
        ProjectionExpression: '#oldb, #olr',
        ExpressionAttributeNames: {
          '#oldb': 'obfuscatedLenderDatabaseId',
          '#olr': 'obfuscatedLoanRecordId'
        }
      })
    );

    return result?.Item || null;
  } catch (error) {
    throw normalizeDynamoError(error);
  }
}

/**
 * Resolve the two stored obfuscated IDs from a DynamoDB item.
 */
function getObfuscatedIdsFromLoanRecord(loanRecord, config) {
  const obfuscatedLenderDatabaseId = normalizeOptionalString(
    loanRecord?.obfuscatedLenderDatabaseId
  );
  const obfuscatedLoanRecordId = normalizeOptionalString(
    loanRecord?.obfuscatedLoanRecordId
  );

  if (!obfuscatedLenderDatabaseId || !obfuscatedLoanRecordId) {
    throw createHttpError({
      message: 'Loan record exists but is missing one or both obfuscated IDs.',
      statusCode: 500,
      userMessage: 'Stored obfuscated IDs are incomplete for that loan number.',
      code: 'LOAN_RECORD_INCOMPLETE'
    });
  }

  validateObfuscatedId(
    obfuscatedLenderDatabaseId,
    'obfuscatedLenderDatabaseId',
    config,
    'INVALID_STORED_OBFUSCATED_ID'
  );

  validateObfuscatedId(
    obfuscatedLoanRecordId,
    'obfuscatedLoanRecordId',
    config,
    'INVALID_STORED_OBFUSCATED_ID'
  );

  return {
    obfuscatedLenderDatabaseId,
    obfuscatedLoanRecordId
  };
}

/**
 * ============================================================
 * EASE link builder
 * ============================================================
 */

/**
 * Normalize the configured EASE base URL.
 */
function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || '').replace(/\/+$/, '');
}

/**
 * Build EASE deep links from the obfuscated IDs.
 */
function buildEaseLinks(baseUrl, obfuscatedLenderDatabaseId, obfuscatedLoanRecordId) {
  const lenderDbId = requireString(
    obfuscatedLenderDatabaseId,
    'obfuscatedLenderDatabaseId'
  );
  const loanRecordId = requireString(
    obfuscatedLoanRecordId,
    'obfuscatedLoanRecordId'
  );

  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);

  const base =
    `${normalizedBaseUrl}/Lending/Origination/Loan/` +
    `${encodeURIComponent(lenderDbId)}/` +
    `${encodeURIComponent(loanRecordId)}/LoanApplication`;

  return {
    loanApplication: base,
    loanInfo: `${base}#url=LoanInformation`,
    pricing: `${base}#url=ProductPricing`,
    conditions: `${base}#url=Conditions`,
    aus: `${base}#url=AUS`
  };
}

/**
 * ============================================================
 * Self-test
 * ============================================================
 */

/**
 * Tiny assertion helper for self-tests.
 */
function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/**
 * Run deterministic internal tests that do not require external services.
 */
function runSelfTest(config) {
  const results = [];

  const test = (name, fn) => {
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
  };

  test('normalizeBaseUrl strips trailing slashes', () => {
    assert(
      normalizeBaseUrl('https://ease.stage.uwm.com///') ===
        'https://ease.stage.uwm.com',
      'normalizeBaseUrl did not strip trailing slashes'
    );
  });

  test('buildEaseLinks encodes IDs and builds all expected links', () => {
    const links = buildEaseLinks(
      'https://ease.stage.uwm.com/',
      '123456',
      '789012'
    );

    assert(
      links.loanApplication ===
        'https://ease.stage.uwm.com/Lending/Origination/Loan/123456/789012/LoanApplication',
      'loanApplication link was not built correctly'
    );
    assert(links.loanInfo.includes('#url=LoanInformation'), 'loanInfo missing');
    assert(links.pricing.includes('#url=ProductPricing'), 'pricing missing');
    assert(links.conditions.includes('#url=Conditions'), 'conditions missing');
    assert(links.aus.includes('#url=AUS'), 'aus missing');
  });

  test('numeric direct event loanNumber normalizes to string', () => {
    assert(
      getLoanNumber({ loanNumber: 1234567890 }, {}) === '1234567890',
      'numeric loanNumber did not normalize correctly'
    );
  });

  test('validateLoanNumber allows simple lookup key', () => {
    assert(
      validateLoanNumber('1234567890', config) === '1234567890',
      'loanNumber validation was too strict'
    );
  });

  test('sanitizeOrigin strips trailing slash', () => {
    assert(
      sanitizeOrigin(
        'https://ruby-ability-5007--joedev.sandbox.lightning.force.com/',
        true
      ) === 'https://ruby-ability-5007--joedev.sandbox.lightning.force.com',
      'sanitizeOrigin did not normalize origin'
    );
  });

  test('sanitizeHeaderList removes inline comment pollution', () => {
    const headers = sanitizeHeaderList(
      'Content-Type,Authorization,correlationid,correlation-id # comment here'
    );

    assert(
      headers === 'Content-Type,Authorization,correlationid,correlation-id',
      'sanitizeHeaderList did not strip comments correctly'
    );
  });

  test('sanitizeDebug masks sensitive identifiers', () => {
    const masked = sanitizeDebug({
      loanNumber: '1234567890',
      obfuscatedLenderDatabaseId: '1234567890',
      obfuscatedLoanRecordId: 'ABCDEFGHIJ'
    });

    assert(masked.loanNumber === '1234***7890', 'loanNumber was not masked');
    assert(
      masked.obfuscatedLenderDatabaseId === '1234***7890',
      'lender DB ID was not masked correctly'
    );
    assert(
      masked.obfuscatedLoanRecordId === 'ABCD***GHIJ',
      'loan record ID was not masked correctly'
    );
  });

  const passed = results.every((result) => result.passed);

  return {
    passed,
    testsRun: results.length,
    metadata: {
      easeBaseUrl: config.easeBaseUrl,
      enableDirectIdMode: config.enableDirectIdMode,
      enablePostBodyLookup: config.enablePostBodyLookup,
      requireStageEaseHost: config.requireStageEaseHost
    },
    results
  };
}

/**
 * ============================================================
 * Lambda handler
 * ============================================================
 */

exports.handler = async (event) => {
  const correlationId = getCorrelationId(event);
  const method = getMethod(event);
  const directInvoke = isDirectInvokeEvent(event);

  let config = null;
  let debugContext = {
    method,
    directInvoke,
    action: null,
    loanNumber: null,
    directIdsProvided: false,
    lookupSource: null,
    obfuscatedLenderDatabaseId: null,
    obfuscatedLoanRecordId: null
  };

  try {
    config = getConfig();

    // Resolve the response Access-Control-Allow-Origin once per request from
    // the (possibly multi-entry) allowedOrigins list against this event's
    // Origin header. Downstream jsonResponse reads config.allowedOrigin as
    // a single string (back-compat).
    config.allowedOrigin = pickAllowedOrigin(config.allowedOrigins, event);

    if (method === 'OPTIONS') {
      return jsonResponse(200, { ok: true }, config);
    }

    const body = parseJsonBody(event, config);
    const action = getAction(event, body);

    debugContext.action = action || null;

    /**
     * Support deterministic internal self-tests.
     */
    if (action === 'selftest') {
      if (!config.enableSelfTest) {
        throw createHttpError({
          message: 'Self-test attempted while disabled.',
          statusCode: 403,
          userMessage: 'Self-test mode is not enabled.',
          code: 'SELF_TEST_DISABLED'
        });
      }

      const selfTest = runSelfTest(config);

      return jsonResponse(
        200,
        {
          success: true,
          correlationId,
          action: 'selftest',
          selfTest
        },
        config
      );
    }

    if (action) {
      throw createHttpError({
        message: `Unsupported action: ${action}`,
        statusCode: 400,
        userMessage: 'Unsupported action.',
        code: 'UNSUPPORTED_ACTION'
      });
    }

    /**
     * HTTP mode:
     * - Allow GET always
     * - Allow POST only when explicitly enabled
     *
     * Direct Lambda test events:
     * - Always allowed
     */
    if (
      !directInvoke &&
      method !== 'GET' &&
      !(method === 'POST' && config.enablePostBodyLookup)
    ) {
      return jsonResponse(
        405,
        {
          success: false,
          correlationId,
          code: 'METHOD_NOT_ALLOWED',
          message: 'Method not allowed.'
        },
        config
      );
    }

    const loanNumber = getLoanNumber(event, body);
    const directIds = getDirectIds(event, body);

    /**
     * Put the resolved loan number into debug context before validation so
     * failures are easier to diagnose in CloudWatch.
     */
    debugContext.loanNumber = loanNumber || null;
    debugContext.directIdsProvided = Boolean(
      directIds.obfuscatedLenderDatabaseId && directIds.obfuscatedLoanRecordId
    );

    validateRequestInputs(loanNumber, directIds, config);

    console.log(`[${correlationId}] ease-links request received`, {
      method,
      directInvoke,
      path:
        event?.requestContext?.http?.path ||
        event?.rawPath ||
        event?.path ||
        null,
      action: action || null,
      loanNumber: maskLoanNumber(loanNumber),
      directIdsProvided: debugContext.directIdsProvided
    });

    let obfuscatedLenderDatabaseId = null;
    let obfuscatedLoanRecordId = null;
    let lookupSource = null;

    /**
     * Direct-ID mode is intentionally disabled by default in stage.
     */
    if (debugContext.directIdsProvided) {
      if (!config.enableDirectIdMode) {
        throw createHttpError({
          message: 'Direct ID mode attempted while disabled.',
          statusCode: 403,
          userMessage: 'Direct obfuscated ID mode is not enabled.',
          code: 'DIRECT_ID_MODE_DISABLED'
        });
      }

      obfuscatedLenderDatabaseId = validateObfuscatedId(
        directIds.obfuscatedLenderDatabaseId,
        'obfuscatedLenderDatabaseId',
        config,
        'INVALID_OBFUSCATED_ID'
      );
      obfuscatedLoanRecordId = validateObfuscatedId(
        directIds.obfuscatedLoanRecordId,
        'obfuscatedLoanRecordId',
        config,
        'INVALID_OBFUSCATED_ID'
      );
      lookupSource = 'direct';
    } else {
      const requiredLoanNumber = validateLoanNumber(loanNumber, config);

      const loanRecord = await getLoanRecordFromDynamo(
        requiredLoanNumber,
        correlationId,
        config
      );

      if (!loanRecord) {
        throw createHttpError({
          message: `No loan record found for loanNumber ${requiredLoanNumber}`,
          statusCode: 404,
          userMessage: 'No stored obfuscated IDs were found for that loan number.',
          code: 'LOAN_NOT_FOUND'
        });
      }

      const resolvedIds = getObfuscatedIdsFromLoanRecord(loanRecord, config);

      obfuscatedLenderDatabaseId = resolvedIds.obfuscatedLenderDatabaseId;
      obfuscatedLoanRecordId = resolvedIds.obfuscatedLoanRecordId;
      lookupSource = 'dynamodb';
    }

    debugContext.lookupSource = lookupSource;
    debugContext.obfuscatedLenderDatabaseId = obfuscatedLenderDatabaseId;
    debugContext.obfuscatedLoanRecordId = obfuscatedLoanRecordId;

    const easeLinks = buildEaseLinks(
      config.easeBaseUrl,
      obfuscatedLenderDatabaseId,
      obfuscatedLoanRecordId
    );

    const responsePayload = {
      success: true,
      correlationId,
      message: 'EASE links generated successfully.',
      loanNumber: loanNumber || null,
      lookupSource,
      easeLinks
    };

    /**
     * Keep raw obfuscated IDs out of responses unless explicitly enabled.
     */
    if (config.includeObfuscatedIdsInResponse) {
      responsePayload.obfuscatedLenderDatabaseId = obfuscatedLenderDatabaseId;
      responsePayload.obfuscatedLoanRecordId = obfuscatedLoanRecordId;
    }

    console.log(`[${correlationId}] ease-links success`, {
      loanNumber: maskLoanNumber(loanNumber),
      lookupSource,
      obfuscatedLenderDatabaseId: maskId(obfuscatedLenderDatabaseId),
      obfuscatedLoanRecordId: maskId(obfuscatedLoanRecordId)
    });

    if (config.logResponsePayload) {
      console.log(`[${correlationId}] ease-links response`, {
        responsePreview: safePreview(
          JSON.stringify({
            ...responsePayload,
            loanNumber: maskLoanNumber(responsePayload.loanNumber),
            obfuscatedLenderDatabaseId: maskId(obfuscatedLenderDatabaseId),
            obfuscatedLoanRecordId: maskId(obfuscatedLoanRecordId)
          })
        )
      });
    }

    return jsonResponse(200, responsePayload, config);
  } catch (error) {
    console.error(`[${correlationId}] ease-links failure`, {
      message: error?.message,
      code: error?.code || 'UNHANDLED_ERROR',
      httpStatus: error?.httpStatus || 500,
      debugContext: sanitizeDebug(debugContext),
      stack: config?.logStackTraces ? safePreview(error?.stack, 1500) : undefined
    });

    return buildErrorResponse(
      error,
      correlationId,
      'ease-links',
      debugContext,
      config
    );
  }
};