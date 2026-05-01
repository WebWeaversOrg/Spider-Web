'use strict';

const https = require('https');
const crypto = require('crypto');
const {
  SecretsManagerClient,
  GetSecretValueCommand
} = require('@aws-sdk/client-secrets-manager');

/**
 * ============================================================
 * Shared AWS + HTTP clients
 * ============================================================
 */

// Reuse one Secrets Manager client across invocations.
// IMPORTANT:
// - If the Lambda runs in us-east-1 but the secret lives in us-east-2,
//   set SECRET_REGION=us-east-2 in the Lambda environment variables.
// - If SECRET_REGION is not set, fall back to the Lambda runtime region.
const secretsClient = new SecretsManagerClient({
  region: process.env.SECRET_REGION || process.env.AWS_REGION
});

// Reuse one HTTPS agent across invocations for keep-alive.
const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 50,
  rejectUnauthorized: true
});

/**
 * ============================================================
 * Constants
 * ============================================================
 */

const DEFAULT_ALLOWED_ORIGIN = '*';
const DEFAULT_ALLOWED_HEADERS =
  'Content-Type,Authorization,correlationid,correlation-id';
const DEFAULT_ALLOWED_METHODS = 'POST,OPTIONS';

const BODY_MODE_RAW_GRAPHQL = 'RAW_GRAPHQL';
const BODY_MODE_JSON_QUERY = 'JSON_QUERY';

// In-memory secret cache to reduce Secrets Manager calls.
let cachedSecret = null;
let cachedSecretExpiresAt = 0;

/**
 * ============================================================
 * Generic helpers
 * ============================================================
 */

/**
 * Build security-focused response headers.
 */
function buildResponseHeaders() {
  return {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin':
      process.env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN,
    'Access-Control-Allow-Headers':
      process.env.ALLOWED_HEADERS || DEFAULT_ALLOWED_HEADERS,
    'Access-Control-Allow-Methods':
      process.env.ALLOWED_METHODS || DEFAULT_ALLOWED_METHODS,
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    Expires: '0',
    'X-Content-Type-Options': 'nosniff'
  };
}

/**
 * Build a standard JSON response.
 */
function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: buildResponseHeaders(),
    body: JSON.stringify(payload)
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
 * Convert input to boolean with a default.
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
 * Convert to integer with a default.
 */
function toInteger(value, defaultValue) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

/**
 * Sleep helper used for rate-limit retry.
 */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
 * Parse direct Lambda events and API Gateway bodies.
 *
 * Supports:
 * - direct Lambda invoke objects
 * - API Gateway string body
 * - API Gateway object body
 */
