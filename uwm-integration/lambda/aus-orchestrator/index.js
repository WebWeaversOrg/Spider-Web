'use strict';

/**
 * ============================================================
 * UWM AUS Orchestrator - stage ready
 * ============================================================
 *
 * What this Lambda does
 * ---------------------
 * 1. Accepts API Gateway events or direct Lambda test events
 * 2. Routes one AUS action based on `action`
 * 3. Accepts an access token from the caller for live requests
 * 4. Supports mock mode for safe stage wiring tests
 * 5. Normalizes UWM responses into one stable shape
 * 6. Redacts secrets from logs and error output
 *
 * Supported actions
 * -----------------
 * - selftest
 * - attestFreeHardCredit
 * - orderFreeHardCredit
 * - credentialsStatus
 * - order
 * - status
 * - results
 * - selectMethod
 * - findings
 * - ezFindings
 * - creditReport
 *
 * Notes
 * -----
 * - Uses only built-in Node.js modules
 * - Does not mint OAuth tokens
 * - Expects `accessToken` on live requests
 * - Uses URL templates from environment variables
 */

const https = require('https');

/**
 * ============================================================
 * Constants
 * ============================================================
 */

// Default CORS values.
const DEFAULT_ALLOWED_ORIGIN = '*';
const DEFAULT_ALLOWED_HEADERS =
  'Content-Type,Authorization,correlationid,correlation-id';
const DEFAULT_ALLOWED_METHODS = 'GET,POST,PUT,OPTIONS';

// Default runtime controls.
const DEFAULT_HTTP_TIMEOUT_MS = 30000;
const DEFAULT_RETRY_429_DELAY_MS = 30000;
const DEFAULT_MAX_RESPONSE_PREVIEW_CHARS = 2000;

// Reused HTTPS agent for connection reuse.
const HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  maxSockets: 50
});

/**
 * ============================================================
 * Generic helpers
 * ============================================================
 */

/**
 * Build a standard JSON response for API Gateway.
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
 * Safely trim a string value.
 */
function safeTrim(value) {
  return typeof value === 'string' ? value.trim() : value;
}

/**
 * Convert a value into a boolean.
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
 * Convert a value into an integer.
 */
function toInteger(value, defaultValue) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

/**
 * Sleep helper for 429 retries.
 */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Generate or extract a correlation ID.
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
 * Parse JSON without throwing.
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
 * Parse API Gateway events and direct Lambda events.
 */
function parseEvent(event) {
  if (!event) {
    return {};
  }

  const query = event?.queryStringParameters || {};
  const headers = event?.headers || {};
  let bodyObject = {};

  if (typeof event.body === 'string') {
    let rawBody = event.body;

    if (event.isBase64Encoded) {
      try {
        rawBody = Buffer.from(event.body, 'base64').toString('utf8');
      } catch {
        throw createError(
          400,
          'Request body base64 decode failed.',
          'INVALID_BASE64_BODY'
        );
      }
    }

    if (rawBody.trim()) {
      try {
        bodyObject = JSON.parse(rawBody);
      } catch {
        throw createError(400, 'Request body is not valid JSON.', 'INVALID_JSON');
      }
    }
  } else if (event.body && typeof event.body === 'object') {
    bodyObject = event.body;
  } else if (!('body' in event)) {
    return event;
  }

  return {
    ...query,
    ...bodyObject,
    headers
  };
}

/**
 * Require a non-empty string field.
 */
function requireNonEmptyString(value, fieldName) {
  const trimmed = safeTrim(value);

  if (!trimmed || typeof trimmed !== 'string') {
    throw createError(400, `${fieldName} is required.`, 'MISSING_REQUIRED_FIELD');
  }

  return trimmed;
}

/**
 * Normalize DU / LP underwriting method.
 */
function normalizeUnderwritingMethod(value) {
  const normalized = safeTrim(value)?.toUpperCase();

  if (!normalized) {
    return null;
  }

  if (!['DU', 'LP'].includes(normalized)) {
    throw createError(
      400,
      'underwritingMethod must be DU or LP.',
      'INVALID_UNDERWRITING_METHOD'
    );
  }

  return normalized;
}

/**
 * Normalize action aliases into one canonical action name.
 */
