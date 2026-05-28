'use strict';

const { forwardToSalesforce } = require('./salesforce-forwarder');

/*
UWM Conditions Webhook Receiver Lambda
--------------------------------------
What this version does:
1. Reads header_name and header_value from AWS Secrets Manager
2. Compares the inbound request header against the stored secret
3. Returns 401 for missing auth header
4. Returns 403 for incorrect auth header
5. Returns 200 for valid, accepted webhook POSTs
6. Supports selftest so you can prove secret loading + validation logic works

Notes:
- This Lambda does NOT persist to DynamoDB or push to Salesforce.
- This Lambda is written for API Gateway proxy events and direct Lambda test events.
*/

const crypto = require('crypto');

// If your runtime/package does not already include this dependency,
// add @aws-sdk/client-secrets-manager to your deployment package.
const {
  SecretsManagerClient,
  GetSecretValueCommand
} = require('@aws-sdk/client-secrets-manager');

/**
 * ============================================================
 * AWS client + simple in-memory secret cache
 * ============================================================
 */

const secretsClient = new SecretsManagerClient({});
let cachedWebhookSecret = null;
let cachedWebhookSecretExpiresAt = 0;

/**
 * ============================================================
 * Defaults
 * ============================================================
 */

const DEFAULT_ALLOWED_ORIGIN = '*';
const DEFAULT_ALLOWED_HEADERS =
  'Content-Type,Authorization,correlationid,correlation-id,x-uwm-webhook-key';
const DEFAULT_ALLOWED_METHODS = 'POST,OPTIONS';

const KNOWN_CATEGORIES = new Set([
  'Master',
  'Senior Underwriter (PTD)',
  'Underwriter II (PTD)',
  'Disclosures/Compliance (PTD)',
  'Underwriter To Obtain And Clear',
  'Closing (PTF)',
  'Invoice'
]);

/**
 * ============================================================
 * Generic helpers
 * ============================================================
 */

/**
 * Build a standard API Gateway JSON response.
 */
function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      // Support both ALLOWED_ORIGIN and ALLOWED_ORIGINS to avoid config mistakes.
      'Access-Control-Allow-Origin':
        process.env.ALLOWED_ORIGIN ||
        process.env.ALLOWED_ORIGINS ||
        DEFAULT_ALLOWED_ORIGIN,
      'Access-Control-Allow-Headers':
        process.env.ALLOWED_HEADERS || DEFAULT_ALLOWED_HEADERS,
      'Access-Control-Allow-Methods':
        process.env.ALLOWED_METHODS || DEFAULT_ALLOWED_METHODS
    },
    body: JSON.stringify(payload, null, 2)
  };
}

/**
 * Create a typed internal error.
 */
