'use strict';

const crypto = require('node:crypto');
const { forwardToSalesforce } = require('./salesforce-forwarder');

/*
===============================================================================
Archive Sentinel // UWM Date Tracking Webhook // Stage-Ready
===============================================================================

Purpose
-------
Receive UWM Date Tracking Export webhook notifications in a hardened,
stage-ready Lambda handler.

Why this version is stage-ready
-------------------------------
1. Supports API Gateway REST/HTTP API events and direct Lambda test events
2. Enforces POST-only for real webhook traffic
3. Validates {loanNumber} path parameter
4. Validates UWM-supported date tracking keys
5. Validates value format for Date vs DateTime keys
6. Supports shared-secret header validation
7. Handles OPTIONS cleanly
8. Produces stable structured JSON responses
9. Includes an internal selftest for fast Lambda-console proofing
10. Avoids logging secrets

Expected request shape from UWM
-------------------------------
POST /uwm/date-tracking/{loanNumber}

Body example for Date:
{
  "key": "InitialLoanEstimateDate",
  "value": "2025-12-08"
}

Body example for DateTime:
{
  "key": "1003GeneratedDateTime",
  "value": "2025-03-28T15:01:02.000000-05:00"
}

Important
---------
UWM’s guide says your endpoint must:
- Receive POST requests
- Include {loanNumber} in the request URL
- Return 200 OK on successful POST requests
- Accept one date notification per request

Recommended stage setup
-----------------------
- API Gateway route: POST /uwm/date-tracking/{loanNumber}
- Give UWM a shared auth header you control
- Example header:
  x-uwm-webhook-secret: <long-random-secret>

Node runtime
------------
- Node.js 18+ recommended
*/

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Supported UWM Date Tracking keys from the onboarding guide.
 * Keeping these explicit helps catch bad payloads early.
 */
const SUPPORTED_DATE_KEYS = new Set([
  '1003GeneratedDateTime',
  '1003SignatureDate',
  'AppraisalDeliveryDate',
  'AppraisalExpirationDate',
  'ApprovalExpirationDate',
  'ApprovedWithConditionsDateTime',
  'AssetExpirationDate',
  'CannotCloseBeforeDate',
  'ClearToCloseDateTime',
  'ClosingDateTime',
  'ClosingPackageReceivedDate',
  'CPLExpirationDate',
  'CreditExpirationDate',
  'DisbursementDateTime',
  'DisclosureDate',
  'FloodInsuranceEffectiveDate',
  'HOIEffectiveDate',
  'IncomeExpirationDate',
  'InitialClosingDisclosureDate',
  'InitialLoanEstimateDate',
  'LoanEstimatedClosingDate',
  'LockDateTime',
  'LockExpirationDate',
  'MostRecentClosingDisclosureDate',
  'MostRecentLoanEstimateDate',
  'MustCloseByDate',
  'NoteReceivedDate',
  'PayoffExpirationDate',
  'ScheduledFirstPaymentDate',
  'ShortSaleExpirationDate',
  'SPLSignDate',
  'SubmittedToUnderwritingDateTime',
  'TitleExpirationDate',
  'VvoeExpirationDate',
  'VVOEOrderedDateTime',
  'VVOEReceivedDateTime',
  'WindHailInsEffectiveDate',
  'WireDate',
  'WireOrderedDateTime'
]);

/**
 * Default CORS values.
 * CORS is not what secures the webhook. The shared auth header does that.
 * This mainly helps browser-based testing and API Gateway tooling.
 */
const DEFAULT_ALLOWED_ORIGIN = '*';
const DEFAULT_ALLOWED_HEADERS =
  'Content-Type,Authorization,correlationid,correlation-id,x-uwm-webhook-secret';
const DEFAULT_ALLOWED_METHODS = 'POST,OPTIONS';

/* -------------------------------------------------------------------------- */
/* Environment Helpers                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Safely read booleans from environment variables.
 */