function normalizeAction(value) {
  const raw = String(value || '').trim().toLowerCase();

  const map = {
    selftest: 'selftest',

    attest: 'attestFreeHardCredit',
    attestfreehardcredit: 'attestFreeHardCredit',
    freehardcreditattestation: 'attestFreeHardCredit',

    orderfreehardcredit: 'orderFreeHardCredit',
    ausorderwithfreehardcredit: 'orderFreeHardCredit',
    freehardcreditorder: 'orderFreeHardCredit',

    credentialsstatus: 'credentialsStatus',
    auscredentialsstatus: 'credentialsStatus',

    order: 'order',
    ausorder: 'order',

    status: 'status',
    orderstatus: 'status',
    ausorderstatus: 'status',

    results: 'results',
    ausresults: 'results',

    select: 'selectMethod',
    selectmethod: 'selectMethod',
    dulpselection: 'selectMethod',
    du_lp_selection: 'selectMethod',

    findings: 'findings',
    ausfindings: 'findings',

    ezfindings: 'ezFindings',
    ez: 'ezFindings',

    creditreport: 'creditReport',
    auscreditreport: 'creditReport'
  };

  return map[raw] || raw;
}

/**
 * Fill a URL template that uses tokens like {loanNumber}.
 */
function fillTemplate(template, tokens) {
  let output = String(template || '');

  for (const [key, value] of Object.entries(tokens || {})) {
    output = output.replaceAll(`{${key}}`, encodeURIComponent(String(value)));
  }

  return output;
}

/**
 * Build runtime config from environment variables.
 */
function getConfig() {
  return {
    // Action URL templates.
    attestUrlTemplate: safeTrim(process.env.UWM_AUS_ATTEST_URL_TEMPLATE),
    orderFreeHardUrlTemplate: safeTrim(
      process.env.UWM_AUS_ORDER_FREE_HARD_URL_TEMPLATE
    ),
    credentialsStatusUrlTemplate: safeTrim(
      process.env.UWM_AUS_CREDENTIALS_STATUS_URL_TEMPLATE
    ),
    orderUrlTemplate: safeTrim(process.env.UWM_AUS_ORDER_URL_TEMPLATE),
    statusUrlTemplate: safeTrim(process.env.UWM_AUS_STATUS_URL_TEMPLATE),
    resultsUrlTemplate: safeTrim(process.env.UWM_AUS_RESULTS_URL_TEMPLATE),
    selectUrlTemplate: safeTrim(process.env.UWM_AUS_SELECT_URL_TEMPLATE),
    findingsUrlTemplate: safeTrim(process.env.UWM_AUS_FINDINGS_URL_TEMPLATE),
    ezFindingsUrlTemplate: safeTrim(
      process.env.UWM_AUS_EZ_FINDINGS_URL_TEMPLATE
    ),
    creditReportUrlTemplate: safeTrim(
      process.env.UWM_AUS_CREDIT_REPORT_URL_TEMPLATE
    ),

    // Runtime controls.
    timeoutMs: toInteger(process.env.HTTP_TIMEOUT_MS, DEFAULT_HTTP_TIMEOUT_MS),
    retry429Once: coerceBoolean(process.env.RETRY_429_ONCE, true),
    retry429DelayMs: toInteger(
      process.env.RETRY_429_DELAY_MS ?? process.env.RETRY_429_DELAY,
      DEFAULT_RETRY_429_DELAY_MS
    ),
    useMock: coerceBoolean(process.env.USE_MOCK, false),
    easeEnv: safeTrim(process.env.EASE_ENV) || 'stage',

    // Logging / response controls.
    logResponseBody: coerceBoolean(
      process.env.LOG_RESPONSE_BODY ?? process.env.LOG_RESPONSE,
      false
    ),
    includeRawUwmInResponse: coerceBoolean(
      process.env.INCLUDE_RAW_UWM_IN_RESPONSE,
      false
    ),
    requireHttps: coerceBoolean(process.env.UWM_REQUIRE_HTTPS, true),
    maxResponsePreviewChars: toInteger(
      process.env.MAX_RESPONSE_PREVIEW_CHARS,
      DEFAULT_MAX_RESPONSE_PREVIEW_CHARS
    ),

    // Optional host allowlist.
    allowedHosts: String(process.env.UWM_ALLOWED_HOSTS || '')
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean)
  };
}

/**
 * Validate that required env vars exist for the requested action.
 */
