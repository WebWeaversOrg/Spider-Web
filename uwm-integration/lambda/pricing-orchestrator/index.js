'use strict';

/**
 * UWM Pricing Orchestrator - stage ready
 *
 * Supported actions:
 * - selftest
 * - disclaimers
 * - mortgage-layout-light
 * - mortgage-layout-full
 * - scenario-info
 * - heloc-layout
 * - heloc-pricequote
 *
 * Notes:
 * - Uses native fetch in modern Lambda Node runtimes.
 * - Reads credentials + endpoint URLs from Secrets Manager.
 * - Supports API Gateway events and direct Lambda test events.
 * - Includes optional mock mode for safe wiring tests.
 * - Keeps logs structured and avoids dumping secrets.
 */

const {
  SecretsManagerClient,
  GetSecretValueCommand
} = require('@aws-sdk/client-secrets-manager');

// Enable HTTP keep-alive for the native fetch() global. Reuses TCP+TLS
// connections across warm Lambda invocations — saves ~150-400ms per call
// against api.uwm.com by skipping the TLS handshake. Node 18+ ships undici
// as the fetch backend; setting the global dispatcher applies to every
// fetch() call in this Lambda automatically.
const { Agent: UndiciAgent, setGlobalDispatcher } = require('undici');
setGlobalDispatcher(new UndiciAgent({
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 600_000,
  pipelining: 1,
  connections: 10
}));

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Default CORS values.
 */
const DEFAULT_ALLOWED_ORIGIN = '*';
const DEFAULT_ALLOWED_HEADERS =
  'Content-Type,Authorization,correlationid,correlation-id';
const DEFAULT_ALLOWED_METHODS = 'GET,POST,OPTIONS';

/**
 * Default timeout for outbound requests.
 */
const DEFAULT_TIMEOUT_MS = 30000;

/* -------------------------------------------------------------------------- */
/* Runtime config                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Centralized runtime configuration.
 */
const CONFIG = {
  secretName: process.env.UWM_SECRET_NAME || '',
  timeoutMs: Number(process.env.UWM_TIMEOUT_MS || DEFAULT_TIMEOUT_MS),
  logLevel: String(process.env.LOG_LEVEL || 'info').toLowerCase(),
  allowedOrigin: process.env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN,
  allowedHeaders: process.env.ALLOWED_HEADERS || DEFAULT_ALLOWED_HEADERS,
  allowedMethods: process.env.ALLOWED_METHODS || DEFAULT_ALLOWED_METHODS,
  useMock: String(process.env.USE_MOCK || 'false').toLowerCase() === 'true',
  requireHttps:
    String(process.env.UWM_REQUIRE_HTTPS || 'true').toLowerCase() === 'true',
  allowedHosts: String(
    process.env.UWM_ALLOWED_HOSTS || 'api.uwm.com,sso.uwm.com'
  )
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
};

/**
 * Reuse Secrets Manager client across invocations.
 */
const secretsClient = new SecretsManagerClient({});

/* -------------------------------------------------------------------------- */
/* Logging helpers                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Extract or generate a correlation ID.
 */