function envBoolean(name, fallback = false) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  return ['1', 'true', 'yes', 'y', 'on'].includes(String(raw).trim().toLowerCase());
}

/**
 * Build an environment snapshot for logs and selftest responses.
 * Do not include secret values here.
 */
function getRuntimeConfig() {
  return {
    uwmEnv: process.env.UWM_ENV || 'stage',
    allowedOrigin: process.env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN,
    allowedHeaders: process.env.ALLOWED_HEADERS || DEFAULT_ALLOWED_HEADERS,
    allowedMethods: process.env.ALLOWED_METHODS || DEFAULT_ALLOWED_METHODS,
    requireWebhookAuth: envBoolean('REQUIRE_WEBHOOK_AUTH', true),
    webhookAuthHeaderName: process.env.WEBHOOK_AUTH_HEADER_NAME || 'x-uwm-webhook-secret',
    enforceSupportedKeys: envBoolean('ENFORCE_SUPPORTED_KEYS', true),
    allowDirectInvoke: envBoolean('ALLOW_DIRECT_INVOKE', true),
    allowSelfTest: envBoolean('ALLOW_SELFTEST', true),
    logFullEvent: envBoolean('LOG_FULL_EVENT', false)
  };
}

/* -------------------------------------------------------------------------- */
/* Generic Helpers                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Return a normalized headers object with lowercase keys.
 */