function validateConfigForAction(action, config) {
  if (action === 'selftest') {
    return;
  }

  const map = {
    attestFreeHardCredit: ['attestUrlTemplate', 'UWM_AUS_ATTEST_URL_TEMPLATE'],
    orderFreeHardCredit: [
      'orderFreeHardUrlTemplate',
      'UWM_AUS_ORDER_FREE_HARD_URL_TEMPLATE'
    ],
    credentialsStatus: [
      'credentialsStatusUrlTemplate',
      'UWM_AUS_CREDENTIALS_STATUS_URL_TEMPLATE'
    ],
    order: ['orderUrlTemplate', 'UWM_AUS_ORDER_URL_TEMPLATE'],
    status: ['statusUrlTemplate', 'UWM_AUS_STATUS_URL_TEMPLATE'],
    results: ['resultsUrlTemplate', 'UWM_AUS_RESULTS_URL_TEMPLATE'],
    selectMethod: ['selectUrlTemplate', 'UWM_AUS_SELECT_URL_TEMPLATE'],
    findings: ['findingsUrlTemplate', 'UWM_AUS_FINDINGS_URL_TEMPLATE'],
    ezFindings: [
      'ezFindingsUrlTemplate',
      'UWM_AUS_EZ_FINDINGS_URL_TEMPLATE'
    ],
    creditReport: [
      'creditReportUrlTemplate',
      'UWM_AUS_CREDIT_REPORT_URL_TEMPLATE'
    ]
  };

  const pair = map[action];

  if (!pair) {
    return;
  }

  const [configKey, envName] = pair;

  if (!safeTrim(config[configKey])) {
    throw createError(
      500,
      `${envName} is required for action=${action}.`,
      'MISSING_ENV_VAR'
    );
  }
}

/**
 * Validate outbound URL security posture.
 */
function validateOutboundUrl(urlString, config) {
  let parsed;

  try {
    parsed = new URL(urlString);
  } catch {
    throw createError(500, `Invalid outbound URL: ${urlString}`, 'INVALID_OUTBOUND_URL');
  }

  if (config.requireHttps && parsed.protocol !== 'https:') {
    throw createError(
      500,
      `Outbound URL must use https: ${urlString}`,
      'INSECURE_OUTBOUND_URL'
    );
  }

  if (config.allowedHosts.length > 0) {
    const host = parsed.hostname.toLowerCase();

    const allowed = config.allowedHosts.some((allowedHost) => {
      return host === allowedHost || host.endsWith(`.${allowedHost}`);
    });

    if (!allowed) {
      throw createError(
        500,
        `Outbound host is not allowlisted: ${parsed.hostname}`,
        'DISALLOWED_OUTBOUND_HOST'
      );
    }
  }
}

/**
 * ============================================================
 * Request extraction helpers
 * ============================================================
 */

/**
 * Extract nested payload object if present.
 */
function getPayloadObject(request) {
  if (request?.payload && typeof request.payload === 'object') {
    return request.payload;
  }

  if (request?.body && typeof request.body === 'object') {
    return request.body;
  }

  return null;
}

/**
 * Extract AUS request ID from common field names.
 */
function getRequestId(request) {
  return (
    safeTrim(request?.requestId) ||
    safeTrim(request?.ausRequestId) ||
    safeTrim(request?.payload?.requestId) ||
    safeTrim(request?.payload?.ausRequestId) ||
    null
  );
}

/**
 * Extract loan number from common field names.
 */
function getLoanNumber(request) {
  return (
    safeTrim(request?.loanNumber) ||
    safeTrim(request?.payload?.loanNumber) ||
    null
  );
}

/**
 * Build an outbound descriptor for the selected AUS action.
 */