function parseEvent(event) {
  if (!event) {
    return {};
  }

  if (typeof event.body === 'string' && event.body.trim()) {
    const raw = event.body.trim();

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
 * Best-effort JSON parse.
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
function requireNonEmptyString(value, fieldName, statusCode = 400) {
  const trimmed = safeTrim(value);

  if (!trimmed || typeof trimmed !== 'string') {
    throw createError(
      statusCode,
      `${fieldName} is required.`,
      'MISSING_REQUIRED_FIELD'
    );
  }

  return trimmed;
}

/**
 * Mask secrets in logs.
 */
function maskValue(value, visibleStart = 3, visibleEnd = 2) {
  if (!value || typeof value !== 'string') return null;

  if (value.length <= visibleStart + visibleEnd) {
    return '*'.repeat(value.length);
  }

  return (
    value.slice(0, visibleStart) +
    '*'.repeat(value.length - visibleStart - visibleEnd) +
    value.slice(-visibleEnd)
  );
}

/**
 * Hash a value for safe logging/debugging.
 */
function sha256(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

/**
 * Safely preview long strings.
 */
function previewString(value, maxChars) {
  const text = String(value || '');
  return text.length > maxChars ? `${text.slice(0, maxChars)}...[truncated]` : text;
}

/**
 * Detect HTML-ish upstream payloads.
 */
function looksLikeHtml(value) {
  return typeof value === 'string' && /<html|<!doctype html/i.test(value);
}

/**
 * Convert a base64url JWT segment into text.
 */
function decodeBase64Url(segment) {
  const padded = String(segment)
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(String(segment).length / 4) * 4, '=');

  return Buffer.from(padded, 'base64').toString('utf8');
}

/**
 * Decode JWT claims without verifying the signature.
 *
 * This is for diagnostics only.
 */
function decodeJwtPayloadUnverified(token) {
  if (!token || typeof token !== 'string') {
    return null;
  }

  const parts = token.split('.');
  if (parts.length < 2) {
    return null;
  }

  try {
    const payload = JSON.parse(decodeBase64Url(parts[1]));

    return {
      aud: payload.aud || null,
      iss: payload.iss || null,
      appid: payload.appid || payload.azp || null,
      tid: payload.tid || null,
      roles: payload.roles || null,
      scp: payload.scp || null,
      nbf: payload.nbf || null,
      exp: payload.exp || null
    };
  } catch {
    return null;
  }
}

/**
 * Extract a WWW-Authenticate header if present.
 */
function getWwwAuthenticateHeader(headers) {
  if (!headers || typeof headers !== 'object') {
    return null;
  }

  return (
    headers['www-authenticate'] ||
    headers['WWW-Authenticate'] ||
    null
  );
}

/**
 * Normalize supported body modes.
 *
 * IMPORTANT:
 * The Insights guide says requests/responses are in JSON format,
 * so default to JSON_QUERY instead of RAW_GRAPHQL.
 */
function normalizeBodyMode(value) {
  const normalized = String(value || '').trim().toUpperCase();

  if (normalized === BODY_MODE_RAW_GRAPHQL) {
    return BODY_MODE_RAW_GRAPHQL;
  }

  return BODY_MODE_JSON_QUERY;
}

/**
 * Normalize supported actions.
 */
function normalizeAction(value) {
  const raw = String(value || '').trim().toLowerCase();

  const map = {
    selftest: 'selftest',
    validate: 'validate',
    query: 'query',
    insights: 'query',
    'insights-query': 'query',
    querybyloanid: 'queryByLoanId',
    querymodifiedsince: 'queryModifiedSince',
    queryloanofficerpipeline: 'queryLoanOfficerPipeline',
    queryloanswithconditions: 'queryLoansWithConditions'
  };

  return map[raw] || raw;
}

/**
 * ============================================================
 * Configuration + URL allowlisting
 * ============================================================
 */

/**
 * Build Lambda config from environment.
 *
 * Credentials come from Secrets Manager.
 * Endpoints and scopes stay in env so the secret cannot redirect traffic.
 */
function getConfig() {
  return {
    insightsUrl:
      safeTrim(process.env.UWM_INSIGHTS_URL) ||
      'https://api.uwm.com/brokers/insights/',

    tokenUrl:
      safeTrim(process.env.UWM_INSIGHTS_TOKEN_URL) ||
      'https://login.microsoftonline.com/13d3189d-22a4-4f96-bbc9-2af46c222581/oauth2/v2.0/token',

    scope:
      safeTrim(process.env.UWM_INSIGHTS_SCOPE) ||
      'api://5260c3e4-e629-4b1c-b26d-3bb08407fc75/.default',

    secretName: safeTrim(process.env.SECRET_NAME) || '',
    secretRegion:
      safeTrim(process.env.SECRET_REGION) ||
      safeTrim(process.env.AWS_REGION) ||
      '',

    enableTokenFlow: coerceBoolean(process.env.ENABLE_INSIGHTS_TOKEN_FLOW, true),
    allowProvidedAccessToken: coerceBoolean(
      process.env.ALLOW_PROVIDED_ACCESS_TOKEN,
      false
    ),

    // Default is JSON because the guide says requests are JSON.
    bodyMode: normalizeBodyMode(
      process.env.INSIGHTS_BODY_MODE || BODY_MODE_JSON_QUERY
    ),

    timeoutMs: toInteger(process.env.HTTP_TIMEOUT_MS, 15000),
    retry429Once: coerceBoolean(process.env.RETRY_429_ONCE, true),
    retry429DelayMs: toInteger(process.env.RETRY_429_DELAY_MS, 30000),

    useMock: coerceBoolean(process.env.USE_MOCK_INSIGHTS, false),

    logRequestBody: coerceBoolean(process.env.LOG_REQUEST_BODY, false),
    logResponseBody: coerceBoolean(process.env.LOG_RESPONSE_BODY, false),
    includeDebugDetails: coerceBoolean(process.env.INCLUDE_DEBUG_DETAILS, false),
    includeUpstreamErrorDetails: coerceBoolean(
      process.env.INCLUDE_UPSTREAM_ERROR_DETAILS,
      false
    ),
    returnRawResponse: coerceBoolean(process.env.RETURN_RAW_RESPONSE, false),

    maxPreviewChars: toInteger(process.env.MAX_PREVIEW_CHARS, 1000),
    maxQueryLength: toInteger(process.env.MAX_QUERY_LENGTH, 10000),
    secretCacheTtlMs: toInteger(process.env.SECRET_CACHE_TTL_MS, 300000),

    blockIntrospection: coerceBoolean(process.env.BLOCK_INTROSPECTION, true),
    allowMutations: coerceBoolean(process.env.ALLOW_GRAPHQL_MUTATIONS, false),

    uwmEnv: safeTrim(process.env.UWM_ENV) || 'stage',

    // Send both bearer header variants if desired.
    sendLegacyAuthHeader: coerceBoolean(
      process.env.SEND_LEGACY_AUTH_HEADER,
      true
    ),

    allowedInsightsHosts: String(
      process.env.UWM_INSIGHTS_ALLOWED_HOSTS || 'api.uwm.com'
    )
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),

    allowedTokenHosts: String(
      process.env.UWM_INSIGHTS_TOKEN_ALLOWED_HOSTS || 'login.microsoftonline.com'
    )
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
  };
}

/**
 * Validate an outbound URL against an allowed host list.
 */
function validateAllowedUrl(url, allowedHosts, label) {
  const cleanUrl = requireNonEmptyString(url, label, 500);

  let parsed;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    throw createError(500, `${label} must be a valid URL.`, 'INVALID_URL');
  }

  if (parsed.protocol !== 'https:') {
    throw createError(
      500,
      `${label} must use HTTPS.`,
      'INVALID_URL_PROTOCOL'
    );
  }

  if (!allowedHosts.includes(parsed.hostname)) {
    throw createError(
      500,
      `${label} host '${parsed.hostname}' is not allowed.`,
      'URL_HOST_NOT_ALLOWED'
    );
  }

  return parsed.toString();
}

