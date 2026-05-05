"use strict";

const axios = require("axios");
const https = require("https");
const crypto = require("crypto");
const {
  SecretsManagerClient,
  GetSecretValueCommand
} = require("@aws-sdk/client-secrets-manager");

/**
 * ============================================================
 * Shared clients
 * ============================================================
 */

// Reuse one Secrets Manager client across warm invocations.
const secretsClient = new SecretsManagerClient({});

// Reuse one HTTPS agent across warm invocations.
const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 50,
  rejectUnauthorized: true
});

// Reusable Axios client.
// We normalize upstream responses ourselves.
const http = axios.create({
  timeout: Number(process.env.HTTP_TIMEOUT_MS || 30000),
  maxContentLength: 2 * 1024 * 1024,
  maxBodyLength: 2 * 1024 * 1024,
  httpsAgent,
  validateStatus: () => true
});

/**
 * ============================================================
 * Constants
 * ============================================================
 */

const DEFAULT_ALLOWED_ORIGIN = "*";
const DEFAULT_ALLOWED_HEADERS =
  "Content-Type,Authorization,correlationid,correlation-id";
const DEFAULT_ALLOWED_METHODS = "GET,POST,OPTIONS";

const secretCache = new Map();

/**
 * ============================================================
 * Environment helpers
 * ============================================================
 */

/**
 * Parse a boolean-like environment variable safely.
 */
function envBool(name, defaultValue = false) {
  const raw = process.env[name];

  if (raw == null || raw === "") return defaultValue;

  return ["1", "true", "yes", "y", "on"].includes(
    String(raw).trim().toLowerCase()
  );
}

/**
 * Parse an integer-like environment variable safely.
 */
function envInt(name, defaultValue) {
  const raw = process.env[name];
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

/**
 * Parse a string-like environment variable safely.
 */
function envString(name, defaultValue = "") {
  const raw = process.env[name];
  return raw == null ? defaultValue : String(raw).trim();
}

/**
 * ============================================================
 * Generic helpers
 * ============================================================
 */

/**
 * Build response headers.
 */
function buildResponseHeaders() {
  return {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin":
      process.env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN,
    "Access-Control-Allow-Headers":
      process.env.ALLOWED_HEADERS || DEFAULT_ALLOWED_HEADERS,
    "Access-Control-Allow-Methods":
      process.env.ALLOWED_METHODS || DEFAULT_ALLOWED_METHODS,
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    Expires: "0",
    "X-Content-Type-Options": "nosniff"
  };
}

/**
 * Build a standard API Gateway JSON response.
 */
function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: buildResponseHeaders(),
    body: JSON.stringify(payload)
  };
}

/**
 * Read a header case-insensitively.
 */
function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") return null;

  const target = String(name).toLowerCase();

  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === target) {
      return value;
    }
  }

  return null;
}

/**
 * Pull or generate a correlation ID.
 */