function buildRequestDescriptor(action, request, config) {
  const loanNumber = getLoanNumber(request);
  const entityId = safeTrim(request?.entityId);
  const contactId = safeTrim(request?.contactId);
  const nmlsNumber = safeTrim(request?.nmlsNumber);
  const requestId = getRequestId(request);
  const underwritingMethod = normalizeUnderwritingMethod(
    request?.underwritingMethod || request?.uwMethod || request?.ausMethod
  );
  const payload = getPayloadObject(request);

  let descriptor;

  switch (action) {
    case 'attestFreeHardCredit':
      descriptor = {
        action,
        method: 'PUT',
        url: fillTemplate(config.attestUrlTemplate, { loanNumber }),
        body: {
          entityId,
          contactId,
          nmlsNumber
        }
      };
      break;

    case 'orderFreeHardCredit':
      descriptor = {
        action,
        method: 'POST',
        url: fillTemplate(config.orderFreeHardUrlTemplate, { loanNumber }),
        body: {
          entityId,
          contactId,
          nmlsNumber
        }
      };
      break;

    case 'credentialsStatus':
      descriptor = {
        action,
        method: 'GET',
        url: fillTemplate(config.credentialsStatusUrlTemplate, {
          entityId,
          loanNumber
        }),
        body: null
      };
      break;

    case 'order':
      descriptor = {
        action,
        method: 'POST',
        url: fillTemplate(config.orderUrlTemplate, { loanNumber }),
        body: {
          ...(payload || {}),
          loanNumber: loanNumber || payload?.loanNumber
        }
      };
      break;

    case 'status':
      descriptor = {
        action,
        method: 'GET',
        url: fillTemplate(config.statusUrlTemplate, {
          loanNumber,
          requestId
        }),
        body: null
      };
      break;

    case 'results':
      descriptor = {
        action,
        method: 'GET',
        url: fillTemplate(config.resultsUrlTemplate, {
          loanNumber,
          requestId
        }),
        body: null
      };
      break;

    case 'selectMethod':
      descriptor = {
        action,
        method: 'POST',
        url: fillTemplate(config.selectUrlTemplate, { loanNumber }),
        body: {
          loanNumber,
          underwritingMethod
        }
      };
      break;

    case 'findings':
      descriptor = {
        action,
        method: 'GET',
        url: fillTemplate(config.findingsUrlTemplate, {
          loanNumber,
          UWMethod: underwritingMethod
        }),
        body: null
      };
      break;

    case 'ezFindings':
      descriptor = {
        action,
        method: 'GET',
        url: fillTemplate(config.ezFindingsUrlTemplate, {
          loanNumber,
          UWMethod: underwritingMethod
        }),
        body: null
      };
      break;

    case 'creditReport':
      descriptor = {
        action,
        method: 'GET',
        url: fillTemplate(config.creditReportUrlTemplate, {
          loanNumber,
          UWMethod: underwritingMethod
        }),
        body: null
      };
      break;

    default:
      throw createError(
        400,
        `Unsupported action '${action}'.`,
        'UNSUPPORTED_ACTION'
      );
  }

  validateOutboundUrl(descriptor.url, config);
  return descriptor;
}

/**
 * Validate the incoming request.
 */
function validateRequest(action, request, useMock) {
  const errors = [];

  const loanNumber = getLoanNumber(request);
  const requestId = getRequestId(request);
  const entityId = safeTrim(request?.entityId);
  const contactId = safeTrim(request?.contactId);
  const nmlsNumber = safeTrim(request?.nmlsNumber);
  const payload = getPayloadObject(request);
  const needsMethodActions = [
    'selectMethod',
    'findings',
    'ezFindings',
    'creditReport'
  ];

  if (action !== 'selftest' && !useMock) {
    if (!safeTrim(request?.accessToken)) {
      errors.push('accessToken is required.');
    }
  }

  if (
    [
      'attestFreeHardCredit',
      'orderFreeHardCredit',
      'credentialsStatus',
      'order',
      'status',
      'results',
      'selectMethod',
      'findings',
      'ezFindings',
      'creditReport'
    ].includes(action) &&
    !loanNumber
  ) {
    errors.push('loanNumber is required.');
  }

  if (['attestFreeHardCredit', 'orderFreeHardCredit'].includes(action)) {
    if (!entityId) errors.push('entityId is required.');
    if (!contactId) errors.push('contactId is required.');
    if (!nmlsNumber) errors.push('nmlsNumber is required.');
  }

  if (action === 'credentialsStatus' && !entityId) {
    errors.push('entityId is required.');
  }

  if (action === 'order' && !payload) {
    errors.push('payload is required for action=order.');
  }

  if (['status', 'results'].includes(action) && !requestId) {
    errors.push('requestId is required.');
  }

  if (needsMethodActions.includes(action)) {
    try {
      normalizeUnderwritingMethod(
        request?.underwritingMethod || request?.uwMethod || request?.ausMethod
      );
    } catch (error) {
      errors.push(error.message);
    }
  }

  return {
    isValid: errors.length === 0,
    errorCount: errors.length,
    errors
  };
}

/**
 * ============================================================
 * Redaction helpers
 * ============================================================
 */

/**
 * Redact sensitive strings.
 */