/**
 * ============================================================
 * Secrets Manager
 * ============================================================
 */

/**
 * Read and validate the Insights OAuth secret from AWS Secrets Manager.
 *
 * Expected secret JSON:
 * {
 *   "client_id": "...",
 *   "client_secret": "..."
 * }
 */
async function getInsightsSecret(config, correlationId) {
  const now = Date.now();

  if (cachedSecret && now < cachedSecretExpiresAt) {
    return cachedSecret;
  }

  const secretName = requireNonEmptyString(config.secretName, 'SECRET_NAME', 500);

  console.log(`[${correlationId}] Reading Insights secret metadata`, {
    secretName,
    secretRegion: config.secretRegion || null
  });

  const result = await secretsClient.send(
    new GetSecretValueCommand({
      SecretId: secretName
    })
  );

  if (!result.SecretString) {
    throw createError(
      500,
      'SecretString not found in Secrets Manager response.',
      'SECRET_NOT_FOUND'
    );
  }

  let parsedSecret;
  try {
    parsedSecret = JSON.parse(result.SecretString);
  } catch {
    throw createError(
      500,
      'SecretString is not valid JSON.',
      'INVALID_SECRET_JSON'
    );
  }

  const secret = {
    clientId: requireNonEmptyString(parsedSecret.client_id, 'client_id', 500),
    clientSecret: requireNonEmptyString(
      parsedSecret.client_secret,
      'client_secret',
      500
    )
  };

  cachedSecret = secret;
  cachedSecretExpiresAt = now + config.secretCacheTtlMs;

  console.log(`[${correlationId}] Insights secret loaded`, {
    clientId: maskValue(secret.clientId)
  });

  return secret;
}

/**
 * ============================================================
 * GraphQL query helpers
 * ============================================================
 */

/**
 * Ensure a field name looks safe enough to include in a GraphQL query.
 */
function isSafeGraphQlName(value) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(value || ''));
}

/**
 * Escape a GraphQL string literal.
 */