function getCorrelationId(event) {
  const headers = event?.headers || {};

  return (
    headers.correlationid ||
    headers['correlation-id'] ||
    headers.CorrelationId ||
    headers['Correlation-Id'] ||
    event?.correlationId ||
    `cid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
}

/**
 * Determine whether a log level should be emitted.
 */
function shouldLog(level) {
  const order = {
    error: 0,
    warn: 1,
    info: 2,
    debug: 3
  };

  return order[level] <= order[CONFIG.logLevel];
}

/**
 * Structured logger.
 */
function log(level, correlationId, message, meta) {
  if (!shouldLog(level)) {
    return;
  }

  if (meta !== undefined) {
    console.log(`[${correlationId}] ${message}`, meta);
  } else {
    console.log(`[${correlationId}] ${message}`);
  }
}

/**
 * Mask a sensitive value for logs.
 */
function mask(value, keepStart = 3, keepEnd = 2) {
  if (value == null) {
    return null;
  }

  const s = String(value);

  if (s.length <= keepStart + keepEnd) {
    return '*'.repeat(s.length);
  }

  return `${s.slice(0, keepStart)}${'*'.repeat(
    Math.max(0, s.length - keepStart - keepEnd)
  )}${s.slice(-keepEnd)}`;
}

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Safely stringify any value for logs/errors.
 */
function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Produce a shortened payload preview for logs.
 */
function summarizePayload(payload) {
  try {
    const text = JSON.stringify(payload);
    return text.length > 500 ? `${text.slice(0, 500)}...` : text;
  } catch {
    return '[unserializable payload]';
  }
}

/**
 * Validate outbound URL security posture.
 */
function validateUrl(urlString) {
  const parsed = new URL(urlString);

  if (CONFIG.requireHttps && parsed.protocol !== 'https:') {
    throw new Error(`Outbound URL must use https: ${urlString}`);
  }

  if (CONFIG.allowedHosts.length > 0) {
    const host = parsed.hostname.toLowerCase();

    const allowed = CONFIG.allowedHosts.some((allowedHost) => {
      return host === allowedHost || host.endsWith(`.${allowedHost}`);
    });

    if (!allowed) {
      throw new Error(
        `Outbound host is not allowlisted: ${parsed.hostname}`
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* HTTP helpers                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Fetch with timeout and URL validation.
 */
async function fetchWithTimeout(
  url,
  options = {},
  timeoutMs = CONFIG.timeoutMs
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    validateUrl(url);

    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parse response body as JSON when possible, else text.
 */
async function parseResponseBody(response) {
  const text = await response.text();

  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/* -------------------------------------------------------------------------- */
/* Response helpers                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Build a standard API Gateway response.
 */
function jsonResponse(statusCode, body, extraHeaders = {}) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': CONFIG.allowedOrigin,
      'Access-Control-Allow-Headers': CONFIG.allowedHeaders,
      'Access-Control-Allow-Methods': CONFIG.allowedMethods,
      ...extraHeaders
    },
    body: JSON.stringify(body, null, 2)
  };
}

/**
 * Success wrapper.
 */
function success(statusCode, payload) {
  return jsonResponse(statusCode, {
    success: true,
    ...payload
  });
}

/**
 * Failure wrapper.
 */
function failure(statusCode, payload) {
  return jsonResponse(statusCode, {
    success: false,
    ...payload
  });
}

/* -------------------------------------------------------------------------- */
/* Event parsing                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Parse API Gateway and direct Lambda test events.
 */
function parseEvent(event) {
  if (!event) {
    return {};
  }

  if (typeof event.body === 'string') {
    try {
      return JSON.parse(event.body);
    } catch {
      return {};
    }
  }

  if (typeof event.body === 'object' && event.body !== null) {
    return event.body;
  }

  if (typeof event === 'object') {
    return event;
  }

  return {};
}

/* -------------------------------------------------------------------------- */
/* Secrets                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Load secret JSON from Secrets Manager.
 */
async function getSecret(secretName, correlationId) {
  if (!secretName) {
    throw new Error('Missing environment variable UWM_SECRET_NAME');
  }

  log('info', correlationId, 'Reading secret', {
    secretName
  });

  const result = await secretsClient.send(
    new GetSecretValueCommand({
      SecretId: secretName
    })
  );

  if (!result.SecretString) {
    throw new Error(`Secret ${secretName} has no SecretString`);
  }

  const secret = JSON.parse(result.SecretString);

  log('info', correlationId, 'Secret loaded', {
    token_url: secret.token_url,
    scope: secret.scope,
    pricing_disclaimers_url: secret.pricing_disclaimers_url,
    pricing_mortgage_layout_url_v1: secret.pricing_mortgage_layout_url_v1,
    pricing_mortgage_layout_url_v2: secret.pricing_mortgage_layout_url_v2,
    pricing_heloc_layout_url: secret.pricing_heloc_layout_url,
    heloc_create_quote_url: secret.heloc_create_quote_url,
    client_id_masked: mask(secret.client_id),
    username_masked: mask(secret.username)
  });

  return secret;
}

/**
 * Validate the secret shape.
 */
function validateSecret(secret) {
  const required = [
    'client_id',
    'client_secret',
    'username',
    'password',
    'scope',
    'token_url',
    'grant_type',
    'pricing_disclaimers_url',
    'pricing_mortgage_layout_url_v1',
    'pricing_mortgage_layout_url_v2'
  ];

  const missing = required.filter((key) => !secret[key]);

  if (missing.length > 0) {
    throw new Error(
      `Missing required secret keys: ${missing.join(', ')}`
    );
  }
}

/* -------------------------------------------------------------------------- */
/* OAuth                                                                      */
/* -------------------------------------------------------------------------- */

// Module-scoped OAuth token cache. Survives across warm Lambda invocations.
// Cuts ~500-1500ms per invocation by skipping the UWM SSO round-trip.
let cachedAccessToken = null;
let cachedTokenExpiresAt = 0;
const TOKEN_REFRESH_BUFFER_MS = 60 * 1000; // refresh 60s before actual expiry

function invalidateAccessTokenCache(reason) {
  if (cachedAccessToken) {
    log('warn', 'system', 'OAuth token cache invalidated', { reason: reason || 'unspecified' });
  }
  cachedAccessToken = null;
  cachedTokenExpiresAt = 0;
}

/**
 * Request an OAuth access token from UWM. Uses an in-memory cache that
 * persists across warm Lambda invocations; only re-fetches when expired
 * or invalidated by an upstream 401.
 */
async function getAccessToken(secret, correlationId) {
  const now = Date.now();
  if (cachedAccessToken && now < cachedTokenExpiresAt) {
    log('info', correlationId, 'OAuth token cache hit', {
      ms_until_expiry: cachedTokenExpiresAt - now
    });
    return cachedAccessToken;
  }

  // V8 adds client-credentials grant support. When the secret's grant_type
  // is 'client-credentials', use client_id + client_secret + scope only (no
  // username/password). Falls back to the existing password flow for
  // backwards compatibility when grant_type is 'password' or unset.
  const grantType = secret.grant_type || 'password';
  let formParams;

  if (grantType === 'client-credentials') {
    formParams = {
      grant_type: 'client-credentials',
      client_id: secret.client_id,
      client_secret: secret.client_secret,
      scope: secret.scope || 'https://api.uwm.com/loanorigination'
    };
  } else {
    formParams = {
      grant_type: grantType,
      client_id: secret.client_id,
      client_secret: secret.client_secret,
      username: secret.username,
      password: secret.password,
      scope: secret.scope
    };
  }

  const form = new URLSearchParams(formParams);

  log('info', correlationId, 'Requesting OAuth token', {
    token_url: secret.token_url,
    grant_type: grantType,
    scope: formParams.scope,
    username_length: grantType === 'client-credentials' ? 'n/a' : String(secret.username || '').length,
    password_length: grantType === 'client-credentials' ? 'n/a' : String(secret.password || '').length
  });

  const response = await fetchWithTimeout(secret.token_url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: form.toString()
  });

  const body = await parseResponseBody(response);

  if (!response.ok) {
    throw new Error(
      `OAuth token request failed with ${response.status}: ${safeStringify(
        body
      )}`
    );
  }

  if (!body?.access_token) {
    throw new Error(
      `OAuth token response missing access_token: ${safeStringify(body)}`
    );
  }

  // Cache the new token. UWM tokens default to 3600s; respect whatever
  // the server tells us, refresh 60s early to avoid expiry-during-flight.
  const expiresInSec = Number.isFinite(body.expires_in) ? Number(body.expires_in) : 3600;
  cachedAccessToken = body.access_token;
  cachedTokenExpiresAt = Date.now() + Math.max(expiresInSec * 1000 - TOKEN_REFRESH_BUFFER_MS, 30 * 1000);

  log('info', correlationId, 'OAuth token acquired and cached', {
    token_type: body.token_type,
    expires_in: expiresInSec,
    cached_until_epoch_ms: cachedTokenExpiresAt,
    token_preview: `${String(body.access_token).slice(0, 16)}...`
  });

  return body.access_token;
}

/* -------------------------------------------------------------------------- */
/* UWM Pricing API helpers                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Call a GET pricing endpoint.
 */
async function uwmGet(url, accessToken, correlationId) {
  log('info', correlationId, 'Calling UWM GET endpoint', {
    url
  });

  const response = await fetchWithTimeout(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json'
    }
  });

  const body = await parseResponseBody(response);

  if (!response.ok) {
    if (response.status === 401) {
      invalidateAccessTokenCache(`UWM GET returned 401: ${url}`);
    }
    throw new Error(
      `UWM GET failed with ${response.status}: ${safeStringify(body)}`
    );
  }

  return body;
}

/**
 * Call a POST pricing endpoint.
 */
async function uwmPost(url, accessToken, payload, correlationId) {
  log('info', correlationId, 'Calling UWM POST endpoint', {
    url,
    payloadPreview: summarizePayload(payload)
  });

  const response = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json'
    },
    body: JSON.stringify(payload)
  });

  const body = await parseResponseBody(response);

  if (!response.ok) {
    if (response.status === 401) {
      invalidateAccessTokenCache(`UWM POST returned 401: ${url}`);
    }
    throw new Error(
      `UWM POST failed with ${response.status}: ${safeStringify(body)}`
    );
  }

  return body;
}

/* -------------------------------------------------------------------------- */
/* Validators                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Ensure action is supported.
 */
function requireAction(action) {
  const allowed = [
    'selftest',
    'disclaimers',
    'mortgage-layout-light',
    'mortgage-layout-full',
    'scenario-info',
    'pricequote',
    'float',
    'lock',
    'heloc-layout',
    'heloc-pricequote'
  ];

  if (!allowed.includes(action)) {
    throw new Error(
      `Invalid action. Allowed actions: ${allowed.join(', ')}`
    );
  }
}

/**
 * Coerce a scenario ID to a number and validate it.
 */
function requireScenarioId(value) {
  const parsed = Number(value);

  if (!Number.isFinite(parsed)) {
    throw new Error('obfuscatedScenarioId must be a number');
  }

  return parsed;
}

/**
 * Validate scenario-info input.
 */
function validateScenarioInfoInput(body) {
  body.obfuscatedScenarioId = requireScenarioId(body.obfuscatedScenarioId);
}

/* -------------------------------------------------------------------------- */
/* Normalizers                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Normalize disclaimers response.
 */
function normalizeDisclaimers(raw) {
  const items = Array.isArray(raw) ? raw : [];

  return {
    disclaimersCount: items.length,
    disclaimers: items.map((item) => ({
      header: item.DisclaimerHeader ?? null,
      description: item.DisclaimerDescription ?? null
    })),
    raw
  };
}

/**
 * Normalize mortgage layout response.
 */
function normalizeLayout(raw, layoutType) {
  return {
    layoutType,
    hasResponse: raw != null,
    raw
  };
}

/**
 * Normalize scenario-info response.
 */
function normalizeScenarioInfo(raw) {
  return {
    pricingAvailable: !!raw,
    obfuscatedScenarioId:
      raw?.obfuscatedScenarioId ?? raw?.ObfuscatedScenarioId ?? null,
    borrowerName: raw?.borrowerName ?? null,
    legalDisclaimer: raw?.legalDisclaimer ?? null,
    quotedDate: raw?.quotedDate ?? null,
    effectiveDate: raw?.effectiveDate ?? null,
    commitmentPeriod: raw?.commitmentPeriod ?? null,
    brokerage: raw?.brokerage ?? null,
    loanOfficer: raw?.loanOfficer ?? null,
    validQuoteItemsCount: Array.isArray(raw?.validQuoteItems)
      ? raw.validQuoteItems.length
      : 0,
    invalidQuoteItemsCount: Array.isArray(raw?.invalidQuoteItems)
      ? raw.invalidQuoteItems.length
      : 0,
    raw
  };
}

/* -------------------------------------------------------------------------- */
/* Mock mode                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Build deterministic mock responses for safe testing.
 */
function buildMockResponse(action, body) {
  switch (action) {
    case 'disclaimers':
      return [
        {
          DisclaimerHeader: 'Mock Header',
          DisclaimerDescription: 'Mock disclaimer description.'
        }
      ];

    case 'mortgage-layout-light':
      return {
        Mock: true,
        LayoutType: 'v1'
      };

    case 'mortgage-layout-full':
      return {
        Mock: true,
        LayoutType: 'v2'
      };

    case 'heloc-layout':
      return {
        Mock: true,
        LayoutType: 'heloc'
      };

    case 'heloc-pricequote':
      return {
        obfuscatedScenarioId: 'mock-heloc-scenario',
        commitmentPeriod: 'Mock',
        validQuoteItems: [],
        invalidQuoteItems: [],
        errorMessages: []
      };

    case 'scenario-info':
      return {
        ObfuscatedScenarioId: body.obfuscatedScenarioId,
        borrowerName: 'Mock Borrower',
        legalDisclaimer: 'Mock disclaimer',
        validQuoteItems: [{ name: 'Rate' }],
        invalidQuoteItems: []
      };

    default:
      return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Action handlers                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Internal self-test.
 */
async function handleSelfTest(correlationId) {
  const tests = [
    {
      name: 'config has secret name',
      passed: !!CONFIG.secretName
    },
    {
      name: 'timeout is valid',
      passed: Number.isFinite(CONFIG.timeoutMs) && CONFIG.timeoutMs > 0
    },
    {
      name: 'native fetch available',
      passed: typeof fetch === 'function'
    }
  ];

  return success(200, {
    correlationId,
    action: 'selftest',
    selfTest: {
      passed: tests.every((t) => t.passed),
      testsRun: tests.length,
      results: tests
    }
  });
}

/**
 * Handle pricing disclaimers.
 */
async function handleDisclaimers(secret, accessToken, correlationId) {
  const raw = CONFIG.useMock
    ? buildMockResponse('disclaimers', {})
    : await uwmGet(
        secret.pricing_disclaimers_url,
        accessToken,
        correlationId
      );

  const normalized = normalizeDisclaimers(raw);

  log('info', correlationId, 'Pricing disclaimers succeeded', {
    disclaimersCount: normalized.disclaimersCount
  });

  return success(200, {
    correlationId,
    action: 'disclaimers',
    ...normalized
  });
}

/**
 * Handle lightweight mortgage layout.
 */
async function handleMortgageLayoutLight(
  secret,
  accessToken,
  correlationId
) {
  const payload = {
    PreScenarioId: null,
    ObfuscatedScenarioId: null
  };

  const raw = CONFIG.useMock
    ? buildMockResponse('mortgage-layout-light', payload)
    : await uwmPost(
        secret.pricing_mortgage_layout_url_v1,
        accessToken,
        payload,
        correlationId
      );

  const normalized = normalizeLayout(raw, 'lightweight-mortgage');

  log('info', correlationId, 'Lightweight mortgage layout succeeded');

  return success(200, {
    correlationId,
    action: 'mortgage-layout-light',
    ...normalized
  });
}

/**
 * Handle full mortgage layout.
 */
async function handleMortgageLayoutFull(
  secret,
  accessToken,
  correlationId
) {
  const payload = {
    PreScenarioId: null,
    ObfuscatedScenarioId: null
  };

  const raw = CONFIG.useMock
    ? buildMockResponse('mortgage-layout-full', payload)
    : await uwmPost(
        secret.pricing_mortgage_layout_url_v2,
        accessToken,
        payload,
        correlationId
      );

  const normalized = normalizeLayout(raw, 'full-mortgage');

  log('info', correlationId, 'Full mortgage layout succeeded');

  return success(200, {
    correlationId,
    action: 'mortgage-layout-full',
    ...normalized
  });
}

/**
 * Handle HELOC pricing layout.
 *
 * Mirrors mortgage-layout-full but hits the HELOC-specific endpoint.
 * UWM returns a different product/field schema for HELOCs (line amounts,
 * draw schedules, variable-rate tiers) so Apex must parse accordingly.
 */
async function handleHelocLayout(
  secret,
  accessToken,
  correlationId
) {
  const helocUrl = secret.pricing_heloc_layout_url;
  if (!helocUrl) {
    throw new Error(
      'Secret missing pricing_heloc_layout_url. Add the URL to uwm/<env>/public-apis.'
    );
  }

  // HELOC layout (V6 IPQ): UWM's heloclayout endpoint expects a `request`
  // wrapper around PreScenarioId + ObfuscatedScenarioId — different from the
  // mortgage layout endpoints which accept the params at the top level.
  // Evidence: 2026-04-30T20:15 CloudWatch failure showed UWM 400 with
  //   { "request": ["The request field is required."],
  //     "$.ObfuscatedScenarioId": ["The JSON value could not be converted..."] }
  // The `$.ObfuscatedScenarioId` JSONPath being at root + the explicit
  // "request field is required" error indicate the body itself must be
  // wrapped under a `request` key. PreScenarioId/ObfuscatedScenarioId stay
  // null per V6 spec (the outer body's null was the problem, not the inner).
  const payload = {
    request: {
      PreScenarioId: null,
      ObfuscatedScenarioId: null
    }
  };

  const raw = CONFIG.useMock
    ? buildMockResponse('heloc-layout', payload)
    : await uwmPost(
        helocUrl,
        accessToken,
        payload,
        correlationId
      );

  // UWM returns the layout as a JSON-encoded string (same double-encode
  // behavior as mortgage endpoints). Unwrap one level.
  let unwrapped = raw;
  if (typeof unwrapped === 'string') {
    try { unwrapped = JSON.parse(unwrapped); } catch (e) { /* keep as string */ }
  }

  const normalized = normalizeLayout(unwrapped, 'heloc');

  log('info', correlationId, 'HELOC layout succeeded', {
    itemCount: Array.isArray(unwrapped) ? unwrapped.length : 0
  });

  return success(200, {
    correlationId,
    action: 'heloc-layout',
    ...normalized
  });
}

/**
 * Handle HELOC price quote.
 *
 * Same flow as mortgage pricequote but uses heloc_create_quote_url.
 * HELOC-specific: UWM returns 500 when "initial draw amounts
 * mathematically violate the total approved line amount" — we catch
 * that and translate to a user-readable 422.
 */
async function handleHelocPriceQuote(secret, accessToken, body, correlationId) {
  const quoteUrl = secret.heloc_create_quote_url;
  if (!quoteUrl) {
    throw new Error(
      'Secret missing heloc_create_quote_url. Add the URL to uwm/<env>/public-apis.'
    );
  }

  const scenario = body && typeof body.scenario === 'object' ? body.scenario : null;
  if (!scenario || Array.isArray(scenario)) {
    throw new Error("Request body must include a 'scenario' object.");
  }

  log('info', correlationId, 'HELOC pricequote: submitting scenario', {
    loanAmount: scenario.loanAmount,
    initialDrawAmount: scenario.initialDrawAmount
  });

  let raw;
  try {
    raw = CONFIG.useMock
      ? buildMockResponse('heloc-pricequote', scenario)
      : await uwmPost(quoteUrl, accessToken, scenario, correlationId);
  } catch (err) {
    // UWM returns HTTP 500 for HELOC draw-amount math violations.
    // Translate to 422 so Apex can surface a clean user message.
    if (
      err?.message?.includes('500') &&
      (scenario.initialDrawAmount != null || scenario.lineAmount != null)
    ) {
      log('warn', correlationId, 'HELOC pricequote 500 — likely draw-amount violation', {
        initialDrawAmount: scenario.initialDrawAmount,
        lineAmount: scenario.lineAmount,
        error: err.message
      });
      return failure(422, {
        correlationId,
        action: 'heloc-pricequote',
        error: 'HELOC pricing failed — verify initial draw amount does not exceed the total approved line amount.',
        code: 'HELOC_DRAW_AMOUNT_VIOLATION',
        upstreamError: err.message
      });
    }
    throw err;
  }

  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch (e) { /* keep as string */ }
  }

  const errors = Array.isArray(raw?.errorMessages) ? raw.errorMessages : [];
  const scenarioId = raw?.obfuscatedScenarioId ?? raw?.ObfuscatedScenarioId ?? null;

  log('info', correlationId, 'HELOC pricequote succeeded', {
    obfuscatedScenarioId: scenarioId,
    validQuoteItemsCount: Array.isArray(raw?.validQuoteItems)
      ? raw.validQuoteItems.length
      : 0,
    errorMessages: errors.length
  });

  return success(200, {
    correlationId,
    action: 'heloc-pricequote',
    obfuscatedScenarioId: scenarioId,
    commitmentPeriod: raw?.commitmentPeriod ?? null,
    loanAmount: raw?.loanAmount ?? null,
    borrowerName: raw?.borrowerName ?? null,
    legalDisclaimer: raw?.legalDisclaimer ?? null,
    errorMessages: errors,
    validQuoteItems: Array.isArray(raw?.validQuoteItems) ? raw.validQuoteItems : [],
    invalidQuoteItemsCount: Array.isArray(raw?.invalidQuoteItems)
      ? raw.invalidQuoteItems.length
      : 0
  });
}


/**
 * Handle create-pricing-quote (Instant Price Quote API).
 *
 * Apex POSTs `{ action: 'pricequote', scenario: { ...UWM body... } }`. We
 * forward `scenario` to UWM's `pricing_create_quote_url` and return the raw
 * UWM response (which already contains `validQuoteItems[]` etc. that the Apex
 * `PricingWorkspaceController.requestQuote` parser is built for).
 */
async function handlePriceQuote(secret, accessToken, body, correlationId) {
  // V8 upgrade: prefer pricing_create_quote_url_v8 (new endpoint) with
  // fallback to pricing_create_quote_url (existing V6 endpoint). This lets
  // ops add the V8 URL to the secret without redeploying the Lambda.
  const quoteUrl = secret.pricing_create_quote_url_v8 || secret.pricing_create_quote_url;
  if (!quoteUrl) {
    throw new Error(
      'Secret missing pricing_create_quote_url / pricing_create_quote_url_v8. Add the URL to uwm/<env>/public-api.'
    );
  }

  const scenario = body && typeof body.scenario === 'object' ? body.scenario : null;
  if (!scenario || Array.isArray(scenario)) {
    throw new Error("Request body must include a 'scenario' object.");
  }

  log('info', correlationId, 'Using price quote URL', {
    url: quoteUrl,
    isV8: !!secret.pricing_create_quote_url_v8
  });

  let raw = CONFIG.useMock
    ? buildMockResponse('pricequote', scenario)
    : await uwmPost(
        quoteUrl,
        accessToken,
        scenario,
        correlationId
      );

  // UWM's pricequote endpoint returns the body as a JSON-encoded JSON string
  // (Content-Type is application/json but the payload is wrapped in extra
  // quotes/escapes). parseResponseBody() unwraps the outer layer; we need to
  // parse one more time to land on the actual object. Defensive against the
  // case where the inner is also a string somehow.
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch (e) {
      log('warn', correlationId, 'Pricequote raw is non-JSON string', {
        preview: raw.substring(0, 200)
      });
    }
  }

  log('info', correlationId, 'Pricequote succeeded', {
    rawType: typeof raw,
    validQuoteItemsCount: Array.isArray(raw?.validQuoteItems)
      ? raw.validQuoteItems.length
      : 0,
    invalidQuoteItemsCount: Array.isArray(raw?.invalidQuoteItems)
      ? raw.invalidQuoteItems.length
      : 0,
    obfuscatedScenarioId:
      raw?.obfuscatedScenarioId ?? raw?.ObfuscatedScenarioId ?? null
  });

  // CRITICAL: UWM's raw response can be 6+ MB (full pricing layout for every
  // product, including all rate/point combinations). API Gateway's response
  // payload limit is 6 MB, so returning the raw body crashes Lambda with
  // RequestEntityTooLarge. We trim down to only the fields the Apex parser
  // actually reads (PricingWorkspaceController.requestQuote): loanAmount,
  // borrowerName, legalDisclaimer, commitmentPeriod, obfuscatedScenarioId,
  // errorMessages, plus a slim validQuoteItems[] keeping only the per-product
  // fields the parser reads.
  //
  // For each product we keep up to MAX_PRICE_POINTS_PER_PRODUCT quotePricePoints
  // so the LO sees multiple rate/point combos per program (not just the first
  // one). 20 is generous — each price point slims down to ~100 bytes so 20 pts
  // across 30 products is still well under the 6 MB ceiling.
  const MAX_PRICE_POINTS_PER_PRODUCT = 20;
  const slimValidItems = (Array.isArray(raw?.validQuoteItems) ? raw.validQuoteItems : [])
    .map((item) => {
      const allPricePoints = Array.isArray(item?.quotePricePoints)
        ? item.quotePricePoints
        : [];
      const slimPricePoints = allPricePoints
        .slice(0, MAX_PRICE_POINTS_PER_PRODUCT)
        .map((pp) => ({
          // Rate candidates — Apex tries in this order:
          annualPercentageRate: pp?.annualPercentageRate ?? null,
          rate: pp?.rate ?? null,
          targetRate: pp?.targetRate ?? null,
          apr: pp?.apr ?? null,
          // Primary points source (V6 spec): finalPrice.percent
          finalPrice: pp?.finalPrice ? { percent: pp.finalPrice.percent ?? null } : null,
          // Fallback points candidates (legacy response shapes):
          discountPoints: pp?.discountPoints ?? null,
          points: pp?.points ?? null,
          pricingAdjustmentAmount: pp?.pricingAdjustmentAmount ?? null,
          monthlyPayment: pp?.monthlyPayment
            ? { value: pp.monthlyPayment.value ?? null }
            : null,
          originationFee: pp?.originationFee
            ? { percent: pp.originationFee.percent ?? null }
            : null,
          // UWM's own best-price-point flag — Apex prefers this over
          // the lowest-monthly-payment heuristic when present.
          isBestQuotePricePoint: pp?.isBestQuotePricePoint ?? null,
          // Phase 8: LLPA adjustment breakdown. Filter to display:true only
          // so internal rows don't reach the LWC. Each item: {label, percent, amount}.
          adjustments: Array.isArray(pp?.adjustments)
            ? pp.adjustments
                .filter((a) => a?.display !== false)
                .map((a) => ({
                  label: a?.label ?? '',
                  percent: a?.percent ?? null,
                  amount: a?.amount ?? null
                }))
            : []
        }));
      return {
        mortgageProductName: item?.mortgageProductName ?? null,
        targetRate: item?.targetRate ?? null,
        // Phase 6: product-level badges (e.g. "Virtual Close Eligible").
        // Lives on the item, not on individual price points.
        productHighlights: Array.isArray(item?.productHighlights)
          ? item.productHighlights
          : [],
        quotePricePoints: slimPricePoints
      };
    });

  return success(200, {
    loanAmount: raw?.loanAmount ?? null,
    borrowerName: raw?.borrowerName ?? null,
    legalDisclaimer: raw?.legalDisclaimer ?? null,
    commitmentPeriod: raw?.commitmentPeriod ?? null,
    obfuscatedScenarioId: raw?.obfuscatedScenarioId ?? null,
    errorMessages: Array.isArray(raw?.errorMessages) ? raw.errorMessages : [],
    invalidQuoteItemsCount: Array.isArray(raw?.invalidQuoteItems)
      ? raw.invalidQuoteItems.length
      : 0,
    validQuoteItems: slimValidItems
  });
}

/**
 * Shared core: call UWM pricequote and return raw (parsed) response.
 * Used by handleFloat and handleLock to avoid duplicating HTTP logic.
 */
async function callUwmPriceQuote(secret, accessToken, scenario, correlationId) {
  // V8 upgrade: prefer pricing_create_quote_url_v8 with fallback to V6 URL.
  const quoteUrl = secret.pricing_create_quote_url_v8 || secret.pricing_create_quote_url;
  if (!quoteUrl) {
    throw new Error(
      'Secret missing pricing_create_quote_url / pricing_create_quote_url_v8.'
    );
  }
  let raw = CONFIG.useMock
    ? { obfuscatedScenarioId: 'mock-scenario-id', commitmentPeriod: 'Mock', validQuoteItems: [], errorMessages: [] }
    : await uwmPost(quoteUrl, accessToken, scenario, correlationId);

  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch (e) { /* keep as string */ }
  }
  return raw;
}

/**
 * Handle float action.
 *
 * Float = register the LO's selected rate scenario with UWM without
 * committing to a lock period. The returned obfuscatedScenarioId is the
 * UWM reference token for this floated scenario. Apex stores it on
 * Pricing_Run__c so it can be retrieved later for a lock submission.
 *
 * The scenario body is passed through as-is but with any existing
 * commitmentPeriodId stripped so UWM prices without a lock period.
 */
async function handleFloat(secret, accessToken, body, correlationId) {
  const scenario = body && typeof body.scenario === 'object' ? body.scenario : null;
  if (!scenario || Array.isArray(scenario)) {
    throw new Error("Request body must include a 'scenario' object.");
  }

  const floatScenario = Object.assign({}, scenario);
  delete floatScenario.commitmentPeriodId; // ensure no accidental lock

  log('info', correlationId, 'Float: submitting scenario to UWM', {
    loanAmount: floatScenario.loanAmount
  });

  const raw = await callUwmPriceQuote(secret, accessToken, floatScenario, correlationId);

  const errors = Array.isArray(raw?.errorMessages) ? raw.errorMessages : [];
  const scenarioId = raw?.obfuscatedScenarioId ?? raw?.ObfuscatedScenarioId ?? null;

  log('info', correlationId, 'Float succeeded', { obfuscatedScenarioId: scenarioId });

  return success(200, {
    correlationId,
    action: 'float',
    obfuscatedScenarioId: scenarioId,
    commitmentPeriod: raw?.commitmentPeriod ?? null,
    errorMessages: errors,
    floated: errors.length === 0 && scenarioId != null
  });
}

/**
 * Handle lock action.
 *
 * Lock = re-submit the scenario to UWM WITH a specific commitmentPeriodId
 * (lock period). UWM prices the rate for that lock window.
 *
 * Lock period IDs (from V6 spec):
 *   21=8-day  20=11-day  12=15-day  19=22-day  13=30-day (default)
 *   14=45-day  15=60-day  16=90-day  17=120-day  22=150-day  18=180-day
 *
 * Required body fields: scenario (object), lockPeriodId (number).
 */
async function handleLock(secret, accessToken, body, correlationId) {
  const scenario = body && typeof body.scenario === 'object' ? body.scenario : null;
  if (!scenario || Array.isArray(scenario)) {
    throw new Error("Request body must include a 'scenario' object.");
  }

  const lockPeriodId = body.lockPeriodId != null ? Number(body.lockPeriodId) : null;
  if (!lockPeriodId || !Number.isFinite(lockPeriodId)) {
    throw new Error("Request body must include a valid numeric 'lockPeriodId'.");
  }

  const lockScenario = Object.assign({}, scenario, {
    commitmentPeriodId: lockPeriodId
  });

  log('info', correlationId, 'Lock: submitting scenario to UWM', {
    loanAmount: lockScenario.loanAmount,
    lockPeriodId
  });

  const raw = await callUwmPriceQuote(secret, accessToken, lockScenario, correlationId);

  const errors = Array.isArray(raw?.errorMessages) ? raw.errorMessages : [];
  const scenarioId = raw?.obfuscatedScenarioId ?? raw?.ObfuscatedScenarioId ?? null;

  log('info', correlationId, 'Lock succeeded', {
    obfuscatedScenarioId: scenarioId,
    commitmentPeriod: raw?.commitmentPeriod ?? null
  });

  return success(200, {
    correlationId,
    action: 'lock',
    obfuscatedScenarioId: scenarioId,
    commitmentPeriod: raw?.commitmentPeriod ?? null,
    lockPeriodId,
    errorMessages: errors,
    locked: errors.length === 0 && scenarioId != null
  });
}

/**
 * Handle scenario-info lookup.
 */
async function handleScenarioInfo(
  secret,
  accessToken,
  body,
  correlationId
) {
  validateScenarioInfoInput(body);

  const useFullLayout = body.layoutVersion === 'v2';

  const url = useFullLayout
    ? secret.pricing_mortgage_layout_url_v2
    : secret.pricing_mortgage_layout_url_v1;

  const payload = {
    PreScenarioId: null,
    ObfuscatedScenarioId: body.obfuscatedScenarioId
  };

  const raw = CONFIG.useMock
    ? buildMockResponse('scenario-info', body)
    : await uwmPost(url, accessToken, payload, correlationId);

  const normalized = normalizeScenarioInfo(raw);

  log('info', correlationId, 'Scenario info lookup succeeded', {
    obfuscatedScenarioId: body.obfuscatedScenarioId,
    validQuoteItemsCount: normalized.validQuoteItemsCount,
    invalidQuoteItemsCount: normalized.invalidQuoteItemsCount
  });

  return success(200, {
    correlationId,
    action: 'scenario-info',
    layoutVersion: useFullLayout ? 'v2' : 'v1',
    ...normalized
  });
}

/* -------------------------------------------------------------------------- */
/* Main handler                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Lambda entry point.
 */
exports.handler = async (event) => {
  const correlationId = getCorrelationId(event);

  try {
    const method = (
      event?.requestContext?.http?.method ||
      event?.httpMethod ||
      ''
    ).toUpperCase();

    if (method === 'OPTIONS') {
      return jsonResponse(200, { ok: true });
    }

    const body = parseEvent(event);
    const action = body.action || 'selftest';

    log('info', correlationId, 'pricing-orchestrator request received', {
      action,
      method: method || 'DIRECT',
      path: event?.path || event?.requestContext?.http?.path || null,
      useMock: CONFIG.useMock
    });

    requireAction(action);

    if (action === 'selftest') {
      return await handleSelfTest(correlationId);
    }

    const secret = await getSecret(CONFIG.secretName, correlationId);
    validateSecret(secret);

    const accessToken = CONFIG.useMock
      ? 'mock-token'
      : await getAccessToken(secret, correlationId);

    switch (action) {
      case 'disclaimers':
        return await handleDisclaimers(secret, accessToken, correlationId);

      case 'mortgage-layout-light':
        return await handleMortgageLayoutLight(
          secret,
          accessToken,
          correlationId
        );

      case 'mortgage-layout-full':
        return await handleMortgageLayoutFull(
          secret,
          accessToken,
          correlationId
        );

      case 'scenario-info':
        return await handleScenarioInfo(
          secret,
          accessToken,
          body,
          correlationId
        );

      case 'pricequote':
        return await handlePriceQuote(
          secret,
          accessToken,
          body,
          correlationId
        );

      case 'float':
        return await handleFloat(
          secret,
          accessToken,
          body,
          correlationId
        );

      case 'lock':
        return await handleLock(
          secret,
          accessToken,
          body,
          correlationId
        );

      case 'heloc-layout':
        return await handleHelocLayout(
          secret,
          accessToken,
          correlationId
        );

      case 'heloc-pricequote':
        return await handleHelocPriceQuote(
          secret,
          accessToken,
          body,
          correlationId
        );

      default:
        return failure(400, {
          correlationId,
          error: `Unsupported action: ${action}`
        });
    }
  } catch (error) {
    log('error', correlationId, 'pricing-orchestrator failed', {
      message: error?.message,
      stack: error?.stack
    });

    return failure(500, {
      correlationId,
      error: error?.message || 'Unknown error'
    });
  }
};