function redactSensitiveString(value) {
  if (value === undefined || value === null) {
    return value;
  }

  let cleaned = String(value);

  cleaned = cleaned.replace(
    /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
    'Bearer [REDACTED]'
  );
  cleaned = cleaned.replace(
    /"accessToken"\s*:\s*"[^"]*"/gi,
    '"accessToken":"[REDACTED]"'
  );
  cleaned = cleaned.replace(
    /"access_token"\s*:\s*"[^"]*"/gi,
    '"access_token":"[REDACTED]"'
  );
  cleaned = cleaned.replace(
    /"refresh_token"\s*:\s*"[^"]*"/gi,
    '"refresh_token":"[REDACTED]"'
  );
  cleaned = cleaned.replace(
    /"password"\s*:\s*"[^"]*"/gi,
    '"password":"[REDACTED]"'
  );
  cleaned = cleaned.replace(
    /"client_secret"\s*:\s*"[^"]*"/gi,
    '"client_secret":"[REDACTED]"'
  );
  cleaned = cleaned.replace(/\b\d{3}-?\d{2}-?\d{4}\b/g, '[REDACTED-SSN]');

  return cleaned;
}

/**
 * Recursively redact common sensitive object keys.
 */
function redactObject(value) {
  if (value === null || value === undefined) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(redactObject);
  }

  if (typeof value === 'object') {
    const out = {};

    for (const [key, item] of Object.entries(value)) {
      const lower = key.toLowerCase();

      if (
        [
          'accesstoken',
          'access_token',
          'refreshtoken',
          'refresh_token',
          'password',
          'clientsecret',
          'client_secret',
          'authorization',
          'ssn',
          'socialsecuritynumber'
        ].includes(lower)
      ) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactObject(item);
      }
    }

    return out;
  }

  if (typeof value === 'string') {
    return redactSensitiveString(value);
  }

  return value;
}

/**
 * Build a safe request summary for logs.
 */
function buildSafeRequestSummary(request) {
  return redactObject({
    action: request?.action || null,
    loanNumber: getLoanNumber(request),
    entityId: safeTrim(request?.entityId) || null,
    contactId: safeTrim(request?.contactId) || null,
    requestId: getRequestId(request),
    underwritingMethod:
      safeTrim(
        request?.underwritingMethod || request?.uwMethod || request?.ausMethod
      )?.toUpperCase() || null,
    useMock: coerceBoolean(request?.useMock, false),
    hasPayload: !!getPayloadObject(request)
  });
}

/**
 * Build a safe outbound request summary for logs.
 */
function buildSafeDescriptorSummary(descriptor) {
  return redactObject({
    action: descriptor?.action || null,
    method: descriptor?.method || null,
    url: descriptor?.url || null,
    body: descriptor?.body || null
  });
}

/**
 * ============================================================
 * HTTP execution
 * ============================================================
 */

/**
 * Execute a low-level HTTPS request.
 */
function httpRequest({ method, url, headers, timeoutMs, body }) {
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
        timeout: timeoutMs,
        agent: HTTPS_AGENT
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

    req.on('error', reject);

    if (body) {
      req.write(body);
    }

    req.end();
  });
}

/**
 * Execute a live UWM request and retry once on 429 when enabled.
 */