function escapeGraphQlString(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

/**
 * Build a field selection block from a list.
 */
function buildFieldBlock(fields, fallbackFields) {
  const selected =
    Array.isArray(fields) && fields.length > 0 ? fields : fallbackFields;

  const cleaned = selected
    .map((field) => String(field || '').trim())
    .filter(Boolean)
    .filter(isSafeGraphQlName);

  if (cleaned.length === 0) {
    throw createError(
      422,
      'fields must contain at least one valid GraphQL field name.',
      'INVALID_FIELDS'
    );
  }

  return cleaned.join('\n ');
}

/**
 * Build a canned query for a single loan.
 */
function buildLoanByIdQuery(request) {
  const loanId =
    safeTrim(request?.loanId) ||
    safeTrim(request?.loanNumber) ||
    safeTrim(request?.payload?.loanId) ||
    safeTrim(request?.payload?.loanNumber);

  if (!loanId) {
    throw createError(422, 'loanId is required.', 'MISSING_LOAN_ID');
  }

  const fieldBlock = buildFieldBlock(request?.fields, [
    'LoanId',
    'PrimaryBorrowerFirstName',
    'PrimaryBorrowerLastName',
    'LoanStatusDescription',
    'BaseLoanAmount',
    'EaseUrl'
  ]);

  return `{
 Loans (where : { LoanId: {eq: "${escapeGraphQlString(loanId)}"}}){
 ${fieldBlock}
 }
}`;
}

/**
 * Build a canned query for modified loans.
 */
function buildModifiedSinceQuery(request) {
  const since =
    safeTrim(request?.since) ||
    safeTrim(request?.modifiedSince) ||
    safeTrim(request?.payload?.since) ||
    safeTrim(request?.payload?.modifiedSince);

  if (!since) {
    throw createError(422, 'since is required.', 'MISSING_SINCE');
  }

  return `{
 Loans (where : { RecordModifiedDateTime: {gt: "${escapeGraphQlString(since)}"}}){
 LoanId
 PrimaryBorrowerFirstName
 PrimaryBorrowerLastName
 }
}`;
}

/**
 * Build a canned query for pipeline by loan officer.
 */
function buildLoanOfficerPipelineQuery() {
  return `{
 LoanOfficers{
 FirstName
 LastName
 LoansInPipeline
 LoansInClosing
 PipelineVolume
 ClosingVolume
 }
}`;
}

/**
 * Build a canned query for loans with conditions.
 */
function buildLoansWithConditionsQuery() {
  return `{
 Loans (where :{ and :[
 { OutstandingCondition: {neq: null }},
 { LoanStatus: {StatusOrder: {gte: 55}}},
 { LoanStatus: {StatusOrder: {lte: 110}}}
 ]}){
 LoanId
 OutstandingCondition
 LoanStatus{
 Description
 }
 }
}`;
}

/**
 * Resolve the final GraphQL query from the request.
 */
function resolveQuery(action, request) {
  const rawQuery =
    safeTrim(request?.query) ||
    safeTrim(request?.graphQl) ||
    safeTrim(request?.graphql) ||
    safeTrim(request?.payload?.query) ||
    safeTrim(request?.payload?.graphQl) ||
    safeTrim(request?.payload?.graphql);

  switch (action) {
    case 'query':
    case 'validate':
      return rawQuery || null;

    case 'queryByLoanId':
      return buildLoanByIdQuery(request);

    case 'queryModifiedSince':
      return buildModifiedSinceQuery(request);

    case 'queryLoanOfficerPipeline':
      return buildLoanOfficerPipelineQuery();

    case 'queryLoansWithConditions':
      return buildLoansWithConditionsQuery();

    default:
      throw createError(
        400,
        `Unsupported action '${action}'.`,
        'UNSUPPORTED_ACTION'
      );
  }
}

/**
 * Lightweight GraphQL sanity checks.
 */
function validateGraphQlQuery(query, config) {
  const errors = [];
  const warnings = [];

  if (!query || typeof query !== 'string' || !query.trim()) {
    errors.push('query is required.');
    return {
      isValid: false,
      errorCount: 1,
      warningCount: 0,
      errors,
      warnings
    };
  }

  const trimmed = query.trim();

  if (trimmed.length > config.maxQueryLength) {
    errors.push(`query exceeds MAX_QUERY_LENGTH of ${config.maxQueryLength}.`);
  }

  if (config.blockIntrospection && /__schema|__type/.test(trimmed)) {
    errors.push('GraphQL introspection is not allowed.');
  }

  if (!config.allowMutations && /\bmutation\b|\bsubscription\b/i.test(trimmed)) {
    errors.push('Only GraphQL query operations are allowed.');
  }

  if (!trimmed.startsWith('{')) {
    warnings.push('GraphQL query does not start with "{".');
  }

  const openBraces = (trimmed.match(/{/g) || []).length;
  const closeBraces = (trimmed.match(/}/g) || []).length;

  if (openBraces !== closeBraces) {
    errors.push('GraphQL braces are unbalanced.');
  }

  if (!/\b(Loans|LoanOfficers|SubjectProperties|LoansByStatus)\b/.test(trimmed)) {
    warnings.push(
      'Query does not contain one of the documented top-level objects: Loans, LoanOfficers, SubjectProperties, LoansByStatus.'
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
 * Validate the incoming request.
 */
function validateRequest(action, request, config, useMock) {
  const errors = [];
  const warnings = [];

  let query = null;

  try {
    query = resolveQuery(action, request);
  } catch (error) {
    errors.push(error.message);
  }

  if (!['selftest', 'validate'].includes(action) && !useMock) {
    const hasAccessToken = !!safeTrim(request?.accessToken);
    const canMintToken =
      config.enableTokenFlow &&
      !!config.secretName &&
      !!config.tokenUrl &&
      !!config.scope;

    if (!hasAccessToken && !canMintToken) {
      errors.push(
        'Provide accessToken or configure SECRET_NAME with ENABLE_INSIGHTS_TOKEN_FLOW=true.'
      );
    }

    if (hasAccessToken && !config.allowProvidedAccessToken) {
      errors.push(
        'Caller-provided accessToken is disabled. Set ALLOW_PROVIDED_ACCESS_TOKEN=true only if needed.'
      );
    }
  }

  if (!['selftest'].includes(action)) {
    const queryValidation = validateGraphQlQuery(query, config);
    errors.push(...queryValidation.errors);
    warnings.push(...queryValidation.warnings);
  }

  return {
    isValid: errors.length === 0,
    errorCount: errors.length,
    warningCount: warnings.length,
    errors,
    warnings,
    normalizedRequest: {
      action,
      query,
      querySha256: query ? sha256(query) : null,
      queryLength: query ? query.length : 0,
      bodyMode: normalizeBodyMode(request?.bodyMode || config.bodyMode)
    }
  };
}

/**
 * ============================================================
 * HTTP helpers
 * ============================================================
 */

/**
 * Low-level HTTPS request helper.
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
        agent: httpsAgent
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
 * Build a safe upstream error shape for callers.
 */
function buildSafeUpstreamError(error, config) {
  if (!config.includeUpstreamErrorDetails) {
    return null;
  }

  const upstream =
    error?.tokenResponse ||
    error?.insightsResponse ||
    error?.upstreamBody ||
    error?.message ||
    null;

  if (looksLikeHtml(upstream)) {
    return '[upstream html omitted]';
  }

  return upstream;
}

// Module-scoped Insights token cache. Survives across warm Lambda
// invocations. Cuts ~500-1500ms per invocation.
let cachedInsightsAuth = null;
let cachedInsightsAuthExpiresAt = 0;
const INSIGHTS_TOKEN_REFRESH_BUFFER_MS = 60 * 1000;

function invalidateInsightsTokenCache(reason) {
  if (cachedInsightsAuth) {
    console.warn(`[insights-query] token cache invalidated: ${reason || 'unspecified'}`);
  }
  cachedInsightsAuth = null;
  cachedInsightsAuthExpiresAt = 0;
}

/**
 * Create an Insights access token via client credentials.
 * Uses an in-memory cache that persists across warm Lambda invocations;
 * only re-fetches when expired or invalidated by an upstream 401.
 */
async function getInsightsAccessToken(config, correlationId) {
  if (!config.enableTokenFlow) {
    throw createError(
      500,
      'ENABLE_INSIGHTS_TOKEN_FLOW is false and no accessToken was provided.',
      'TOKEN_FLOW_DISABLED'
    );
  }

  const now = Date.now();
  if (cachedInsightsAuth && now < cachedInsightsAuthExpiresAt) {
    console.log(`[${correlationId}] Insights token cache hit`, {
      msUntilExpiry: cachedInsightsAuthExpiresAt - now
    });
    return cachedInsightsAuth;
  }

  const secret = await getInsightsSecret(config, correlationId);

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: secret.clientId,
    client_secret: secret.clientSecret,
    scope: requireNonEmptyString(config.scope, 'UWM_INSIGHTS_SCOPE', 500)
  }).toString();

  console.log(`[${correlationId}] Insights token request`, {
    tokenUrl: config.tokenUrl,
    clientId: maskValue(secret.clientId),
    scope: config.scope
  });

  const response = await httpRequest({
    method: 'POST',
    url: config.tokenUrl,
    timeoutMs: config.timeoutMs,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(body),
      'User-Agent':
        safeTrim(process.env.USER_AGENT) || 'uwm-insights-query-stage/1.0'
    },
    body
  });

  const parsed = tryParseJson(response.body);

  if (
    !(response.statusCode >= 200 && response.statusCode < 300) ||
    !parsed?.access_token
  ) {
    throw createError(
      502,
      'Failed to obtain Insights access token.',
      'TOKEN_REQUEST_FAILED',
      {
        tokenHttpStatus: response.statusCode,
        tokenResponse:
          parsed || previewString(response.body, config.maxPreviewChars)
      }
    );
  }

  // Cache the token. Microsoft client_credentials tokens default to 3600s.
  // Refresh 60s early to avoid expiry-during-flight races.
  const expiresInSec = Number.isFinite(parsed.expires_in) ? Number(parsed.expires_in) : 3600;
  const result = {
    accessToken: parsed.access_token,
    tokenClaims: decodeJwtPayloadUnverified(parsed.access_token)
  };
  cachedInsightsAuth = result;
  cachedInsightsAuthExpiresAt = Date.now() + Math.max(expiresInSec * 1000 - INSIGHTS_TOKEN_REFRESH_BUFFER_MS, 30 * 1000);

  console.log(`[${correlationId}] Insights token acquired and cached`, {
    expiresInSec,
    cachedUntilEpochMs: cachedInsightsAuthExpiresAt
  });

  return result;
}

/**
 * Build outbound body and content-type for Insights.
 *
 * JSON_QUERY:
 *   { "query": "{ Loans { LoanId } }" }
 *   content-type: application/json
 *
 * RAW_GRAPHQL:
 *   { Loans { LoanId } }
 *   content-type: application/graphql
 */
function buildInsightsOutboundBody(query, bodyMode) {
  if (bodyMode === BODY_MODE_RAW_GRAPHQL) {
    return {
      bodyString: query,
      contentType: 'application/graphql'
    };
  }

  return {
    bodyString: JSON.stringify({ query }),
    contentType: 'application/json; charset=utf-8'
  };
}

/**
 * Normalize a raw Insights response body for better troubleshooting.
 */
function normalizeInsightsHttpBody(body, statusCode, headers) {
  const parsed = tryParseJson(body);

  if (parsed !== null) {
    return parsed;
  }

  const authHeader = getWwwAuthenticateHeader(headers);

  if (!body || !String(body).trim()) {
    if (statusCode === 401) {
      return {
        statusCode,
        message: 'Unauthorized',
        wwwAuthenticate: authHeader,
        note: 'Insights may return an empty body for unauthorized access.'
      };
    }

    return null;
  }

  return {
    preview: previewString(body, 1000),
    wwwAuthenticate: authHeader
  };
}

/**
 * Execute the Insights query and retry once on 429.
 *
 * IMPORTANT:
 * - Send Authorization bearer header.
 * - Optionally send legacy Auth header as well.
 * - Send correlation ID header for traceability.
 */
async function executeInsightsQuery({
  query,
  accessToken,
  bodyMode,
  config,
  correlationId
}) {
  const outbound = buildInsightsOutboundBody(query, bodyMode);

  if (config.logRequestBody) {
    console.log(`[${correlationId}] Insights query request`, {
      url: config.insightsUrl,
      bodyMode,
      query
    });
  } else {
    console.log(`[${correlationId}] Insights query request`, {
      url: config.insightsUrl,
      bodyMode,
      queryLength: query.length,
      querySha256: sha256(query)
    });
  }

  const makeRequest = async () => {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': outbound.contentType,
      'Content-Length': Buffer.byteLength(outbound.bodyString),
      correlationid: correlationId,
      'User-Agent':
        safeTrim(process.env.USER_AGENT) || 'uwm-insights-query-stage/1.0'
    };

    // Some environments expect this older header format.
    if (config.sendLegacyAuthHeader) {
      headers.Auth = `BEARER ${accessToken}`;
    }

    return httpRequest({
      method: 'POST',
      url: config.insightsUrl,
      timeoutMs: config.timeoutMs,
      headers,
      body: outbound.bodyString
    });
  };

  const firstResponse = await makeRequest();

  if (
    firstResponse.statusCode === 429 &&
    config.retry429Once &&
    config.retry429DelayMs > 0
  ) {
    console.warn(`[${correlationId}] Insights received 429, retrying once`, {
      retry429DelayMs: config.retry429DelayMs
    });

    await wait(config.retry429DelayMs);
    return makeRequest();
  }

  return firstResponse;
}

