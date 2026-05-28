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
 * Shared AWS + HTTP clients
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
// We intentionally handle status codes ourselves so we can normalize
// upstream failures into a stable response shape.
const http = axios.create({
  timeout: Number(process.env.AUTH_TIMEOUT_MS || 15000),
  maxContentLength: 1024 * 1024,
  maxBodyLength: 1024 * 1024,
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
const DEFAULT_ALLOWED_METHODS = "POST,OPTIONS";

// In-memory secret cache keyed by secret name.
const secretCache = new Map();

/**
 * ============================================================
 * Environment helpers
 * ============================================================
 */

/**
 * Safely parse a boolean-like environment variable.
 */
function envBool(name, defaultValue = false) {
  const raw = process.env[name];

  if (raw == null || raw === "") return defaultValue;

  return ["1", "true", "yes", "y", "on"].includes(
    String(raw).trim().toLowerCase()
  );
}

/**
 * Safely parse an integer-like environment variable.
 */
function envInt(name, defaultValue) {
  const raw = process.env[name];
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

/**
 * Safely parse a string-like environment variable.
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
 * Build standard security/CORS headers.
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
 * Mask secrets in logs.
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
 * Create a short fingerprint for debugging without exposing raw values.
 */
function fingerprint(value) {
  if (!value || typeof value !== "string") return null;
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/**
 * Parse a JSON request body safely.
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
 * Limit what upstream details are exposed back to callers.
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
          raw.error_description || raw["error-description"] || null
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
 * Standard error response formatter.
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
 * Config validation
 * ============================================================
 */

/**
 * Validate the configured token URL.
 */
function validateTokenUrl(tokenUrl) {
  const requiredUrl = requireString(tokenUrl, "UWM_TOKEN_URL");
  let parsed;

  try {
    parsed = new URL(requiredUrl);
  } catch {
    throw createHttpError({
      message: "UWM_TOKEN_URL is not a valid URL",
      statusCode: 500,
      code: "INVALID_TOKEN_URL"
    });
  }

  if (parsed.protocol !== "https:") {
    throw createHttpError({
      message: "UWM_TOKEN_URL must use HTTPS",
      statusCode: 500,
      code: "INVALID_TOKEN_URL_PROTOCOL"
    });
  }

  const allowedHost = envString("UWM_ALLOWED_TOKEN_HOST", "sso.uwm.com");

  if (parsed.hostname !== allowedHost) {
    throw createHttpError({
      message: `UWM_TOKEN_URL host '${parsed.hostname}' is not allowed`,
      statusCode: 500,
      code: "INVALID_TOKEN_URL_HOST"
    });
  }

  return parsed.toString();
}

/**
 * Validate the expected scope.
 */
function validateExpectedScope(scope) {
  const cleanScope = requireString(scope, "UWM_EXPECTED_SCOPE");

  if (envBool("ENFORCE_STAGE_SCOPE", true)) {
    const expectedStageScope = "https://api.uwm.com/loanorigination-stg";

    if (cleanScope !== expectedStageScope) {
      throw createHttpError({
        message: `UWM_EXPECTED_SCOPE must be '${expectedStageScope}' in staging`,
        statusCode: 500,
        code: "INVALID_STAGE_SCOPE"
      });
    }
  }

  return cleanScope;
}

/**
 * ============================================================
 * Secrets Manager
 * ============================================================
 */

/**
 * Read and validate the OAuth secret from AWS Secrets Manager.
 *
 * Expected secret JSON:
 * {
 *   "client_id": "...",
 *   "client_secret": "...",
 *   "username": "...",
 *   "password": "..."
 * }
 */
async function getSecret(correlationId) {
  const secretName = requireString(process.env.SECRET_NAME, "SECRET_NAME");
  const now = Date.now();
  const ttlMs = envInt("SECRET_CACHE_TTL_MS", 300000);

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
 * Auth flow selection
 * ============================================================
 */

/**
 * Determine which auth action to run.
 *
 * Priority:
 * 1. Explicit body.action
 * 2. Route path containing /refresh
 * 3. Presence of refresh token in body
 * 4. Default to token creation
 */
function resolveAuthAction(event, body) {
  const explicitAction = safeTrim(body?.action || null);
  const path =
    event?.requestContext?.http?.path ||
    event?.rawPath ||
    event?.path ||
    "";

  if (explicitAction) {
    if (explicitAction === "token" || explicitAction === "refresh") {
      return explicitAction;
    }

    throw createHttpError({
      message: `Unsupported action '${explicitAction}'`,
      statusCode: 400,
      userMessage: "Supported actions are 'token' and 'refresh'.",
      code: "INVALID_ACTION"
    });
  }

  if (path.includes("/refresh")) {
    return "refresh";
  }

  if (body?.refreshToken || body?.refresh_token) {
    return "refresh";
  }

  return "token";
}

/**
 * ============================================================
 * OAuth request builders
 * ============================================================
 */

/**
 * Build password-grant token request.
 */
function buildPasswordTokenRequest(secret, expectedScope) {
  return new URLSearchParams({
    grant_type: "password",
    client_id: secret.client_id,
    client_secret: secret.client_secret,
    username: secret.username,
    password: secret.password,
    scope: expectedScope
  });
}

/**
 * Normalize refresh token input.
 */
function normalizeRefreshToken(input) {
  const raw = requireString(input, "refreshToken", 400);
  return raw.replace(/^Bearer\s+/i, "").trim();
}

/**
 * Build refresh-token request.
 *
 * Some providers behave better when the original scope is included again.
 */
function buildRefreshTokenRequest(secret, refreshToken, expectedScope) {
  const cleanRefreshToken = normalizeRefreshToken(refreshToken);

  const params = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: secret.client_id,
    client_secret: secret.client_secret,
    refresh_token: cleanRefreshToken
  });

  if (expectedScope) {
    params.set("scope", expectedScope);
  }

  return params;
}

/**
 * ============================================================
 * OAuth diagnostics helpers
 * ============================================================
 */

/**
 * Detect invalid_client style failures.
 */
function isInvalidClientError(responseData) {
  const error = responseData?.error;
  const desc = responseData?.error_description || "";

  return (
    error === "invalid_client" ||
    /invalid client/i.test(desc) ||
    /No registered client is found/i.test(desc)
  );
}

/**
 * Detect invalid_grant style failures.
 */
function isInvalidGrantError(responseData) {
  const error = responseData?.error;
  const desc = responseData?.error_description || "";

  return (
    error === "invalid_grant" ||
    /invalid_grant/i.test(desc) ||
    /refresh token/i.test(desc)
  );
}

/**
 * ============================================================
 * OAuth execution
 * ============================================================
 */

/**
 * Execute a form-urlencoded POST against the UWM OAuth endpoint.
 */
async function postToUwmTokenEndpoint(tokenUrl, body, correlationId, flow) {
  console.log(`[${correlationId}] Requesting UWM OAuth`, {
    flow,
    tokenUrl,
    timeoutMs: envInt("AUTH_TIMEOUT_MS", 15000)
  });

  const response = await http.post(tokenUrl, body.toString(), {
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": envString("USER_AGENT", "uwm-oauth-staging/2.0")
    }
  });

  if (response.status < 200 || response.status >= 300) {
    throw createHttpError({
      message: `UWM OAuth request failed with status ${response.status}`,
      statusCode: response.status,
      responseData: response.data,
      userMessage:
        flow === "refresh"
          ? "Failed to refresh UWM OAuth token"
          : "Failed to authenticate with UWM OAuth",
      code:
        flow === "refresh"
          ? "OAUTH_REFRESH_FAILED"
          : "OAUTH_TOKEN_FAILED"
    });
  }

  if (looksLikeHtml(response.data)) {
    throw createHttpError({
      message: "UWM OAuth returned HTML instead of JSON",
      statusCode: 502,
      responseData: response.data,
      userMessage: "UWM OAuth returned an unexpected non-JSON response",
      code: "OAUTH_HTML_RESPONSE"
    });
  }

  if (!response.data || typeof response.data !== "object") {
    throw createHttpError({
      message: "UWM OAuth response was not valid JSON",
      statusCode: 502,
      responseData: response.data,
      code: "OAUTH_INVALID_JSON"
    });
  }

  return response.data;
}

/**
 * Execute token creation using password grant.
 */
async function getAccessToken(secret, tokenUrl, expectedScope, correlationId) {
  const body = buildPasswordTokenRequest(secret, expectedScope);

  const tokenData = await postToUwmTokenEndpoint(
    tokenUrl,
    body,
    correlationId,
    "token"
  );

  if (!tokenData?.access_token) {
    throw createHttpError({
      message: "OAuth token response did not contain access_token",
      statusCode: 502,
      responseData: tokenData,
      code: "MISSING_ACCESS_TOKEN"
    });
  }

  console.log(`[${correlationId}] OAuth token acquired`, {
    token_type: tokenData?.token_type || null,
    expires_in: tokenData?.expires_in || null,
    has_refresh_token: Boolean(tokenData?.refresh_token),
    has_id_token: Boolean(tokenData?.id_token)
  });

  return tokenData;
}

/**
 * Execute refresh-token flow.
 */
async function refreshAccessToken(
  secret,
  tokenUrl,
  expectedScope,
  correlationId,
  refreshToken
) {
  const cleanRefreshToken = normalizeRefreshToken(refreshToken);

  console.log(`[${correlationId}] Refresh request prepared`, {
    client_id_fp: fingerprint(secret.client_id),
    refresh_token_fp: fingerprint(cleanRefreshToken),
    refresh_token_length: cleanRefreshToken.length,
    includes_scope: Boolean(expectedScope)
  });

  const body = buildRefreshTokenRequest(
    secret,
    cleanRefreshToken,
    expectedScope
  );

  const tokenData = await postToUwmTokenEndpoint(
    tokenUrl,
    body,
    correlationId,
    "refresh"
  );

  if (!tokenData?.access_token) {
    throw createHttpError({
      message: "OAuth refresh response did not contain access_token",
      statusCode: 502,
      responseData: tokenData,
      code: "MISSING_ACCESS_TOKEN"
    });
  }

  console.log(`[${correlationId}] OAuth token refreshed`, {
    token_type: tokenData?.token_type || null,
    expires_in: tokenData?.expires_in || null,
    has_refresh_token: Boolean(tokenData?.refresh_token),
    has_id_token: Boolean(tokenData?.id_token)
  });

  return tokenData;
}

/**
 * Probe whether the configured client credentials are valid right now.
 *
 * This helps prove that invalid_client on refresh is misleading when
 * password grant succeeds with the exact same secret.
 */
async function probeClientCredentials(secret, tokenUrl, expectedScope, correlationId) {
  try {
    await getAccessToken(secret, tokenUrl, expectedScope, correlationId);

    return {
      clientCredentialsValid: true
    };
  } catch (error) {
    return {
      clientCredentialsValid: false,
      probeError: buildSafeUpstreamError(error)
    };
  }
}

/**
 * Attempt refresh first, then optionally recover with password grant.
 *
 * This does not "fix" a bad refresh flow at the provider.
 * It keeps staging operational when refresh is rejected upstream.
 */
async function refreshWithRecovery({
  secret,
  tokenUrl,
  expectedScope,
  correlationId,
  refreshToken
}) {
  try {
    const tokenData = await refreshAccessToken(
      secret,
      tokenUrl,
      expectedScope,
      correlationId,
      refreshToken
    );

    return {
      tokenData,
      meta: {
        refreshRecovered: false,
        refreshUsable: true,
        recoveryMode: null,
        likelyCause: null,
        diagnostics: null
      }
    };
  } catch (error) {
    const responseData = error?.responseData || {};
    const invalidClient = isInvalidClientError(responseData);
    const invalidGrant = isInvalidGrantError(responseData);

    let probe = null;

    if (invalidClient && envBool("ENABLE_REFRESH_CLIENT_PROBE", true)) {
      probe = await probeClientCredentials(
        secret,
        tokenUrl,
        expectedScope,
        `${correlationId}-probe`
      );
    }

    if (
      envBool("ENABLE_REFRESH_PASSWORD_FALLBACK", true) &&
      (invalidClient || invalidGrant)
    ) {
      console.warn(`[${correlationId}] Refresh failed; using password-grant fallback`, {
        invalidClient,
        invalidGrant,
        clientCredentialsValid: probe?.clientCredentialsValid ?? null
      });

      const tokenData = await getAccessToken(
        secret,
        tokenUrl,
        expectedScope,
        `${correlationId}-fallback`
      );

      return {
        tokenData,
        meta: {
          refreshRecovered: true,
          refreshUsable: false,
          recoveryMode: "password_grant_fallback",
          likelyCause: invalidClient
            ? "Upstream refresh grant rejected a freshly supplied token/client context."
            : "Refresh token invalid, expired, or rejected by upstream.",
          diagnostics: {
            clientCredentialsValid: probe?.clientCredentialsValid ?? null
          }
        }
      };
    }

    if (probe) {
      error.refreshDiagnostics = {
        clientCredentialsValid: probe.clientCredentialsValid,
        probeError: probe.probeError || null
      };
    }

    throw error;
  }
}

/**
 * ============================================================
 * Response normalization
 * ============================================================
 */

/**
 * Normalize auth response shape for both token and refresh flows.
 */
function normalizeAuthResponse(tokenData, authAction, meta = {}) {
  const payload = {
    success: true,
    action: authAction,
    tokenType: tokenData.token_type || "bearer",
    expiresIn: tokenData.expires_in || null,
    accessToken: tokenData.access_token || null,
    scope: tokenData.scope || process.env.UWM_EXPECTED_SCOPE || null,
    resource: tokenData.resource || null,
    refreshRecovered: Boolean(meta.refreshRecovered),
    refreshUsable:
      typeof meta.refreshUsable === "boolean" ? meta.refreshUsable : true,
    recoveryMode: meta.recoveryMode || null,
    likelyCause: meta.likelyCause || null
  };

  if (envBool("RETURN_REFRESH_TOKEN", true)) {
    payload.refreshToken = tokenData.refresh_token || null;
    payload.refreshTokenExpiresIn = tokenData.refresh_token_expires_in || null;
  }

  if (envBool("RETURN_ID_TOKEN", false)) {
    payload.idToken = tokenData.id_token || null;
  }

  if (envBool("INCLUDE_DEBUG_DETAILS", false) && meta.diagnostics) {
    payload.diagnostics = meta.diagnostics;
  }

  return payload;
}

/**
 * ============================================================
 * Lambda handler
 * ============================================================
 */

exports.handler = async (event) => {
  const correlationId = getCorrelationId(event);
  const method =
    event?.requestContext?.http?.method || event?.httpMethod || "POST";

  // Handle CORS preflight.
  if (method === "OPTIONS") {
    return jsonResponse(200, { ok: true });
  }

  // Only allow POST.
  if (method !== "POST") {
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
    const path =
      event?.requestContext?.http?.path ||
      event?.rawPath ||
      event?.path ||
      null;

    console.log(`[${correlationId}] auth request received`, {
      method,
      path
    });

    const body = parseJsonBody(event?.body);
    const authAction = resolveAuthAction(event, body);

    debugContext.authAction = authAction;
    debugContext.path = path;

    const tokenUrl = validateTokenUrl(process.env.UWM_TOKEN_URL);
    const expectedScope = validateExpectedScope(process.env.UWM_EXPECTED_SCOPE);
    const secret = await getSecret(correlationId);

    let tokenData;
    let meta = {
      refreshRecovered: false,
      refreshUsable: true,
      recoveryMode: null,
      likelyCause: null
    };

    if (authAction === "refresh") {
      const incomingRefreshToken =
        body?.refreshToken ||
        body?.refresh_token ||
        null;

      const refreshResult = await refreshWithRecovery({
        secret,
        tokenUrl,
        expectedScope,
        correlationId,
        refreshToken: incomingRefreshToken
      });

      tokenData = refreshResult.tokenData;
      meta = refreshResult.meta;
    } else {
      tokenData = await getAccessToken(
        secret,
        tokenUrl,
        expectedScope,
        correlationId
      );
    }

    const normalized = normalizeAuthResponse(tokenData, authAction, meta);

    return jsonResponse(200, {
      correlationId,
      ...normalized
    });
  } catch (error) {
    if (error?.refreshDiagnostics) {
      debugContext.refreshDiagnostics = error.refreshDiagnostics;
    }

    console.error(`[${correlationId}] auth failure`, {
      message: error?.message,
      httpStatus: error?.httpStatus || error?.response?.status || 500,
      debugContext,
      upstream:
        envBool("INCLUDE_UPSTREAM_ERROR_DETAILS", false)
          ? buildSafeUpstreamError(error)
          : undefined
    });

    return buildErrorResponse(error, correlationId, "auth", debugContext);
  }
};