async function executeUwmRequest({
  descriptor,
  accessToken,
  config,
  correlationId
}) {
  const bodyString =
    descriptor.body === null || descriptor.body === undefined
      ? null
      : JSON.stringify(descriptor.body);

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'correlation-id': correlationId,
    'x-source-system': 'aws-aus-orchestrator'
  };

  if (bodyString) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(bodyString);
  }

  console.log(
    `[${correlationId}] AUS request starting`,
    buildSafeDescriptorSummary(descriptor)
  );

  const firstResponse = await httpRequest({
    method: descriptor.method,
    url: descriptor.url,
    headers,
    timeoutMs: config.timeoutMs,
    body: bodyString
  });

  if (
    firstResponse.statusCode === 429 &&
    config.retry429Once &&
    config.retry429DelayMs > 0
  ) {
    console.warn(`[${correlationId}] AUS received 429, retrying once after delay`, {
      retry429DelayMs: config.retry429DelayMs
    });

    await wait(config.retry429DelayMs);

    return httpRequest({
      method: descriptor.method,
      url: descriptor.url,
      headers,
      timeoutMs: config.timeoutMs,
      body: bodyString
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
 * Deterministic mock responses for stage wiring tests.
 */
function buildMockUwmResponse(action, request, config) {
  const requestId =
    Number.parseInt(getRequestId(request) || '12345678', 10) || 12345678;
  const loanNumber = getLoanNumber(request) || '1234567890';
  const underwritingMethod =
    normalizeUnderwritingMethod(
      request?.underwritingMethod ||
        request?.uwMethod ||
        request?.ausMethod ||
        'DU'
    ) || 'DU';

  const easeHost =
    String(config?.easeEnv || 'stage').toLowerCase() === 'prod'
      ? 'ease.uwm.com'
      : `ease.${String(config?.easeEnv || 'stage').toLowerCase()}.uwm.com`;

  switch (action) {
    case 'attestFreeHardCredit':
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          success: true,
          errorMessage: null,
          errorMessages: []
        })
      };

    case 'orderFreeHardCredit':
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          result: JSON.stringify({
            message: 'AUS has been ordered successfully on the loan.',
            requestId
          }),
          success: true,
          errorMessage: null,
          errorMessages: []
        })
      };

    case 'credentialsStatus':
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          accountCredentialsValid: true,
          individualCredentialsValid: true,
          success: true,
          errorMessage: null,
          errorMessages: []
        })
      };

    case 'order':
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          result: JSON.stringify({
            message: 'AUS has been ordered successfully on the loan.',
            requestId
          }),
          success: true,
          errorMessage: null,
          errorMessages: []
        })
      };

    case 'status':
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          result: JSON.stringify({
            message: 'Completed'
          }),
          success: true,
          errorMessage: null,
          errorMessages: []
        })
      };

    case 'results':
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          RequestId: requestId,
          GlobalError: false,
          GlobalErrorMessage: null,
          Output: [
            {
              AusType:
                underwritingMethod === 'DU'
                  ? 'DESKTOP UNDERWRITER'
                  : 'LOAN PRODUCT ADVISOR',
              ResultSetValues: [
                {
                  Name: 'TRAC Eligible',
                  CriteriaError: false,
                  Disclaimer: null,
                  Value: 'Eligible',
                  EvaluatedResult: true
                },
                {
                  Name: 'Appraisal Waiver Eligible',
                  CriteriaError: false,
                  Disclaimer: null,
                  Value: 'No',
                  EvaluatedResult: false
                }
              ],
              ProcessedErrors: false,
              FatalError: false,
              FatalErrorMessage: ''
            }
          ]
        })
      };

    case 'selectMethod':
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          success: true,
          errorMessage: null,
          errorMessages: []
        })
      };

    case 'findings':
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          findingsUrl:
            `https://${easeHost}/Lending/Origination/Loan/${loanNumber}/${loanNumber}` +
            `/AUS/${underwritingMethod === 'DU' ? 'DUFindings' : 'LPFindings'}`,
          success: true,
          errorMessage: null,
          errorMessages: []
        })
      };

    case 'ezFindings':
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          findingsDetailedPdfUrl:
            `https://${easeHost}/Lending/Origination/Loan/${loanNumber}/${loanNumber}` +
            '/AUS/RenderEZfindingsRequirementsToPdf',
          success: true,
          errorMessage: null,
          errorMessages: []
        })
      };

    case 'creditReport':
      return {
        statusCode: 200,
        headers: {},
        body: JSON.stringify({
          creditReportLinks: {
            primary:
              `https://${easeHost}/Lending/Origination/Loan/${loanNumber}/${loanNumber}` +
              '/AUS/CreditReport'
          },
          success: true,
          errorMessage: null,
          errorMessages: []
        })
      };

    default:
      return {
        statusCode: 400,
        headers: {},
        body: JSON.stringify({
          success: false,
          errorMessage: `No mock exists for action '${action}'.`,
          errorMessages: []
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
 * Extract TRAC eligibility from results payload.
 */
function extractTracEligibility(parsedBody) {
  const output = Array.isArray(parsedBody?.Output) ? parsedBody.Output : [];

  for (const item of output) {
    const resultSetValues = Array.isArray(item?.ResultSetValues)
      ? item.ResultSetValues
      : [];

    for (const result of resultSetValues) {
      if (String(result?.Name || '').trim().toLowerCase() === 'trac eligible') {
        return {
          value: result?.Value ?? null,
          evaluatedResult: result?.EvaluatedResult ?? null
        };
      }
    }
  }

  return null;
}

/**
 * Safe preview for non-JSON response bodies.
 */
function configSafeBodyPreview(value, config) {
  const body = redactSensitiveString(String(value || ''));

  return body.length > config.maxResponsePreviewChars
    ? `${body.slice(0, config.maxResponsePreviewChars)}...[truncated]`
    : body;
}

/**
 * Normalize a UWM response into one stable response object.
 */
function normalizeUwmResponse({
  action,
  response,
  request,
  descriptor,
  correlationId,
  config
}) {
  const parsedBody = tryParseJson(response.body) || response.body;

  const parsedResult =
    typeof parsedBody === 'object' && parsedBody !== null
      ? tryParseJson(parsedBody.result)
      : null;

  const normalized = {
    requestId:
      parsedResult?.requestId ??
      parsedBody?.RequestId ??
      getRequestId(request) ??
      null,

    message:
      parsedResult?.message ??
      parsedBody?.message ??
      parsedBody?.errorMessage ??
      null,

    orderStatus:
      action === 'status'
        ? parsedResult?.message || null
        : null,

    findingsUrl: parsedBody?.findingsUrl || null,
    findingsDetailedPdfUrl: parsedBody?.findingsDetailedPdfUrl || null,
    creditReportLinks: parsedBody?.creditReportLinks || null,

    accountCredentialsValid: parsedBody?.accountCredentialsValid ?? null,
    individualCredentialsValid: parsedBody?.individualCredentialsValid ?? null,

    underwritingMethod:
      safeTrim(
        request?.underwritingMethod || request?.uwMethod || request?.ausMethod
      )?.toUpperCase() || null,

    tracEligibility:
      action === 'results' ? extractTracEligibility(parsedBody) : null,

    resultsSummary:
      action === 'results'
        ? {
            outputCount: Array.isArray(parsedBody?.Output)
              ? parsedBody.Output.length
              : 0,
            globalError: parsedBody?.GlobalError ?? null,
            globalErrorMessage: parsedBody?.GlobalErrorMessage ?? null
          }
        : null
  };

  const responsePayload = {
    success:
      response.statusCode >= 200 &&
      response.statusCode < 300 &&
      parsedBody?.success !== false,

    correlationId,
    action,

    request: {
      loanNumber: getLoanNumber(request),
      entityId: safeTrim(request?.entityId) || null,
      contactId: safeTrim(request?.contactId) || null,
      requestId: getRequestId(request),
      underwritingMethod:
        safeTrim(
          request?.underwritingMethod || request?.uwMethod || request?.ausMethod
        )?.toUpperCase() || null,
      usedMock: coerceBoolean(request?.useMock, false) || false
    },

    normalized,

    uwm: {
      httpStatus: response.statusCode,
      method: descriptor?.method || null,
      url: descriptor?.url || null,
      parsedResult: parsedResult || null
    }
  };

  if (config.includeRawUwmInResponse) {
    responsePayload.uwm.raw =
      typeof parsedBody === 'object'
        ? redactObject(parsedBody)
        : configSafeBodyPreview(parsedBody, config);
  }

  return responsePayload;
}

/**
 * ============================================================
 * Self-tests
 * ============================================================
 */

/**
 * Run internal tests that do not call UWM.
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
    assert(normalizeAction('status') === 'status', 'status alias failed');
    assert(
      normalizeAction('credentialsStatus') === 'credentialsStatus',
      'credentialsStatus alias failed'
    );
    assert(
      normalizeAction('ezfindings') === 'ezFindings',
      'ezFindings alias failed'
    );
    assert(
      normalizeAction('duLPselection') === 'selectMethod',
      'selectMethod alias failed'
    );
  });

  record('template replacement works', () => {
    const built = fillTemplate(
      'https://example.com/{loanNumber}?id={requestId}',
      {
        loanNumber: '1234567890',
        requestId: '555'
      }
    );

    assert(
      built === 'https://example.com/1234567890?id=555',
      'template replacement failed'
    );
  });

  record('invalid underwriting method is rejected', () => {
    let threw = false;

    try {
      normalizeUnderwritingMethod('XYZ');
    } catch (error) {
      threw = error.code === 'INVALID_UNDERWRITING_METHOD';
    }

    assert(threw, 'Expected INVALID_UNDERWRITING_METHOD');
  });

  record('mock order response exposes requestId', () => {
    const mockResponse = buildMockUwmResponse(
      'order',
      {
        loanNumber: '1234567890',
        payload: { loanNumber: '1234567890' }
      },
      config
    );

    const normalized = normalizeUwmResponse({
      action: 'order',
      response: mockResponse,
      request: {
        action: 'order',
        loanNumber: '1234567890',
        payload: { loanNumber: '1234567890' }
      },
      descriptor: {
        action: 'order',
        method: 'POST',
        url: 'https://api.example.com/loan/1234567890/AUS/order'
      },
      correlationId: 'selftest',
      config
    });

    assert(normalized.success === true, 'Expected mock order success');
    assert(
      normalized.normalized.requestId === 12345678,
      'Expected mock requestId 12345678'
    );
  });

  record('mock results response exposes TRAC eligibility', () => {
    const mockResponse = buildMockUwmResponse(
      'results',
      {
        loanNumber: '1234567890',
        requestId: '12345678',
        underwritingMethod: 'DU'
      },
      config
    );

    const normalized = normalizeUwmResponse({
      action: 'results',
      response: mockResponse,
      request: {
        action: 'results',
        loanNumber: '1234567890',
        requestId: '12345678',
        underwritingMethod: 'DU'
      },
      descriptor: {
        action: 'results',
        method: 'GET',
        url: 'https://api.example.com/loan/1234567890/AUS/results?ausRequestId=12345678'
      },
      correlationId: 'selftest',
      config
    });

    assert(normalized.success === true, 'Expected mock results success');
    assert(
      normalized.normalized.tracEligibility?.value === 'Eligible',
      'Expected TRAC Eligible'
    );
  });

  record('redaction removes access tokens and SSNs', () => {
    const redacted = redactSensitiveString(
      '{"access_token":"abc123","password":"secret","ssn":"123-45-6789"}'
    );

    assert(
      redacted.includes('[REDACTED]') || redacted.includes('[REDACTED-SSN]'),
      'Expected redaction'
    );
    assert(!redacted.includes('abc123'), 'access token should be redacted');
    assert(!redacted.includes('123-45-6789'), 'SSN should be redacted');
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

/**
 * Lambda entry point.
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
      return jsonResponse(200, { ok: true });
    }

    const request = parseEvent(event);

    const action = normalizeAction(
      request?.action ||
        (Object.keys(request || {}).length === 0 ? 'selftest' : '')
    );

    if (!action) {
      throw createError(400, 'action is required.', 'MISSING_ACTION');
    }

    console.log(
      `[${correlationId}] aus-orchestrator request received`,
      buildSafeRequestSummary({
        ...request,
        action
      })
    );

    if (action === 'selftest') {
      const selfTest = runSelfTests(config);

      return jsonResponse(selfTest.passed ? 200 : 500, {
        success: selfTest.passed,
        correlationId,
        action,
        metadata: {
          timeoutMs: config.timeoutMs,
          retry429Once: config.retry429Once,
          retry429DelayMs: config.retry429DelayMs,
          easeEnv: config.easeEnv,
          useMock: config.useMock,
          requireHttps: config.requireHttps,
          includeRawUwmInResponse: config.includeRawUwmInResponse,
          allowedHosts: config.allowedHosts
        },
        selfTest
      });
    }

    validateConfigForAction(action, config);

    const useMock = coerceBoolean(request?.useMock, false) || config.useMock;
    const validation = validateRequest(action, request, useMock);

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

    const uwmResponse = useMock
      ? buildMockUwmResponse(action, request, config)
      : await executeUwmRequest({
          descriptor,
          accessToken: requireNonEmptyString(request?.accessToken, 'accessToken'),
          config,
          correlationId
        });

    if (config.logResponseBody) {
      console.log(`[${correlationId}] AUS raw response`, {
        action,
        statusCode: uwmResponse.statusCode,
        body: configSafeBodyPreview(uwmResponse.body, config)
      });
    } else {
      console.log(`[${correlationId}] AUS response received`, {
        action,
        statusCode: uwmResponse.statusCode,
        bodyLength: String(uwmResponse.body || '').length
      });
    }

    const normalized = normalizeUwmResponse({
      action,
      response: uwmResponse,
      request: {
        ...request,
        useMock
      },
      descriptor,
      correlationId,
      config
    });

    return jsonResponse(uwmResponse.statusCode || 200, normalized);
  } catch (error) {
    console.error(`[${correlationId}] aus-orchestrator failure`, {
      message: redactSensitiveString(error?.message),
      code: error?.code,
      statusCode: error?.statusCode,
      stack: redactSensitiveString(error?.stack)
    });

    return jsonResponse(error?.statusCode || 500, {
      success: false,
      correlationId,
      code: error?.code || 'UNHANDLED_ERROR',
      message: error?.message || 'Unhandled aus-orchestrator error.'
    });
  }
};