function normalizeHeaders(headers) {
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
 * Read a header case-insensitively.
 */
function getHeader(headers, headerName) {
  const normalized = normalizeHeaders(headers);
  return normalized[String(headerName).toLowerCase()];
}

/**
 * Create a correlation ID for tracing.
 */
function getCorrelationId(event) {
  const headers = normalizeHeaders(event?.headers);

  return (
    headers['correlationid'] ||
    headers['correlation-id'] ||
    `cid-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  );
}

/**
 * Extract the HTTP method across API Gateway event shapes.
 * If there is no HTTP envelope, treat it as a direct Lambda invoke.
 */
function getMethod(event) {
  return (
    event?.requestContext?.http?.method ||
    event?.httpMethod ||
    'DIRECT'
  ).toUpperCase();
}

/**
 * Determine whether this is a direct Lambda invocation rather than API Gateway.
 */
function isDirectInvoke(event) {
  return !event?.requestContext?.http && !event?.httpMethod;
}

/**
 * Parse the incoming body safely.
 */
function parseBody(event) {
  if (!event) return {};

  if (event?.body == null) {
    /**
     * Direct Lambda invoke can pass the payload as the event object itself.
     */
    if (typeof event === 'object') {
      return event;
    }
    return {};
  }

  let rawBody = event.body;

  /**
   * Handle base64-encoded bodies from API Gateway if enabled.
   */
  if (event.isBase64Encoded && typeof rawBody === 'string') {
    rawBody = Buffer.from(rawBody, 'base64').toString('utf8');
  }

  if (typeof rawBody === 'string') {
    try {
      return JSON.parse(rawBody);
    } catch (error) {
      throw new Error('Request body is not valid JSON');
    }
  }

  if (typeof rawBody === 'object' && rawBody !== null) {
    return rawBody;
  }

  return {};
}

/**
 * Resolve loanNumber from the preferred API Gateway path param first,
 * then fall back to direct/test payloads.
 */
function getLoanNumber(event, body) {
  return (
    event?.pathParameters?.loanNumber ||
    body?.loanNumber ||
    event?.loanNumber ||
    null
  );
}

/**
 * Constant-time string comparison for the webhook auth header.
 * Uses crypto.timingSafeEqual to prevent timing attacks against the
 * shared secret. Returns false immediately on length mismatch since
 * timingSafeEqual requires equal-length buffers.
 */
function safeStringEquals(a, b) {
  const left = Buffer.from(String(a || '').trim(), 'utf8');
  const right = Buffer.from(String(b || '').trim(), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Build standard JSON API responses.
 */
function jsonResponse(statusCode, payload, config, correlationId) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': config.allowedOrigin,
      'Access-Control-Allow-Headers': config.allowedHeaders,
      'Access-Control-Allow-Methods': config.allowedMethods,
      'correlationid': correlationId
    },
    body: JSON.stringify(payload)
  };
}

/**
 * Success response wrapper.
 */
function success(statusCode, payload, config, correlationId) {
  return jsonResponse(
    statusCode,
    { success: true, ...payload },
    config,
    correlationId
  );
}

/**
 * Failure response wrapper.
 */
function failure(statusCode, payload, config, correlationId) {
  return jsonResponse(
    statusCode,
    { success: false, ...payload },
    config,
    correlationId
  );
}

/* -------------------------------------------------------------------------- */
/* Validation Helpers                                                         */
/* -------------------------------------------------------------------------- */

/**
 * True when the value is YYYY-MM-DD.
 */
function isIsoDateOnly(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * True when the value starts like an ISO datetime.
 * UWM examples include timezone offsets and microseconds, so we do not
 * over-constrain the format.
 */
function isLikelyIsoDateTime(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value);
}

/**
 * Infer expected type from the UWM key suffix.
 */
function inferExpectedValueType(key) {
  if (typeof key !== 'string') return 'Unknown';
  if (key.endsWith('DateTime')) return 'DateTime';
  if (key.endsWith('Date')) return 'Date';
  return 'Unknown';
}

/**
 * Normalize a validated notification into a stable shape.
 */
function normalizeNotification(body, loanNumber) {
  const expectedValueType = inferExpectedValueType(body.key);

  return {
    loanNumber: String(loanNumber),
    key: body.key,
    value: body.value,
    expectedValueType,
    receivedAt: new Date().toISOString()
  };
}

/**
 * Validate the incoming webhook payload.
 */
function validateNotification(body, loanNumber, config) {
  const errors = [];

  if (!loanNumber || !String(loanNumber).trim()) {
    errors.push('Missing loanNumber path parameter');
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    errors.push('Missing JSON body object');
    return errors;
  }

  if (!body.key || typeof body.key !== 'string') {
    errors.push('Body.key is required and must be a string');
  }

  if (body.value == null || typeof body.value !== 'string') {
    errors.push('Body.value is required and must be a string');
  }

  /**
   * Stop here if the primitives are already invalid.
   */
  if (errors.length > 0) {
    return errors;
  }

  if (config.enforceSupportedKeys && !SUPPORTED_DATE_KEYS.has(body.key)) {
    errors.push(`Unsupported date-tracking key: ${body.key}`);
  }

  const expectedValueType = inferExpectedValueType(body.key);

  if (expectedValueType === 'Date' && !isIsoDateOnly(body.value)) {
    errors.push(`Body.value must be YYYY-MM-DD for key ${body.key}`);
  }

  if (expectedValueType === 'DateTime' && !isLikelyIsoDateTime(body.value)) {
    errors.push(`Body.value must be an ISO-like datetime string for key ${body.key}`);
  }

  return errors;
}

/**
 * Validate the shared-secret header if enabled.
 */
function validateWebhookAuth(event, config) {
  if (!config.requireWebhookAuth) {
    return { ok: true };
  }

  const provided = getHeader(event?.headers, config.webhookAuthHeaderName);
  const expected = process.env.WEBHOOK_AUTH_HEADER_VALUE;

  if (!expected) {
    return {
      ok: false,
      reason: `Missing environment variable WEBHOOK_AUTH_HEADER_VALUE while REQUIRE_WEBHOOK_AUTH=true`
    };
  }

  if (!provided) {
    return {
      ok: false,
      reason: `Missing required auth header: ${config.webhookAuthHeaderName}`
    };
  }

  if (!safeStringEquals(provided, expected)) {
    return {
      ok: false,
      reason: `Invalid auth header: ${config.webhookAuthHeaderName}`
    };
  }

  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/* Business Logic                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Put your real downstream side effects here.
 *
 * Good next hops:
 * - Salesforce upsert by loan number
 * - DynamoDB audit log
 * - SQS/EventBridge fan-out
 * - Internal webhook relay
 *
 * For now this function logs a normalized event and returns an acceptance shape.
 */
async function processNotification(notification, correlationId, config) {
  console.log(`[${correlationId}] Date tracking notification accepted`, {
    uwmEnv: config.uwmEnv,
    loanNumber: notification.loanNumber,
    key: notification.key,
    value: notification.value,
    expectedValueType: notification.expectedValueType,
    receivedAt: notification.receivedAt
  });

  return {
    accepted: true,
    disposition: 'logged'
  };
}

/* -------------------------------------------------------------------------- */
/* Selftest                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Internal selftest for Lambda-console proofing.
 * This is only allowed for direct invokes when ALLOW_SELFTEST=true.
 */
function runSelfTest(config) {
  const results = [];

  /**
   * Test 1: valid Date payload.
   */
  {
    const body = {
      key: 'InitialLoanEstimateDate',
      value: '2025-12-08'
    };
    const errors = validateNotification(body, '1526132422', config);

    results.push({
      name: 'Valid Date payload passes validation',
      passed: errors.length === 0,
      details: errors
    });
  }

  /**
   * Test 2: valid DateTime payload.
   */
  {
    const body = {
      key: '1003GeneratedDateTime',
      value: '2025-03-28T15:01:02.000000-05:00'
    };
    const errors = validateNotification(body, '1526132422', config);

    results.push({
      name: 'Valid DateTime payload passes validation',
      passed: errors.length === 0,
      details: errors
    });
  }

  /**
   * Test 3: unsupported key is rejected when enforcement is enabled.
   */
  {
    const body = {
      key: 'TotallyMadeUpDate',
      value: '2025-12-08'
    };
    const errors = validateNotification(body, '1526132422', {
      ...config,
      enforceSupportedKeys: true
    });

    results.push({
      name: 'Unsupported key is rejected',
      passed: errors.some((x) => x.includes('Unsupported date-tracking key')),
      details: errors
    });
  }

  /**
   * Test 4: Date key with DateTime value should fail.
   */
  {
    const body = {
      key: 'InitialLoanEstimateDate',
      value: '2025-12-08T10:00:00Z'
    };
    const errors = validateNotification(body, '1526132422', config);

    results.push({
      name: 'Date key rejects DateTime value',
      passed: errors.some((x) => x.includes('must be YYYY-MM-DD')),
      details: errors
    });
  }

  /**
   * Test 5: missing loan number should fail.
   */
  {
    const body = {
      key: 'InitialLoanEstimateDate',
      value: '2025-12-08'
    };
    const errors = validateNotification(body, null, config);

    results.push({
      name: 'Missing loanNumber is rejected',
      passed: errors.some((x) => x.includes('Missing loanNumber')),
      details: errors
    });
  }

  return {
    passed: results.every((x) => x.passed),
    testsRun: results.length,
    results
  };
}

/* -------------------------------------------------------------------------- */
/* Main Handler                                                               */
/* -------------------------------------------------------------------------- */

exports.handler = async (event) => {
  const config = getRuntimeConfig();
  const correlationId = getCorrelationId(event);
  const method = getMethod(event);
  const directInvoke = isDirectInvoke(event);

  try {
    if (config.logFullEvent) {
      console.log(`[${correlationId}] full incoming event`, event);
    } else {
      console.log(`[${correlationId}] date-tracking webhook request received`, {
        uwmEnv: config.uwmEnv,
        method,
        directInvoke,
        path: event?.rawPath || event?.path || null,
        pathParameters: event?.pathParameters || null
      });
    }

    /**
     * OPTIONS preflight support.
     */
    if (method === 'OPTIONS') {
      return jsonResponse(200, { ok: true }, config, correlationId);
    }

    /**
     * Allow internal direct invokes for console testing if configured.
     */
    if (directInvoke && !config.allowDirectInvoke) {
      return failure(
        403,
        {
          correlationId,
          code: 'DIRECT_INVOKE_DISABLED',
          message: 'Direct Lambda invoke is disabled'
        },
        config,
        correlationId
      );
    }

    /**
     * Real webhook traffic must be POST.
     */
    if (method !== 'POST' && method !== 'DIRECT') {
      return failure(
        405,
        {
          correlationId,
          code: 'METHOD_NOT_ALLOWED',
          message: 'Method not allowed. Use POST.'
        },
        config,
        correlationId
      );
    }

    const body = parseBody(event);

    /**
     * Selftest only for direct invokes.
     */
    if (
      directInvoke &&
      config.allowSelfTest &&
      (body?.action === 'selftest' || event?.action === 'selftest')
    ) {
      const selfTest = runSelfTest(config);

      return success(
        200,
        {
          correlationId,
          action: 'selftest',
          uwmEnv: config.uwmEnv,
          selfTest
        },
        config,
        correlationId
      );
    }

    /**
     * Enforce shared-secret auth for real HTTP traffic if enabled.
     */
    if (!directInvoke) {
      const authResult = validateWebhookAuth(event, config);

      if (!authResult.ok) {
        console.log(`[${correlationId}] webhook auth failed`, {
          reason: authResult.reason
        });

        return failure(
          401,
          {
            correlationId,
            code: 'UNAUTHORIZED_WEBHOOK',
            message: authResult.reason
          },
          config,
          correlationId
        );
      }
    }

    const loanNumber = getLoanNumber(event, body);
    const validationErrors = validateNotification(body, loanNumber, config);

    if (validationErrors.length > 0) {
      console.log(`[${correlationId}] validation failed`, {
        validationErrors
      });

      return failure(
        400,
        {
          correlationId,
          code: 'INVALID_WEBHOOK_PAYLOAD',
          message: 'Invalid webhook payload',
          validationErrors
        },
        config,
        correlationId
      );
    }

    const notification = normalizeNotification(body, loanNumber);
    const processResult = await processNotification(notification, correlationId, config);

    // Forward to Salesforce Apex REST endpoint
    let sfResult = { skipped: true };
    try {
      sfResult = await forwardToSalesforce('/uwm/date-tracking-sync', {
        loanNumber: notification.loanNumber,
        key: notification.key,
        value: notification.value
      }, correlationId);
    } catch (sfError) {
      console.error(`[${correlationId}] Salesforce forwarding error (non-fatal)`, {
        message: sfError?.message
      });
      sfResult = { success: false, skipped: false, error: sfError?.message };
    }

    /**
     * UWM expects 200 OK on successful POST requests.
     */
    return success(
      200,
      {
        correlationId,
        message: 'Date tracking notification processed successfully',
        accepted: processResult.accepted,
        disposition: processResult.disposition,
        loanNumber: notification.loanNumber,
        notification,
        salesforceSync: {
          forwarded: !sfResult.skipped,
          success: sfResult.success || false,
          mapped: sfResult.body?.mapped || false,
          recordId: sfResult.body?.recordId || null
        }
      },
      config,
      correlationId
    );
  } catch (error) {
    // Stack omitted intentionally — stack traces leak internal code paths
    // into CloudWatch and don't help diagnose UWM-side issues. The error
    // message + correlationId is enough to find the request in our logs
    // and X-Ray if it's enabled.
    console.log(`[${correlationId}] date-tracking webhook failed`, {
      message: error?.message,
      code: error?.code || null
    });

    return failure(
      500,
      {
        correlationId,
        code: 'INTERNAL_ERROR',
        message: error?.message || 'Unknown error'
      },
      config,
      correlationId
    );
  }
};