function getCorrelationId(event) {
  return (
    getHeader(event?.headers, "correlationid") ||
    getHeader(event?.headers, "correlation-id") ||
    `cid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
}

/**
 * Safely trim strings.
 */
function safeTrim(value) {
  return typeof value === "string" ? value.trim() : value;
}

/**
 * Require a non-empty string.
 */
function requireString(value, fieldName, statusCode = 500) {
  const trimmed = safeTrim(value);

  if (!trimmed || typeof trimmed !== "string") {
    throw createHttpError({
      message: `Missing required field: ${fieldName}`,
      statusCode
    });
  }

  return trimmed;
}

/**
 * Mask sensitive values for logs.
 */
function maskValue(value, visibleStart = 3, visibleEnd = 2) {
  if (!value || typeof value !== "string") return null;

  if (value.length <= visibleStart + visibleEnd) {
    return "*".repeat(value.length);
  }

  return (
    value.slice(0, visibleStart) +
    "*".repeat(Math.max(0, value.length - visibleStart - visibleEnd)) +
    value.slice(-visibleEnd)
  );
}

/**
 * Create a short fingerprint for safer debugging.
 */
function fingerprint(value) {
  if (!value || typeof value !== "string") return null;
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/**
 * Parse JSON body safely.
 */
function parseJsonBody(body) {
  if (!body) return {};
  if (typeof body === "object") return body;

  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      throw createHttpError({
        message: "Request body is not valid JSON",
        statusCode: 400,
        code: "INVALID_JSON"
      });
    }
  }

  return {};
}

/**
 * Detect HTML-like upstream payloads.
 */
function looksLikeHtml(value) {
  return typeof value === "string" && /<html|<!doctype html/i.test(value);
}

/**
 * Build a normalized internal error.
 */
function createHttpError({
  message,
  statusCode = 500,
  responseData = null,
  userMessage = null,
  code = null
}) {
  const error = new Error(message);
  error.httpStatus = statusCode;
  error.responseData = responseData;
  error.userMessage = userMessage || message;
  error.code = code || null;
  return error;
}

/**
 * Build an opsec-safer upstream error shape.
 */
function buildSafeUpstreamError(error) {
  const includeUpstream = envBool("INCLUDE_UPSTREAM_ERROR_DETAILS", false);
  const raw =
    error?.responseData ??
    error?.response?.data ??
    error?.message ??
    "Unhandled error";

  if (!includeUpstream) {
    if (typeof raw === "object" && raw !== null) {
      return {
        error: raw.error || null,
        error_description:
          raw.error_description || raw.message || null
      };
    }

    if (looksLikeHtml(raw)) {
      return null;
    }

    return typeof raw === "string" ? { message: raw } : null;
  }

  return raw;
}

/**
 * Build a normalized error response.
 */
function buildErrorResponse(error, correlationId, step, debug = {}) {
  const statusCode = error?.httpStatus || error?.response?.status || 500;

  const payload = {
    success: false,
    correlationId,
    step,
    code: error?.code || null,
    message: error?.userMessage || error?.message || "Unhandled error"
  };

  if (envBool("INCLUDE_DEBUG_DETAILS", false)) {
    payload.debug = debug;
    payload.upstream = buildSafeUpstreamError(error);
  }

  return jsonResponse(statusCode, payload);
}

/**
 * ============================================================
 * URL / config validation
 * ============================================================
 */

/**
 * Validate an HTTPS URL and enforce hostname allow-listing if provided.
 */
function validateUrl(urlValue, envName, allowedHosts = []) {
  const value = requireString(urlValue, envName);
  let parsed;

  try {
    parsed = new URL(value);
  } catch {
    throw createHttpError({
      message: `${envName} is not a valid URL`,
      statusCode: 500,
      code: "INVALID_URL"
    });
  }

  if (parsed.protocol !== "https:") {
    throw createHttpError({
      message: `${envName} must use HTTPS`,
      statusCode: 500,
      code: "INVALID_URL_PROTOCOL"
    });
  }

  if (Array.isArray(allowedHosts) && allowedHosts.length > 0) {
    if (!allowedHosts.includes(parsed.hostname)) {
      throw createHttpError({
        message: `${envName} host '${parsed.hostname}' is not allowed`,
        statusCode: 500,
        code: "INVALID_URL_HOST"
      });
    }
  }

  return parsed.toString();
}

/**
 * Resolve and validate token URL from env.
 */
function getValidatedTokenUrl() {
  const allowedHosts = envString("UWM_ALLOWED_TOKEN_HOST", "sso.uwm.com")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  return validateUrl(process.env.UWM_TOKEN_URL, "UWM_TOKEN_URL", allowedHosts);
}

/**
 * Resolve and validate loan status base URL from env.
 */
function getValidatedLoanStatusBaseUrl() {
  const allowedHosts = envString("UWM_ALLOWED_LOAN_STATUS_HOSTS", "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  return validateUrl(
    process.env.UWM_LOAN_STATUS_URL,
    "UWM_LOAN_STATUS_URL",
    allowedHosts
  );
}

/**
 * Validate the expected scope.
 */
function getValidatedScope() {
  const scope = requireString(process.env.UWM_EXPECTED_SCOPE, "UWM_EXPECTED_SCOPE");

  if (envBool("ENFORCE_STAGE_SCOPE", true)) {
    const expectedStageScope = "https://api.uwm.com/loanorigination-stg";

    if (scope !== expectedStageScope) {
      throw createHttpError({
        message: `UWM_EXPECTED_SCOPE must be '${expectedStageScope}' in staging`,
        statusCode: 500,
        code: "INVALID_STAGE_SCOPE"
      });
    }
  }

  return scope;
}

/**
 * ============================================================
 * Secrets
 * ============================================================
 */

/**
 * Read OAuth secret from Secrets Manager.
 *
 * Expected JSON:
 * {
 *   "client_id": "...",
 *   "client_secret": "...",
 *   "username": "...",
 *   "password": "..."
 * }
 */
async function getSecret(correlationId) {
  const secretName = requireString(process.env.SECRET_NAME, "SECRET_NAME");
  const ttlMs = envInt("SECRET_CACHE_TTL_MS", 300000);
  const now = Date.now();

  const cached = secretCache.get(secretName);
  if (cached && now < cached.expiresAt) {
    return cached.value;
  }

  console.log(`[${correlationId}] Reading secret metadata`, {
    secretName
  });

  const result = await secretsClient.send(
    new GetSecretValueCommand({ SecretId: secretName })
  );

  if (!result.SecretString) {
    throw createHttpError({
      message: "SecretString not found in Secrets Manager response",
      statusCode: 500,
      code: "SECRET_NOT_FOUND"
    });
  }

  let parsedSecret;
  try {
    parsedSecret = JSON.parse(result.SecretString);
  } catch {
    throw createHttpError({
      message: "SecretString is not valid JSON",
      statusCode: 500,
      code: "SECRET_INVALID_JSON"
    });
  }

  const secret = {
    client_id: requireString(parsedSecret.client_id, "client_id"),
    client_secret: requireString(parsedSecret.client_secret, "client_secret"),
    username: requireString(parsedSecret.username, "username"),
    password: requireString(parsedSecret.password, "password")
  };

  secretCache.set(secretName, {
    value: secret,
    expiresAt: now + ttlMs
  });

  console.log(`[${correlationId}] Secret loaded`, {
    client_id_masked: maskValue(secret.client_id),
    client_id_fp: fingerprint(secret.client_id),
    username_masked: maskValue(secret.username)
  });

  return secret;
}

/**
 * ============================================================
 * OAuth
 * ============================================================
 */

/**
 * Build password-grant token request.
 */
function buildTokenRequest(secret, expectedScope) {
  return new URLSearchParams({
    grant_type: "password",
    client_id: secret.client_id,
    client_secret: secret.client_secret,
    username: secret.username,
    password: secret.password,
    scope: expectedScope
  });
}

// Module-scoped OAuth token cache. Survives across warm Lambda invocations.
// Cuts ~500-1500ms per call by skipping the UWM SSO round-trip.
// The cache key is a (tokenUrl, scope, client_id) tuple so we re-fetch
// when configuration changes between invocations.
let cachedTokenResult = null;
let cachedTokenExpiresAt = 0;
let cachedTokenKey = null;
const TOKEN_REFRESH_BUFFER_MS = 60 * 1000;

function buildTokenCacheKey(tokenUrl, scope, clientId) {
  return `${tokenUrl}|${scope}|${clientId || ''}`;
}

function invalidateTokenCache(reason) {
  if (cachedTokenResult) {
    console.warn(`[uwm-loan-status] OAuth token cache invalidated: ${reason || 'unspecified'}`);
  }
  cachedTokenResult = null;
  cachedTokenExpiresAt = 0;
  cachedTokenKey = null;
}

/**
 * Request a new OAuth access token.
 * Uses an in-memory cache that persists across warm Lambda invocations;
 * only re-fetches when expired, when configuration changes, or when
 * an upstream 401 invalidates the cache.
 */
async function getAccessToken(secret, tokenUrl, expectedScope, correlationId) {
  const cacheKey = buildTokenCacheKey(tokenUrl, expectedScope, secret?.client_id);
  const now = Date.now();
  if (cachedTokenResult && cachedTokenKey === cacheKey && now < cachedTokenExpiresAt) {
    console.log(`[${correlationId}] OAuth token cache hit`, {
      msUntilExpiry: cachedTokenExpiresAt - now
    });
    return cachedTokenResult;
  }

  const body = buildTokenRequest(secret, expectedScope);

  console.log(`[${correlationId}] Requesting OAuth token`, {
    tokenUrl,
    scope: expectedScope,
    client_id_fp: fingerprint(secret.client_id),
    username_masked: maskValue(secret.username)
  });

  const response = await http.post(tokenUrl, body.toString(), {
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": envString("USER_AGENT", "uwm-loan-status-staging/2.0")
    }
  });

  if (response.status < 200 || response.status >= 300) {
    throw createHttpError({
      message: `OAuth token request failed with status ${response.status}`,
      statusCode: response.status,
      responseData: response.data,
      userMessage: "Failed to authenticate with UWM OAuth",
      code: "OAUTH_TOKEN_FAILED"
    });
  }

  if (looksLikeHtml(response.data)) {
    throw createHttpError({
      message: "OAuth endpoint returned HTML instead of JSON",
      statusCode: 502,
      responseData: response.data,
      userMessage: "OAuth endpoint returned an unexpected non-JSON response",
      code: "OAUTH_HTML_RESPONSE"
    });
  }

  if (!response?.data?.access_token) {
    throw createHttpError({
      message: "OAuth response did not contain access_token",
      statusCode: 502,
      responseData: response.data,
      code: "MISSING_ACCESS_TOKEN"
    });
  }

  const expiresInSec = Number.isFinite(response.data.expires_in)
    ? Number(response.data.expires_in)
    : 3600;

  const result = {
    accessToken: response.data.access_token,
    tokenType: response.data.token_type || "bearer",
    expiresIn: expiresInSec
  };

  // Cache the new token. Refresh 60s early to avoid expiry-during-flight.
  cachedTokenResult = result;
  cachedTokenKey = cacheKey;
  cachedTokenExpiresAt = Date.now() + Math.max(expiresInSec * 1000 - TOKEN_REFRESH_BUFFER_MS, 30 * 1000);

  console.log(`[${correlationId}] OAuth token acquired and cached`, {
    token_type: result.tokenType,
    expires_in: expiresInSec,
    cached_until_epoch_ms: cachedTokenExpiresAt
  });

  return result;
}

/**
 * ============================================================
 * Token source policy
 * ============================================================
 */

/**
 * Supported policies:
 * - prefer_internal
 * - prefer_provided
 * - internal_only
 * - provided_only
 */
function getTokenSourcePolicy() {
  const policy = envString("TOKEN_SOURCE_POLICY", "prefer_internal");
  const allowed = new Set([
    "prefer_internal",
    "prefer_provided",
    "internal_only",
    "provided_only"
  ]);

  if (!allowed.has(policy)) {
    throw createHttpError({
      message: `Unsupported TOKEN_SOURCE_POLICY '${policy}'`,
      statusCode: 500,
      code: "INVALID_TOKEN_SOURCE_POLICY"
    });
  }

  return policy;
}

/**
 * Resolve provided bearer token from header or body.
 */
function resolveProvidedBearerToken(event, body) {
  const authHeader =
    getHeader(event?.headers, "Authorization") ||
    getHeader(event?.headers, "authorization") ||
    null;

  if (
    authHeader &&
    typeof authHeader === "string" &&
    /^Bearer\s+/i.test(authHeader)
  ) {
    return authHeader.replace(/^Bearer\s+/i, "").trim();
  }

  if (body?.accessToken && typeof body.accessToken === "string") {
    return body.accessToken.trim();
  }

  return null;
}

/**
 * Decode JWT payload without verifying signature.
 *
 * This is for diagnostics and env mismatch checks only.
 */
function decodeJwtPayloadUnsafe(token) {
  if (!token || typeof token !== "string") return null;

  const parts = token.split(".");
  if (parts.length < 2) return null;

  try {
    const normalized = parts[1]
      .replace(/-/g, "+")
      .replace(/_/g, "/");

    const padded =
      normalized + "=".repeat((4 - (normalized.length % 4 || 4)) % 4);

    const json = Buffer.from(padded, "base64").toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * Read likely scope claims from a JWT payload.
 */
function extractScopeLikeValue(payload) {
  if (!payload || typeof payload !== "object") return null;

  return (
    payload.scope ||
    payload.scp ||
    payload.roles ||
    null
  );
}

/**
 * Decide whether a provided token obviously mismatches the configured env.
 *
 * We do not cryptographically verify here. This is just a fast sanity screen
 * to reject obviously wrong-env tokens before making a UWM API call.
 */
function evaluateProvidedToken(token, expectedScope) {
  const payload = decodeJwtPayloadUnsafe(token);

  if (!payload) {
    return {
      usable: envBool("ALLOW_UNDECODABLE_PROVIDED_TOKENS", true),
      reason: "Token payload could not be decoded",
      payload: null
    };
  }

  const scopeLike = extractScopeLikeValue(payload);
  const scopeText = Array.isArray(scopeLike)
    ? scopeLike.join(" ")
    : String(scopeLike || "");

  const aud = payload.aud || null;

  // Soft sanity check. Your expected scope is your staging marker.
  const mentionsStage =
    expectedScope.includes("loanorigination-stg");

  const tokenLooksInt =
    /loanorigination-int/i.test(scopeText) ||
    /loanorigination-int/i.test(String(aud || ""));

  const tokenLooksStage =
    /loanorigination-stg/i.test(scopeText) ||
    /loanorigination-stg/i.test(String(aud || ""));

  if (mentionsStage && tokenLooksInt && !tokenLooksStage) {
    return {
      usable: false,
      reason: "Provided token appears to belong to int rather than stage",
      payload: {
        aud,
        scope: scopeText || null
      }
    };
  }

  return {
    usable: true,
    reason: null,
    payload: {
      aud,
      scope: scopeText || null,
      iss: payload.iss || null,
      exp: payload.exp || null
    }
  };
}

/**
 * Resolve the access token according to policy.
 */
async function resolveAccessToken({
  event,
  body,
  secret,
  tokenUrl,
  expectedScope,
  correlationId
}) {
  const policy = getTokenSourcePolicy();
  const providedToken = resolveProvidedBearerToken(event, body);
  const debug = {
    policy,
    providedTokenPresent: Boolean(providedToken),
    selectedTokenSource: null,
    providedTokenRejected: false,
    providedTokenRejectReason: null,
    providedTokenClaims: null
  };

  const canUseProvided =
    policy === "prefer_provided" || policy === "provided_only";

  const canUseInternal =
    policy === "prefer_internal" || policy === "internal_only" || policy === "prefer_provided";

  // Inspect provided token if present.
  let providedEvaluation = null;
  if (providedToken && envBool("INSPECT_PROVIDED_TOKEN_CLAIMS", true)) {
    providedEvaluation = evaluateProvidedToken(providedToken, expectedScope);

    if (envBool("INCLUDE_DEBUG_DETAILS", false)) {
      debug.providedTokenClaims = providedEvaluation.payload;
    }
  }

  // provided_only
  if (policy === "provided_only") {
    if (!providedToken) {
      throw createHttpError({
        message: "No provided bearer token was supplied",
        statusCode: 401,
        userMessage: "A bearer token is required for this request.",
        code: "PROVIDED_TOKEN_REQUIRED"
      });
    }

    if (providedEvaluation && !providedEvaluation.usable) {
      throw createHttpError({
        message: providedEvaluation.reason || "Provided token rejected",
        statusCode: 401,
        userMessage: "The supplied bearer token does not match this environment.",
        code: "PROVIDED_TOKEN_REJECTED"
      });
    }

    debug.selectedTokenSource = "provided";
    return {
      accessToken: providedToken,
      tokenSource: "provided",
      authRecovered: false,
      debug
    };
  }

  // internal_only
  if (policy === "internal_only") {
    const tokenResult = await getAccessToken(
      secret,
      tokenUrl,
      expectedScope,
      correlationId
    );

    debug.selectedTokenSource = "oauth";
    return {
      accessToken: tokenResult.accessToken,
      tokenSource: "oauth",
      authRecovered: false,
      debug
    };
  }

  // prefer_internal
  if (policy === "prefer_internal") {
    try {
      const tokenResult = await getAccessToken(
        secret,
        tokenUrl,
        expectedScope,
        correlationId
      );

      debug.selectedTokenSource = "oauth";
      return {
        accessToken: tokenResult.accessToken,
        tokenSource: "oauth",
        authRecovered: false,
        debug
      };
    } catch (internalError) {
      if (!providedToken || !canUseProvided) {
        throw internalError;
      }

      if (providedEvaluation && !providedEvaluation.usable) {
        throw internalError;
      }

      debug.selectedTokenSource = "provided-fallback";
      return {
        accessToken: providedToken,
        tokenSource: "provided-fallback",
        authRecovered: true,
        debug
      };
    }
  }

  // prefer_provided
  if (policy === "prefer_provided") {
    if (providedToken) {
      if (providedEvaluation && !providedEvaluation.usable) {
        debug.providedTokenRejected = true;
        debug.providedTokenRejectReason = providedEvaluation.reason;
      } else {
        debug.selectedTokenSource = "provided";
        return {
          accessToken: providedToken,
          tokenSource: "provided",
          authRecovered: false,
          debug
        };
      }
    }

    if (!canUseInternal) {
      throw createHttpError({
        message: "No usable token source was available",
        statusCode: 401,
        code: "NO_TOKEN_SOURCE"
      });
    }

    const tokenResult = await getAccessToken(
      secret,
      tokenUrl,
      expectedScope,
      correlationId
    );

    debug.selectedTokenSource = "oauth";
    return {
      accessToken: tokenResult.accessToken,
      tokenSource: "oauth",
      authRecovered: Boolean(debug.providedTokenRejected),
      debug
    };
  }

  throw createHttpError({
    message: "Unhandled token source policy",
    statusCode: 500,
    code: "UNHANDLED_TOKEN_POLICY"
  });
}

/**
 * ============================================================
 * Loan Status helpers
 * ============================================================
 */

/**
 * Resolve request mode.
 */
function resolveMode(event, body) {
  const raw =
    safeTrim(body?.mode) ||
    safeTrim(event?.queryStringParameters?.mode) ||
    "auto";

  const allowed = new Set(["auto", "current", "history"]);

  if (!allowed.has(raw)) {
    throw createHttpError({
      message: `Unsupported mode '${raw}'`,
      statusCode: 400,
      userMessage: "Supported modes are auto, current, and history.",
      code: "INVALID_MODE"
    });
  }

  return raw;
}

/**
 * Resolve loan number from path, query, or body.
 */
function getLoanNumberFromEvent(event, body) {
  const pathLoanNumber = event?.pathParameters?.loanNumber;
  const queryLoanNumber = event?.queryStringParameters?.loanNumber;
  const bodyLoanNumber = body?.loanNumber;

  return safeTrim(pathLoanNumber || queryLoanNumber || bodyLoanNumber || null);
}

/**
 * Validate loan number format.
 */
function validateLoanNumber(loanNumber) {
  const clean = requireString(loanNumber, "loanNumber", 400);

  if (!/^[A-Za-z0-9\-]+$/.test(clean)) {
    throw createHttpError({
      message: "loanNumber contains invalid characters",
      statusCode: 400,
      userMessage: "loanNumber contains invalid characters.",
      code: "INVALID_LOAN_NUMBER"
    });
  }

  return clean;
}

/**
 * Build the loan status endpoint.
 */
function buildLoanStatusEndpoint(baseUrl, loanNumber) {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanLoanNumber = encodeURIComponent(loanNumber);
  return `${cleanBase}/${cleanLoanNumber}/loanstatuses`;
}

/**
 * Classify upstream 401/403 as likely auth failure.
 */
function isAuthFailureStatus(status) {
  return status === 401 || status === 403;
}

/**
 * Call the loan status endpoint.
 */
async function fetchLoanStatus({
  accessToken,
  endpoint,
  correlationId
}) {
  console.log(`[${correlationId}] Calling Loan Status API`, {
    endpoint,
    token_fp: fingerprint(accessToken)
  });

  const response = await http.get(endpoint, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "User-Agent": envString("USER_AGENT", "uwm-loan-status-staging/2.0")
    }
  });

  if (response.status < 200 || response.status >= 300) {
    throw createHttpError({
      message: `Loan Status API failed with status ${response.status}`,
      statusCode: response.status,
      responseData: response.data,
      userMessage: "Loan Status API call failed",
      code: "LOAN_STATUS_API_FAILED"
    });
  }

  console.log(`[${correlationId}] Loan Status API succeeded`, {
    statusCode: response.status,
    responseType: Array.isArray(response.data) ? "array" : typeof response.data
  });

  return response.data;
}

/**
 * Pick a best-effort current status from a history array.
 */
function pickCurrentStatus(history) {
  if (!Array.isArray(history) || history.length === 0) return null;
  return history[history.length - 1];
}

/**
 * Normalize response shape.
 */
function normalizeLoanStatus(raw, loanNumber, mode) {
  const history = Array.isArray(raw)
    ? raw
    : raw
      ? [raw]
      : [];

  const currentStatus = pickCurrentStatus(history);

  const base = {
    loanNumber,
    count: history.length,
    currentStatus,
    history
  };

  if (mode === "current") {
    return {
      loanNumber,
      count: history.length,
      currentStatus
    };
  }

  if (mode === "history") {
    return base;
  }

  if (Array.isArray(raw)) {
    return base;
  }

  return {
    loanNumber,
    count: history.length,
    currentStatus
  };
}

/**
 * ============================================================
 * Handler
 * ============================================================
 */

exports.handler = async (event) => {
  const correlationId = getCorrelationId(event);
  const method =
    event?.requestContext?.http?.method || event?.httpMethod || "GET";

  if (method === "OPTIONS") {
    return jsonResponse(200, { ok: true });
  }

  if (method !== "GET" && method !== "POST") {
    return jsonResponse(405, {
      success: false,
      correlationId,
      step: "method",
      code: "METHOD_NOT_ALLOWED",
      message: "Method not allowed"
    });
  }

  const debugContext = {};

  try {
    const body = parseJsonBody(event?.body);
    const path =
      event?.requestContext?.http?.path ||
      event?.rawPath ||
      event?.path ||
      null;

    console.log(`[${correlationId}] loan-status request received`, {
      method,
      path,
      hasBody: Boolean(event?.body)
    });

    const mode = resolveMode(event, body);
    const loanNumber = validateLoanNumber(getLoanNumberFromEvent(event, body));

    debugContext.mode = mode;
    debugContext.loanNumber = loanNumber;

    const tokenUrl = getValidatedTokenUrl();
    const expectedScope = getValidatedScope();
    const loanStatusBaseUrl = getValidatedLoanStatusBaseUrl();
    const endpoint = buildLoanStatusEndpoint(loanStatusBaseUrl, loanNumber);

    const secret = await getSecret(correlationId);

    const tokenResolution = await resolveAccessToken({
      event,
      body,
      secret,
      tokenUrl,
      expectedScope,
      correlationId
    });

    let accessToken = tokenResolution.accessToken;
    let tokenSource = tokenResolution.tokenSource;
    let authRecovered = tokenResolution.authRecovered;
    debugContext.tokenSource = tokenSource;
    debugContext.tokenPolicy = tokenResolution.debug.policy;

    if (envBool("INCLUDE_DEBUG_DETAILS", false)) {
      debugContext.tokenResolution = tokenResolution.debug;
    }

    let raw;

    try {
      raw = await fetchLoanStatus({
        accessToken,
        endpoint,
        correlationId
      });
    } catch (error) {
      // If our cached internal token was rejected, drop it so the next
      // invocation re-mints instead of looping with the same dead token.
      if (
        tokenSource.startsWith("oauth") &&
        isAuthFailureStatus(error?.httpStatus)
      ) {
        invalidateTokenCache(`upstream returned ${error?.httpStatus || '?'} for internal token`);
      }

      // If the chosen token source was provided-based, optionally retry once
      // with an internally minted token.
      if (
        tokenSource.startsWith("provided") &&
        envBool("RETRY_WITH_INTERNAL_TOKEN_ON_401", true) &&
        isAuthFailureStatus(error?.httpStatus)
      ) {
        console.warn(`[${correlationId}] Provided token failed; retrying with internal OAuth token`, {
          status: error?.httpStatus || null
        });

        const tokenResult = await getAccessToken(
          secret,
          tokenUrl,
          expectedScope,
          `${correlationId}-retry`
        );

        accessToken = tokenResult.accessToken;
        tokenSource = "oauth-retry";
        authRecovered = true;
        debugContext.tokenSource = tokenSource;

        raw = await fetchLoanStatus({
          accessToken,
          endpoint,
          correlationId: `${correlationId}-retry`
        });
      } else {
        throw error;
      }
    }

    const normalized = normalizeLoanStatus(raw, loanNumber, mode);

    console.log(`[${correlationId}] loan-status success`, {
      loanNumber,
      count: normalized.count || 0,
      mode,
      tokenSource,
      authRecovered
    });

    const responsePayload = {
      success: true,
      correlationId,
      message: "Loan status retrieved successfully",
      mode,
      tokenSource,
      authRecovered,
      tokenPolicy: getTokenSourcePolicy(),
      endpoint,
      ...normalized
    };

    if (envBool("RETURN_RAW_RESPONSE", false)) {
      responsePayload.raw = raw;
    }

    if (envBool("INCLUDE_DEBUG_DETAILS", false)) {
      responsePayload.debug = debugContext;
    }

    return jsonResponse(200, responsePayload);
  } catch (error) {
    console.error(`[${correlationId}] loan-status failure`, {
      message: error?.message,
      httpStatus: error?.httpStatus || error?.response?.status || 500,
      debugContext,
      upstream:
        envBool("INCLUDE_UPSTREAM_ERROR_DETAILS", false)
          ? buildSafeUpstreamError(error)
          : undefined
    });

    return buildErrorResponse(error, correlationId, "loan-status", debugContext);
  }
};