function createError(statusCode, message, code, details = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  error.details = details;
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
 * Pull or generate a correlation ID.
 */
function getCorrelationId(event) {
  const headers = event?.headers || {};

  return (
    headers.correlationid ||
    headers['correlation-id'] ||
    headers.CorrelationId ||
    headers['Correlation-ID'] ||
    `cid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
}

/**
 * Read a header without caring about casing.
 */
function getHeaderCaseInsensitive(headers, name) {
  if (!headers || typeof headers !== 'object' || !name) {
    return null;
  }

  const exact = headers[name];
  if (exact !== undefined) {
    return exact;
  }

  const foundKey = Object.keys(headers).find(
    (key) => key.toLowerCase() === String(name).toLowerCase()
  );

  return foundKey ? headers[foundKey] : null;
}

/**
 * Constant-time string comparison for secrets.
 */
function timingSafeStringEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');

  if (left.length !== right.length) {
    return false;
  }

  return crypto.timingSafeEqual(left, right);
}

/**
 * Decode API Gateway body safely.
 */
function getDecodedBodyString(event) {
  if (!event || event.body === undefined || event.body === null) {
    return '';
  }

  if (typeof event.body === 'object') {
    return JSON.stringify(event.body);
  }

  const body = String(event.body);

  if (event.isBase64Encoded) {
    return Buffer.from(body, 'base64').toString('utf8');
  }

  return body;
}

/**
 * Parse API Gateway or direct Lambda test events.
 */
function parseEvent(event) {
  if (!event) {
    return {};
  }

  if (typeof event.body === 'string') {
    const body = getDecodedBodyString(event).trim();

    if (!body) {
      return {};
    }

    try {
      return JSON.parse(body);
    } catch (error) {
      throw createError(400, 'Request body is not valid JSON.', 'INVALID_JSON');
    }
  }

  if (event.body && typeof event.body === 'object') {
    return event.body;
  }

  return event;
}

/**
 * Read Lambda configuration from environment variables.
 */
function getConfig() {
  return {
    requireAuth: coerceBoolean(process.env.REQUIRE_AUTH, true),
    strictValidation: coerceBoolean(process.env.STRICT_VALIDATION, true),
    logRawBody: coerceBoolean(process.env.LOG_RAW_BODY, false),
    maxBodyBytes: toInteger(process.env.MAX_BODY_BYTES, 65536),
    secretCacheTtlMs: toInteger(process.env.SECRET_CACHE_TTL_MS, 300000),
    conditionsWebhookSecretName: safeTrim(
      process.env.CONDITIONS_WEBHOOK_SECRET_NAME
    )
  };
}

/**
 * Load header_name and header_value from Secrets Manager.
 */
async function getWebhookSecret(config) {
  if (!config.requireAuth) {
    return null;
  }

  if (!config.conditionsWebhookSecretName) {
    throw createError(
      500,
      'CONDITIONS_WEBHOOK_SECRET_NAME is required when REQUIRE_AUTH=true.',
      'MISSING_SECRET_NAME'
    );
  }

  const now = Date.now();

  if (cachedWebhookSecret && now < cachedWebhookSecretExpiresAt) {
    return cachedWebhookSecret;
  }

  let response;
  try {
    response = await secretsClient.send(
      new GetSecretValueCommand({
        SecretId: config.conditionsWebhookSecretName
      })
    );
  } catch (error) {
    throw createError(
      500,
      'Failed to read webhook secret from Secrets Manager.',
      'SECRET_READ_FAILED',
      {
        secretName: config.conditionsWebhookSecretName,
        reason: error?.message || 'Unknown secret read error'
      }
    );
  }

  const secretString = response?.SecretString;
  if (!secretString) {
    throw createError(
      500,
      'Webhook secret exists but SecretString is empty.',
      'EMPTY_SECRET'
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(secretString);
  } catch (error) {
    throw createError(
      500,
      'Webhook secret is not valid JSON.',
      'INVALID_SECRET_JSON'
    );
  }

  const headerName = safeTrim(parsed?.header_name);
  const headerValue = safeTrim(parsed?.header_value);

  if (!headerName || !headerValue) {
    throw createError(
      500,
      'Webhook secret must contain non-empty header_name and header_value.',
      'INVALID_SECRET_SHAPE'
    );
  }

  cachedWebhookSecret = {
    headerName,
    headerValue
  };
  cachedWebhookSecretExpiresAt = now + config.secretCacheTtlMs;

  return cachedWebhookSecret;
}

/**
 * Require a non-empty string field.
 */
function requireNonEmptyString(value, fieldName) {
  const trimmed = safeTrim(value);

  if (!trimmed || typeof trimmed !== 'string') {
    throw createError(422, `${fieldName} is required.`, 'VALIDATION_FAILED');
  }

  return trimmed;
}

/**
 * Build a SHA-256 fingerprint for idempotency / logging.
 */
function sha256(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

/**
 * Validate inbound auth using Secrets Manager values.
 */
async function validateInboundAuth(event, config) {
  if (!config.requireAuth) {
    return {
      success: true,
      authValidated: false,
      headerName: null
    };
  }

  const webhookSecret = await getWebhookSecret(config);

  const actualValue = safeTrim(
    getHeaderCaseInsensitive(event?.headers || {}, webhookSecret.headerName)
  );

  if (!actualValue) {
    throw createError(
      401,
      `Missing required auth header '${webhookSecret.headerName}'.`,
      'MISSING_AUTH_HEADER'
    );
  }

  if (!timingSafeStringEqual(actualValue, webhookSecret.headerValue)) {
    throw createError(
      403,
      `Invalid auth header '${webhookSecret.headerName}'.`,
      'INVALID_AUTH_HEADER'
    );
  }

  return {
    success: true,
    authValidated: true,
    headerName: webhookSecret.headerName
  };
}

/**
 * Validate the published UWM notification payload.
 */
function validateNotification(payload, config) {
  const errors = [];
  const warnings = [];

  const requiredFields = [
    'id',
    'category',
    'bucketKey',
    'conditionDescription',
    'loanNumber',
    'loanStatus'
  ];

  for (const field of requiredFields) {
    const value = payload?.[field];

    if (typeof value !== 'string' || !value.trim()) {
      errors.push({
        field,
        code: 'MISSING_REQUIRED_FIELD',
        message: `${field} is required and must be a non-empty string.`
      });
    }
  }

  const conditionSatisfactionDate = payload?.conditionSatisfactionDate;

  if (
    conditionSatisfactionDate !== null &&
    conditionSatisfactionDate !== undefined &&
    typeof conditionSatisfactionDate !== 'string'
  ) {
    errors.push({
      field: 'conditionSatisfactionDate',
      code: 'INVALID_FIELD_TYPE',
      message:
        'conditionSatisfactionDate must be a string, null, or omitted.'
    });
  }

  if (
    typeof payload?.loanNumber === 'string' &&
    !/^\d{6,}$/.test(payload.loanNumber.trim())
  ) {
    warnings.push({
      field: 'loanNumber',
      code: 'UNEXPECTED_FORMAT',
      message: 'loanNumber does not look numeric.'
    });
  }

  if (
    typeof payload?.category === 'string' &&
    payload.category.trim() &&
    !KNOWN_CATEGORIES.has(payload.category.trim())
  ) {
    warnings.push({
      field: 'category',
      code: 'UNKNOWN_CATEGORY',
      message: 'category is not one of the currently known values.'
    });
  }

  if (
    config.strictValidation &&
    typeof conditionSatisfactionDate === 'string' &&
    conditionSatisfactionDate.trim()
  ) {
    const timestamp = Date.parse(conditionSatisfactionDate);

    if (Number.isNaN(timestamp)) {
      warnings.push({
        field: 'conditionSatisfactionDate',
        code: 'UNPARSEABLE_DATE',
        message:
          'conditionSatisfactionDate is present but could not be parsed as a date.'
      });
    }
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
 * Normalize the inbound webhook into a stable internal shape.
 */
function normalizeNotification(payload) {
  const satisfactionDate =
    payload?.conditionSatisfactionDate === null ||
    payload?.conditionSatisfactionDate === undefined ||
    safeTrim(payload?.conditionSatisfactionDate) === ''
      ? null
      : String(payload.conditionSatisfactionDate).trim();

  return {
    conditionId: String(payload.id).trim(),
    category: String(payload.category).trim(),
    bucketKey: String(payload.bucketKey).trim(),
    description: String(payload.conditionDescription).trim(),
    satisfactionDate,
    isCleared: satisfactionDate !== null,
    isOpen: satisfactionDate === null,
    loanNumber: String(payload.loanNumber).trim(),
    loanStatus: String(payload.loanStatus).trim()
  };
}

/**
 * Run internal self-tests.
 */
async function runSelfTests(config) {
  const results = [];

  function assert(condition, message) {
    if (!condition) {
      throw new Error(message);
    }
  }

  async function record(name, fn) {
    try {
      await fn();
      results.push({ name, passed: true });
    } catch (error) {
      results.push({
        name,
        passed: false,
        message: error.message
      });
    }
  }

  await record('loads webhook secret from Secrets Manager', async () => {
    if (!config.requireAuth) {
      return;
    }

    const secret = await getWebhookSecret(config);
    assert(!!secret.headerName, 'Expected headerName');
    assert(!!secret.headerValue, 'Expected headerValue');
  });

  await record('normalizes open condition correctly', async () => {
    const normalized = normalizeNotification({
      id: '1234567890_29_44',
      category: 'Invoice',
      bucketKey: 'Non-Bucketed',
      conditionDescription: 'Provide copy of invoice for credit report.',
      conditionSatisfactionDate: null,
      loanNumber: '1234567890',
      loanStatus: 'Approved With Conditions'
    });

    assert(normalized.isOpen === true, 'Expected isOpen=true');
    assert(normalized.isCleared === false, 'Expected isCleared=false');
  });

  await record('validation rejects missing required fields', async () => {
    const validation = validateNotification(
      { loanNumber: '1234567890' },
      { strictValidation: true }
    );

    assert(validation.isValid === false, 'Expected invalid payload');
    assert(validation.errorCount > 0, 'Expected validation errors');
  });

  return {
    passed: results.every((result) => result.passed),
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

  try {
    const method =
      event?.requestContext?.http?.method ||
      event?.httpMethod ||
      'POST';

    if (method === 'OPTIONS') {
      return jsonResponse(200, { ok: true });
    }

    const config = getConfig();
    const rawBodyString = getDecodedBodyString(event);
    const rawBodyBytes = Buffer.byteLength(rawBodyString || '', 'utf8');

    if (rawBodyBytes > config.maxBodyBytes) {
      throw createError(
        413,
        `Webhook body exceeds MAX_BODY_BYTES (${config.maxBodyBytes}).`,
        'BODY_TOO_LARGE'
      );
    }

    const request = parseEvent(event);
    const action = String(request?.action || '').trim().toLowerCase();

    console.log(`[${correlationId}] conditions-webhook request received`, {
      method,
      path:
        event?.requestContext?.http?.path ||
        event?.rawPath ||
        event?.path ||
        null,
      action: action || 'receive',
      rawBodyBytes
    });

    if (action === 'selftest') {
      const selfTest = await runSelfTests(config);

      return jsonResponse(selfTest.passed ? 200 : 500, {
        success: selfTest.passed,
        correlationId,
        action: 'selftest',
        selfTest
      });
    }

    if (method !== 'POST') {
      throw createError(
        405,
        'Method not allowed. Use POST for webhook delivery.',
        'METHOD_NOT_ALLOWED'
      );
    }

    const authResult = await validateInboundAuth(event, config);

    // Allow either root body payload or wrapped payload for manual tests.
    const payload =
      request?.payload && typeof request.payload === 'object'
        ? request.payload
        : request;

    const validation = validateNotification(payload, config);

    if (!validation.isValid) {
      return jsonResponse(422, {
        success: false,
        accepted: false,
        correlationId,
        code: 'VALIDATION_FAILED',
        validation
      });
    }

    const normalized = normalizeNotification(payload);
    const fingerprint = sha256(JSON.stringify(normalized));

    if (config.logRawBody) {
      console.log(`[${correlationId}] accepted raw body`, {
        rawBody: rawBodyString
      });
    }

    console.log(`[${correlationId}] conditions-webhook accepted`, {
      loanNumber: normalized.loanNumber,
      conditionId: normalized.conditionId,
      loanStatus: normalized.loanStatus,
      isCleared: normalized.isCleared,
      fingerprint
    });

    // Forward to Salesforce Apex REST endpoint
    let sfResult = { skipped: true };
    try {
      sfResult = await forwardToSalesforce('/uwm/conditions-sync', {
        id: normalized.conditionId,
        category: normalized.category,
        bucketKey: normalized.bucketKey,
        conditionDescription: normalized.description,
        conditionSatisfactionDate: normalized.satisfactionDate,
        loanNumber: normalized.loanNumber,
        loanStatus: normalized.loanStatus
      }, correlationId);
    } catch (sfError) {
      console.error(`[${correlationId}] Salesforce forwarding error (non-fatal)`, {
        message: sfError?.message
      });
      sfResult = { success: false, skipped: false, error: sfError?.message };
    }

    return jsonResponse(200, {
      success: true,
      accepted: true,
      correlationId,
      message: 'Condition webhook accepted.',
      authValidated: authResult.authValidated,
      authHeaderName: authResult.headerName,
      warningCount: validation.warningCount,
      warnings: validation.warnings,
      conditionEvent: normalized,
      salesforceSync: {
        forwarded: !sfResult.skipped,
        success: sfResult.success || false,
        recordId: sfResult.body?.recordId || null
      },
      meta: {
        receivedAt: new Date().toISOString(),
        fingerprint
      }
    });
  } catch (error) {
    // Stack omitted intentionally — leaks internal code paths into
    // CloudWatch without helping diagnose UWM-side issues. Message + code
    // + correlationId is enough.
    console.error(`[${correlationId}] conditions-webhook failure`, {
      message: error?.message,
      code: error?.code,
      statusCode: error?.statusCode,
      details: error?.details || null
    });

    return jsonResponse(error?.statusCode || 500, {
      success: false,
      accepted: false,
      correlationId,
      code: error?.code || 'UNHANDLED_ERROR',
      message: error?.message || 'Unhandled conditions-webhook error.',
      details: error?.details || null
    });
  }
};