/**
 * ============================================================
 * Mock mode
 * ============================================================
 */

/**
 * Deterministic mock responses to prove routing works.
 */
function buildMockInsightsResponse(action, request) {
  const mockOutcome = String(request?.mockOutcome || 'success')
    .trim()
    .toLowerCase();

  switch (mockOutcome) {
    case 'success-loanid':
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            Loans: [
              {
                LoanId: '1234567890',
                PrimaryBorrowerFirstName: 'John',
                PrimaryBorrowerLastName: 'Homeowner',
                LoanStatusDescription: 'Funded',
                BaseLoanAmount: 450000.0,
                EaseUrl:
                  'https://ease.uwm.com/Lending/Origination/Loan/1234567890/1234567890/LoanApplication'
              }
            ]
          }
        })
      };

    case 'success-modified':
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            Loans: [
              {
                LoanId: '1234567890',
                PrimaryBorrowerFirstName: 'John',
                PrimaryBorrowerLastName: 'Homeowner'
              },
              {
                LoanId: '0987654321',
                PrimaryBorrowerFirstName: 'Alice',
                PrimaryBorrowerLastName: 'Firstimer'
              }
            ]
          }
        })
      };

    case 'success-pipeline':
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            LoanOfficers: [
              {
                FirstName: 'John',
                LastName: 'Loanofficer',
                LoansInPipeline: 15,
                LoansInClosing: 5,
                PipelineVolume: 7031738.0,
                ClosingVolume: 2136612.0
              }
            ]
          }
        })
      };

    case 'success-conditions':
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          data: {
            Loans: [
              {
                LoanId: '1234567890',
                OutstandingCondition: 23,
                LoanStatus: {
                  Description: ' Wholesale - Approved With Conditions'
                }
              }
            ]
          }
        })
      };

    case 'badfield':
      return {
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          errors: [
            {
              message: 'The field `BadField` does not exist on the type `Loans`.'
            }
          ]
        })
      };

    case 'unauthorized':
      return {
        statusCode: 401,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          statusCode: 401,
          message: 'Unauthorized'
        })
      };

    case 'ratelimit':
      return {
        statusCode: 429,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify('Rate limit is exceeded')
      };

    default:
      return {
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          errors: [{ message: `Unsupported mockOutcome '${mockOutcome}'.` }]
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
 * Normalize the Insights response.
 */
function normalizeInsightsResponse({
  action,
  query,
  bodyMode,
  tokenSource,
  response,
  config,
  correlationId,
  tokenDiagnostics = null
}) {
  const parsedBody = tryParseJson(response.body);
  const data = parsedBody?.data || null;
  const gqlErrors = Array.isArray(parsedBody?.errors) ? parsedBody.errors : [];
  const dataKeys = data && typeof data === 'object' ? Object.keys(data) : [];

  let recordCount = 0;

  for (const key of dataKeys) {
    if (Array.isArray(data[key])) {
      recordCount += data[key].length;
    }
  }

  const unauthorized =
    response.statusCode === 401 && tokenSource === 'client_credentials';

  // If the upstream rejected the cached token, drop it so the next
  // invocation re-mints instead of looping with the same dead token.
  if (unauthorized) {
    invalidateInsightsTokenCache('upstream Insights query returned 401');
  }

  const payload = {
    success:
      response.statusCode >= 200 &&
      response.statusCode < 300 &&
      gqlErrors.length === 0,

    correlationId,
    action,
    request: {
      bodyMode,
      tokenSource,
      queryLength: query.length,
      querySha256: sha256(query)
    },

    normalized: {
      dataKeys,
      recordCount,
      graphQlErrorCount: gqlErrors.length,
      graphQlErrors: gqlErrors,
      preview:
        data && typeof data === 'object'
          ? data
          : normalizeInsightsHttpBody(
              response.body,
              response.statusCode,
              response.headers
            )
    },

    uwm: {
      httpStatus: response.statusCode,
      url: config.insightsUrl
    }
  };

  if (unauthorized) {
    payload.code = 'INSIGHTS_UNAUTHORIZED';
    payload.message =
      'Insights rejected the bearer token. Lambda, Secrets Manager, and Microsoft token minting are working. This usually indicates UWM-side Insights entitlement or app authorization is missing or not enabled for this client.';
  }

  if (config.returnRawResponse) {
    payload.uwm.raw =
      parsedBody !== null
        ? parsedBody
        : previewString(response.body, config.maxPreviewChars);
  }

  if (config.includeDebugDetails && tokenDiagnostics) {
    payload.debug = {
      wwwAuthenticate: getWwwAuthenticateHeader(response.headers),
      tokenClaims: tokenDiagnostics
    };
  }

  return payload;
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
    assert(normalizeAction('query') === 'query', 'query alias failed');
    assert(
      normalizeAction('queryByLoanId') === 'queryByLoanId',
      'queryByLoanId alias failed'
    );
  });

  record('single-loan query builder works', () => {
    const query = buildLoanByIdQuery({
      loanId: '1234567890',
      fields: ['LoanId', 'PrimaryBorrowerFirstName']
    });

    assert(
      query.includes('LoanId: {eq: "1234567890"}'),
      'Missing LoanId filter'
    );
    assert(
      query.includes('PrimaryBorrowerFirstName'),
      'Missing selected field'
    );
  });

  record('pipeline canned query works', () => {
    const query = buildLoanOfficerPipelineQuery();
    assert(query.includes('LoansInPipeline'), 'Missing LoansInPipeline');
    assert(query.includes('ClosingVolume'), 'Missing ClosingVolume');
  });

  record('validation rejects introspection when blocked', () => {
    const validation = validateGraphQlQuery(
      '{ __schema { types { name } } }',
      config
    );
    assert(validation.isValid === false, 'Expected introspection to be blocked');
  });

  record('json body mode is default', () => {
    assert(
      normalizeBodyMode(undefined) === BODY_MODE_JSON_QUERY,
      'Expected JSON_QUERY default'
    );
  });

  record('jwt decode helper is safe', () => {
    assert(decodeJwtPayloadUnverified('not.a.jwt') === null, 'Expected null');
  });

  return {
    passed: results.every((x) => x.passed),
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

    if (method === 'OPTIONS') {
      return jsonResponse(200, { ok: true });
    }

    if (method !== 'POST') {
      return jsonResponse(405, {
        success: false,
        correlationId,
        code: 'METHOD_NOT_ALLOWED',
        message: 'Method not allowed.'
      });
    }

    // Validate outbound targets up front.
    config.insightsUrl = validateAllowedUrl(
      config.insightsUrl,
      config.allowedInsightsHosts,
      'UWM_INSIGHTS_URL'
    );

    config.tokenUrl = validateAllowedUrl(
      config.tokenUrl,
      config.allowedTokenHosts,
      'UWM_INSIGHTS_TOKEN_URL'
    );

    const request = parseEvent(event);

    const action = normalizeAction(
      request?.action ||
        (Object.keys(request || {}).length === 0 ? 'selftest' : 'query')
    );

    console.log(`[${correlationId}] insights-query request received`, {
      action,
      uwmEnv: config.uwmEnv,
      secretRegion: config.secretRegion || null,
      useMockRequest: coerceBoolean(request?.useMock, false),
      useMockEnv: config.useMock,
      allowProvidedAccessToken: config.allowProvidedAccessToken,
      bodyMode: normalizeBodyMode(request?.bodyMode || config.bodyMode)
    });

    if (action === 'selftest') {
      const selfTest = runSelfTests(config);

      return jsonResponse(selfTest.passed ? 200 : 500, {
        success: selfTest.passed,
        correlationId,
        action,
        metadata: {
          insightsUrl: config.insightsUrl,
          tokenUrl: config.tokenUrl,
          scope: config.scope,
          bodyMode: config.bodyMode,
          retry429Once: config.retry429Once,
          retry429DelayMs: config.retry429DelayMs,
          blockIntrospection: config.blockIntrospection,
          secretRegion: config.secretRegion || null
        },
        selfTest
      });
    }

    const useMock = coerceBoolean(request?.useMock, false) || config.useMock;
    const validation = validateRequest(action, request, config, useMock);

    if (action === 'validate') {
      return jsonResponse(validation.isValid ? 200 : 422, {
        success: validation.isValid,
        correlationId,
        action,
        validation
      });
    }

    if (!validation.isValid) {
      return jsonResponse(422, {
        success: false,
        correlationId,
        action,
        code: 'VALIDATION_FAILED',
        validation
      });
    }

    const query = validation.normalizedRequest.query;
    const bodyMode = normalizeBodyMode(request?.bodyMode || config.bodyMode);

    let tokenSource = 'provided';
    let tokenDiagnostics = null;
    let response;

    if (useMock) {
      tokenSource = 'mock';
      response = buildMockInsightsResponse(action, request);
    } else {
      let accessToken = safeTrim(request?.accessToken);

      if (accessToken && !config.allowProvidedAccessToken) {
        throw createError(
          403,
          'Caller-provided accessToken is disabled.',
          'PROVIDED_TOKEN_DISABLED'
        );
      }

      if (!accessToken) {
        const minted = await getInsightsAccessToken(config, correlationId);
        accessToken = minted.accessToken;
        tokenDiagnostics = minted.tokenClaims;
        tokenSource = 'client_credentials';
      }

      response = await executeInsightsQuery({
        query,
        accessToken,
        bodyMode,
        config,
        correlationId
      });
    }

    if (config.logResponseBody) {
      console.log(`[${correlationId}] Insights raw response`, {
        statusCode: response.statusCode,
        body: response.body,
        wwwAuthenticate: getWwwAuthenticateHeader(response.headers)
      });
    } else {
      console.log(`[${correlationId}] Insights response received`, {
        statusCode: response.statusCode,
        bodyLength: String(response.body || '').length,
        wwwAuthenticate: getWwwAuthenticateHeader(response.headers)
      });
    }

    const normalized = normalizeInsightsResponse({
      action,
      query,
      bodyMode,
      tokenSource,
      response,
      config,
      correlationId,
      tokenDiagnostics
    });

    return jsonResponse(response.statusCode || 200, normalized);
  } catch (error) {
    console.error(`[${correlationId}] insights-query failure`, {
      message: error?.message,
      code: error?.code,
      statusCode: error?.statusCode
    });

    const payload = {
      success: false,
      correlationId,
      code: error?.code || 'UNHANDLED_ERROR',
      message: error?.message || 'Unhandled insights-query error.'
    };

    if (config.includeDebugDetails) {
      payload.debug = {
        statusCode: error?.statusCode || 500,
        tokenHttpStatus: error?.tokenHttpStatus || null,
        safeUpstream: buildSafeUpstreamError(error, config)
      };
    }

    return jsonResponse(error?.statusCode || 500, payload);
  }
};