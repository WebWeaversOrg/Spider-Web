// index.mjs
// Production-ready UWM Loan Import webhook receiver + Salesforce sync
// Runtime: Node.js 20.x
// Handler: index.handler
//
// What this version does
// ----------------------
// 1. Accepts BOTH raw root-level UWM Loan Import payloads and CloudEvents-wrapped payloads.
// 2. Validates the webhook body before any downstream processing.
// 3. Extracts transactionId / loanNumber / loanStatus / message / obfuscated IDs.
// 4. Builds EASE URLs when obfuscated IDs are present.
// 5. Optionally syncs the normalized payload into Salesforce after the webhook is validated.
// 6. STILL returns HTTP 200 to UWM if the webhook itself was valid, even when Salesforce sync fails.
// 7. Logs structured CloudWatch events with masked secrets.

import crypto from "node:crypto";
import { DynamoDBClient, QueryCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const ddbClient = new DynamoDBClient({});
const secretsClient = new SecretsManagerClient({});

// Per-orgId credential cache for the duration of a Lambda warm container.
const orgCredsCache = new Map();

/**
 * Looks up Salesforce client_credentials creds for a specific orgId.
 * Reads `salesforce/<orgId>/outbound` JSON secret from Secrets Manager.
 * Returns null if the secret doesn't exist (caller should fall back to env).
 */
async function getOrgSalesforceCreds(orgId, env) {
  if (!orgId) return null;
  if (orgCredsCache.has(orgId)) return orgCredsCache.get(orgId);
  const template = env.ORG_CREDS_SECRET_TEMPLATE || "salesforce/{orgId}/outbound";
  const secretId = template.replace("{orgId}", orgId);
  try {
    const res = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretId }));
    const parsed = JSON.parse(res.SecretString || "{}");
    const creds = {
      client_id: parsed.client_id || null,
      client_secret: parsed.client_secret || null,
      token_url: parsed.token_url || null,
      base_url: parsed.base_url || null,
      source: secretId
    };
    if (!creds.client_id || !creds.client_secret) return null;
    orgCredsCache.set(orgId, creds);
    return creds;
  } catch (err) {
    if (err?.name === "ResourceNotFoundException") {
      orgCredsCache.set(orgId, null);
      return null;
    }
    console.error("getOrgSalesforceCreds failed", { orgId, secretId, error: err?.message });
    return null;
  }
}

// Minimal unmarshal — handles the attribute shapes our orchestrator writes
// (S, NULL). Avoids pulling in @aws-sdk/util-dynamodb so the Lambda deploys
// as a single file with no node_modules.
function unmarshalAttr(av) {
  if (av == null) return null;
  if ("S" in av) return av.S;
  if ("N" in av) return Number(av.N);
  if ("BOOL" in av) return av.BOOL;
  if ("NULL" in av) return null;
  if ("L" in av) return av.L.map(unmarshalAttr);
  if ("M" in av) {
    const out = {};
    for (const k of Object.keys(av.M)) out[k] = unmarshalAttr(av.M[k]);
    return out;
  }
  return null;
}
function unmarshalItem(item) {
  if (!item) return null;
  const out = {};
  for (const k of Object.keys(item)) out[k] = unmarshalAttr(item[k]);
  return out;
}

/**
 * Looks up the originating Salesforce org for a given UWM transactionId
 * from the import metadata table written by uwmLoanImportOrchestrator.
 *
 * Returns { instanceUrl, orgId, correlationId } or null if not found.
 */
async function lookupOriginatingSfOrg(transactionId, env) {
  if (!transactionId || !env.LOAN_METADATA_TABLE_NAME || !env.LOAN_METADATA_TXN_INDEX) {
    return null;
  }
  try {
    const result = await ddbClient.send(
      new QueryCommand({
        TableName: env.LOAN_METADATA_TABLE_NAME,
        IndexName: env.LOAN_METADATA_TXN_INDEX,
        KeyConditionExpression: "transactionId = :tid",
        ExpressionAttributeValues: { ":tid": { S: transactionId } },
        Limit: 1
      })
    );
    const item = unmarshalItem(result?.Items?.[0]);
    if (!item) return null;
    return {
      instanceUrl: item.salesforceInstanceUrl || null,
      orgId: item.salesforceOrgId || null,
      correlationId: item.correlationId || null
    };
  } catch (err) {
    console.error("lookupOriginatingSfOrg failed", { transactionId, error: err?.message });
    return null;
  }
}

/**
 * Backfill loanNumber onto the DDB metadata item so that downstream
 * webhooks (conditions, date-tracking, loan-export) can look up the
 * originating SF org by loanNumber via the loanNumber-index GSI.
 *
 * Uses a conditional update: only writes if the item's loanNumber is
 * currently NULL (avoids overwriting if somehow already set).
 */
async function backfillLoanNumber({ transactionId, loanNumber, env, correlationId }) {
  if (!transactionId || !loanNumber || !env.LOAN_METADATA_TABLE_NAME) return;
  try {
    // First, find the item's pk/sk via the transactionId index
    const lookup = await ddbClient.send(
      new QueryCommand({
        TableName: env.LOAN_METADATA_TABLE_NAME,
        IndexName: env.LOAN_METADATA_TXN_INDEX,
        KeyConditionExpression: "transactionId = :tid",
        ExpressionAttributeValues: { ":tid": { S: transactionId } },
        Limit: 1
      })
    );
    const item = lookup?.Items?.[0];
    if (!item?.pk?.S || !item?.sk?.S) return;

    await ddbClient.send(
      new UpdateItemCommand({
        TableName: env.LOAN_METADATA_TABLE_NAME,
        Key: { pk: item.pk, sk: item.sk },
        UpdateExpression: "SET loanNumber = :ln",
        ConditionExpression: "attribute_not_exists(loanNumber) OR attribute_type(loanNumber, :nullType)",
        ExpressionAttributeValues: {
          ":ln": { S: String(loanNumber) },
          ":nullType": { S: "NULL" }
        }
      })
    );
    console.log(`[${correlationId}] Backfilled loanNumber to DDB`, { transactionId, loanNumber });
  } catch (err) {
    // ConditionalCheckFailedException means loanNumber was already set — fine
    if (err?.name === "ConditionalCheckFailedException") return;
    console.error(`[${correlationId}] backfillLoanNumber failed (non-fatal)`, { error: err?.message });
  }
}

/**
 * Converts an environment variable to a boolean safely.
 */
function toBool(value, defaultValue = false) {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }

  const normalized = String(value).trim().toLowerCase();

  if (["true", "1", "yes", "y", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "n", "off"].includes(normalized)) return false;

  return defaultValue;
}

/**
 * Converts an environment variable to a number safely.
 */
function toNumber(value, defaultValue) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

/**
 * Returns a normalized lowercase header map.
 */
function normalizeHeaders(headers = {}) {
  return Object.fromEntries(
    Object.entries(headers || {}).map(([key, value]) => [String(key).toLowerCase(), value])
  );
}

/**
 * Returns a trimmed string safely.
 */
function cleanString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

/**
 * Returns a nullable trimmed string.
 */
function nullableString(value) {
  const trimmed = cleanString(value);
  return trimmed ? trimmed : null;
}

/**
 * Returns true when the value is a plain object.
 */
function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Masks secrets before logging.
 */
function maskSecret(secret) {
  const value = cleanString(secret);

  if (!value) return "";
  if (value.length <= 8) return "********";

  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

/**
 * Constant-time comparison for secret checking.
 */
function secureEquals(left, right) {
  const leftBuffer = Buffer.from(String(left || ""), "utf8");
  const rightBuffer = Buffer.from(String(right || ""), "utf8");

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

/**
 * Reads the raw request body, handling base64 payloads when necessary.
 */
function getRawBody(event) {
  if (event?.body == null) {
    return "";
  }

  if (event.isBase64Encoded) {
    return Buffer.from(String(event.body), "base64").toString("utf8");
  }

  return typeof event.body === "string" ? event.body : JSON.stringify(event.body);
}

/**
 * Truncates oversized values before writing them to logs.
 */
function truncateForLog(value, maxLength) {
  const stringValue = typeof value === "string" ? value : JSON.stringify(value);

  if (stringValue.length <= maxLength) {
    return stringValue;
  }

  return `${stringValue.slice(0, maxLength)}...<truncated>`;
}

/**
 * Returns a sanitized copy of request headers for CloudWatch.
 */
function sanitizeHeadersForLog(headers, apiKeyHeaderName) {
  const safeHeaders = { ...headers };

  if (safeHeaders[apiKeyHeaderName]) {
    safeHeaders[apiKeyHeaderName] = maskSecret(safeHeaders[apiKeyHeaderName]);
  }

  if (safeHeaders.authorization) {
    safeHeaders.authorization = maskSecret(safeHeaders.authorization);
  }

  return safeHeaders;
}

/**
 * Returns true when the Content-Type is JSON-ish.
 * This intentionally accepts application/json, application/cloudevents+json,
 * and vendor JSON media types.
 */
function isJsonishContentType(contentType) {
  const normalized = cleanString(contentType).toLowerCase();
  return normalized.includes("json");
}

/**
 * Builds a consistent JSON HTTP response.
 */
function jsonResponse(statusCode, payload, env) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN,
      "Access-Control-Allow-Headers": env.ALLOWED_HEADERS,
      "Access-Control-Allow-Methods": env.ALLOWED_METHODS
    },
    body: JSON.stringify(payload)
  };
}

/**
 * Returns the most useful API Gateway method string available.
 */
function getRequestMethod(event) {
  return event?.requestContext?.http?.method || event?.httpMethod || "UNKNOWN";
}

/**
 * Returns the most useful API Gateway path string available.
 */
function getRequestPath(event) {
  return event?.rawPath || event?.path || "/unknown";
}

/**
 * Detects a CloudEvents-style envelope.
 */
function isCloudEventEnvelope(payload) {
  return (
    isPlainObject(payload) &&
    Object.prototype.hasOwnProperty.call(payload, "data") &&
    !!nullableString(payload.specversion) &&
    !!nullableString(payload.type) &&
    !!nullableString(payload.source) &&
    !!nullableString(payload.id)
  );
}

/**
 * Extracts the real Loan Import notification object.
 *
 * Supported shapes:
 * 1. Root-level documented notification object.
 * 2. CloudEvents envelope where the documented notification is inside `data`.
 */
function unwrapLoanImportNotification(payload, env) {
  if (!isPlainObject(payload)) {
    return {
      error: "Request body must be a JSON object.",
      notification: null,
      cloudEvent: null,
      rawPayload: payload
    };
  }

  const cloudEventDetected = isCloudEventEnvelope(payload);

  if (env.REQUIRE_CLOUDEVENTS && !cloudEventDetected) {
    return {
      error: "Expected CloudEvents envelope with top-level data object.",
      notification: null,
      cloudEvent: null,
      rawPayload: payload
    };
  }

  if (!cloudEventDetected) {
    return {
      error: null,
      notification: payload,
      cloudEvent: null,
      rawPayload: payload
    };
  }

  let notification = payload.data;

  if (typeof notification === "string") {
    try {
      notification = JSON.parse(notification);
    } catch {
      return {
        error: "CloudEvents data field must contain a JSON object.",
        notification: null,
        cloudEvent: {
          specversion: nullableString(payload.specversion),
          type: nullableString(payload.type),
          source: nullableString(payload.source),
          id: nullableString(payload.id),
          datacontenttype: nullableString(payload.datacontenttype),
          subject: nullableString(payload.subject),
          time: nullableString(payload.time)
        },
        rawPayload: payload
      };
    }
  }

  if (!isPlainObject(notification)) {
    return {
      error: "CloudEvents data field must be a JSON object.",
      notification: null,
      cloudEvent: {
        specversion: nullableString(payload.specversion),
        type: nullableString(payload.type),
        source: nullableString(payload.source),
        id: nullableString(payload.id),
        datacontenttype: nullableString(payload.datacontenttype),
        subject: nullableString(payload.subject),
        time: nullableString(payload.time)
      },
      rawPayload: payload
    };
  }

  const cloudEvent = {
    specversion: nullableString(payload.specversion),
    type: nullableString(payload.type),
    source: nullableString(payload.source),
    id: nullableString(payload.id),
    datacontenttype: nullableString(payload.datacontenttype),
    subject: nullableString(payload.subject),
    time: nullableString(payload.time)
  };

  const expectedType = nullableString(env.EXPECT_CLOUDEVENT_TYPE);

  if (expectedType && cleanString(cloudEvent.type) !== expectedType) {
    return {
      error: `Unexpected CloudEvent type: ${cloudEvent.type}`,
      notification: null,
      cloudEvent,
      rawPayload: payload
    };
  }

  return {
    error: null,
    notification,
    cloudEvent,
    rawPayload: payload
  };
}

/**
 * Validates the documented Loan Import notification payload.
 */
function validateLoanImportPayload(notification, env) {
  if (!isPlainObject(notification)) {
    return "Loan Import notification payload must be a JSON object.";
  }

  if (env.REQUIRE_TRANSACTION_ID && !nullableString(notification.TransactionId ?? notification.transactionId)) {
    return "Missing required field: TransactionId";
  }

  if (env.REQUIRE_LOAN_STATUS && !nullableString(notification.LoanStatus ?? notification.loanStatus)) {
    return "Missing required field: LoanStatus";
  }

  if (env.REQUIRE_MESSAGE && !nullableString(notification.Message ?? notification.message)) {
    return "Missing required field: Message";
  }

  if (env.REQUIRE_LOG_DATE_TIME && !nullableString(notification.LogDateTime ?? notification.logDateTime)) {
    return "Missing required field: LogDateTime";
  }

  return null;
}

/**
 * Extracts the canonical Loan Import fields for downstream logging/response use.
 */
function extractEventSummary(notification) {
  return {
    transactionId: nullableString(notification?.TransactionId ?? notification?.transactionId),
    loanNumber: nullableString(notification?.LoanNumber ?? notification?.loanNumber),
    loanStatus: nullableString(notification?.LoanStatus ?? notification?.loanStatus),
    message: nullableString(notification?.Message ?? notification?.message),
    obfuscatedLoanRecordId: nullableString(
      notification?.ObfuscatedLoanRecordId ?? notification?.obfuscatedLoanRecordId
    ),
    obfuscatedLenderDatabaseId: nullableString(
      notification?.ObfuscatedLenderDatabaseId ?? notification?.obfuscatedLenderDatabaseId
    ),
    logDateTime: nullableString(notification?.LogDateTime ?? notification?.logDateTime)
  };
}

/**
 * Returns whether the current notification matches a targeted TransactionId.
 */
function matchesTargetTransaction(transactionId, targetTransactionId) {
  const left = cleanString(transactionId);
  const right = cleanString(targetTransactionId);

  if (!left || !right) {
    return false;
  }

  return left === right;
}

/**
 * Returns the correct EASE base URL for the configured environment.
 */
function getEaseBaseUrl(envName) {
  const normalized = cleanString(envName).toLowerCase();

  if (normalized === "dev" || normalized === "development") {
    return "https://ease.dev.uwm.com";
  }

  if (normalized === "stage" || normalized === "staging") {
    return "https://ease.stage.uwm.com";
  }

  return "https://ease.uwm.com";
}

/**
 * Builds EASE URLs when UWM includes obfuscated IDs.
 */
function buildEaseLinks(obfuscatedLenderDatabaseId, obfuscatedLoanRecordId, envName) {
  const lenderDbId = nullableString(obfuscatedLenderDatabaseId);
  const loanRecordId = nullableString(obfuscatedLoanRecordId);

  if (!lenderDbId || !loanRecordId) {
    return {
      loanInformationUrl: null,
      pricingUrl: null,
      conditionsUrl: null,
      ausUrl: null
    };
  }

  const baseUrl = getEaseBaseUrl(envName);

  return {
    loanInformationUrl:
      `${baseUrl}/Lending/Origination/Loan/` +
      `${encodeURIComponent(lenderDbId)}/${encodeURIComponent(loanRecordId)}` +
      "/LoanApplication#url=LoanInformation",
    pricingUrl:
      `${baseUrl}/Lending/Origination/Loan/` +
      `${encodeURIComponent(lenderDbId)}/${encodeURIComponent(loanRecordId)}` +
      "/LoanApplication#url=Pricing",
    conditionsUrl:
      `${baseUrl}/Lending/Origination/Loan/` +
      `${encodeURIComponent(lenderDbId)}/${encodeURIComponent(loanRecordId)}` +
      "/LoanApplication#url=GetConditions",
    ausUrl:
      `${baseUrl}/Lending/Origination/Loan/` +
      `${encodeURIComponent(lenderDbId)}/${encodeURIComponent(loanRecordId)}` +
      "/LoanApplication#url=OrderAUS"
  };
}

/**
 * Builds a compact processing summary used for logging and response metadata.
 */
function buildProcessingSummary(eventSummary, env) {
  const targetTransactionId = cleanString(env.TARGET_TRANSACTION_ID);
  const matchedTargetTransaction = matchesTargetTransaction(
    eventSummary.transactionId,
    targetTransactionId
  );

  return {
    matchedTargetTransaction,
    targetTransactionId: targetTransactionId || null,
    isCompleted: cleanString(eventSummary.loanStatus).toLowerCase() === "completed",
    hasLoanNumber: !!eventSummary.loanNumber,
    hasObfuscatedIds:
      !!eventSummary.obfuscatedLoanRecordId && !!eventSummary.obfuscatedLenderDatabaseId,
    easeLinks: buildEaseLinks(
      eventSummary.obfuscatedLenderDatabaseId,
      eventSummary.obfuscatedLoanRecordId,
      env.EASE_ENV
    )
  };
}

/**
 * Retrieves an OAuth token from Salesforce using client_credentials.
 * Multi-org-aware: if orgCreds is provided, uses those creds + tokenUrl;
 * otherwise falls back to the single env-configured creds (legacy/prod default).
 */
async function getSalesforceAccessToken(env, tokenUrlOverride, orgCreds) {
  const tokenUrl =
    (orgCreds?.token_url) ||
    tokenUrlOverride ||
    env.SALESFORCE_TOKEN_URL;
  const clientId = orgCreds?.client_id || env.SALESFORCE_CLIENT_ID;
  const clientSecret = orgCreds?.client_secret || env.SALESFORCE_CLIENT_SECRET;
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret
  }).toString();

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), env.SALESFORCE_TIMEOUT_MS);

  try {
    const response = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body,
      signal: controller.signal
    });

    const text = await response.text();
    let parsed = {};

    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }

    if (!response.ok || !parsed.access_token) {
      throw new Error(
        `Salesforce token request failed. HTTP ${response.status}. Body: ${text}`
      );
    }

    return {
      accessToken: parsed.access_token,
      instanceUrl: parsed.instance_url || env.SALESFORCE_API_BASE_URL
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Posts the normalized Loan Import notification to Salesforce.
 *
 * IMPORTANT:
 * This should NEVER throw outward in a way that changes the final
 * response to UWM from 200 to non-200 after the webhook itself was valid.
 */
async function syncSalesforceLoanImport({ eventSummary, processingSummary, env, correlationId }) {
  if (!env.SALESFORCE_SYNC_ENABLED) {
    return {
      attempted: false,
      success: false,
      message: "Salesforce sync disabled"
    };
  }

  if (!eventSummary?.transactionId) {
    return {
      attempted: false,
      success: false,
      message: "No transactionId available for Salesforce sync"
    };
  }

  if (!env.SALESFORCE_TOKEN_URL || !env.SALESFORCE_CLIENT_ID || !env.SALESFORCE_CLIENT_SECRET) {
    return {
      attempted: false,
      success: false,
      message: "Salesforce sync env vars are incomplete"
    };
  }

  // Multi-org routing: look up the originating SF org by transactionId.
  // Falls back to the env-configured org when no metadata is found
  // (e.g. legacy in-flight transactions started before this rollout).
  const originating = await lookupOriginatingSfOrg(eventSummary.transactionId, env);
  let routingMode = "env-fallback";
  let baseUrl = env.SALESFORCE_API_BASE_URL;
  let tokenUrl = env.SALESFORCE_TOKEN_URL;
  let orgCreds = null;

  if (originating?.instanceUrl) {
    routingMode = "ddb-origin";
    baseUrl = originating.instanceUrl;
    tokenUrl = `${originating.instanceUrl.replace(/\/$/, "")}/services/oauth2/token`;
  }

  // Per-org credential lookup. If a Secrets Manager entry exists for this orgId,
  // use those creds + their declared base/token URLs. Otherwise the request
  // falls through to env-var creds, which targets the legacy single-org config.
  if (originating?.orgId) {
    orgCreds = await getOrgSalesforceCreds(originating.orgId, env);
    if (orgCreds) {
      routingMode = "secrets-manager";
      if (orgCreds.base_url) baseUrl = orgCreds.base_url;
      if (orgCreds.token_url) tokenUrl = orgCreds.token_url;
    }
  }

  console.log("syncSalesforceLoanImport routing", {
    correlationId,
    transactionId: eventSummary.transactionId,
    routingMode,
    targetOrgId: originating?.orgId || null,
    targetBaseUrl: baseUrl,
    credsSource: orgCreds?.source || "env"
  });

  const token = await getSalesforceAccessToken(env, tokenUrl, orgCreds);

  const url =
    `${String(token.instanceUrl || baseUrl).replace(/\/$/, "")}` +
    `${env.SALESFORCE_SYNC_PATH}`;

  const payload = {
    transactionId: eventSummary.transactionId,
    loanNumber: eventSummary.loanNumber,
    loanStatus: eventSummary.loanStatus,
    message: eventSummary.message,
    obfuscatedLoanRecordId: eventSummary.obfuscatedLoanRecordId,
    obfuscatedLenderDatabaseId: eventSummary.obfuscatedLenderDatabaseId,
    logDateTime: eventSummary.logDateTime,
    easeLinks: processingSummary?.easeLinks || null,
    correlationId
  };

  async function doSync() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), env.SALESFORCE_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json"
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      const text = await response.text();
      let parsed = {};

      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = {};
      }

      return {
        attempted: true,
        success: response.ok,
        httpStatus: response.status,
        responseBody: parsed,
        rawBodyPreview: text ? text.slice(0, 1000) : ""
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  // Retry up to 3 times if record not found (timing race with Lead conversion)
  let result = await doSync();
  let attempts = 1;
  let retryDelays = [2000, 5000, 10000]; // 2s, 5s, 10s

  while (attempts < 4 &&
         (result.httpStatus === 200 || result.httpStatus === 404 || result.httpStatus === 503) &&
         result.responseBody?.success === false &&
         String(result.responseBody?.message || "").includes("No Opportunity or Lead found")) {
    const delay = retryDelays[attempts - 1];
    console.log(
      `[${correlationId}] SF sync failed (${result.httpStatus}) — retrying in ${delay}ms (attempt ${attempts}/3, Lead may still be committing)`
    );
    await new Promise(resolve => setTimeout(resolve, delay));
    result = await doSync();
    attempts++;
  }

  if (attempts > 1) {
    result.retriedAttempts = attempts;
  }

  return result;
}

export const handler = async (event) => {
  const env = {
    // Security
    WEBHOOK_API_KEY: process.env.WEBHOOK_API_KEY || "",
    REQUIRE_API_KEY: toBool(process.env.REQUIRE_API_KEY, true),
    API_KEY_HEADER_NAME: cleanString(process.env.API_KEY_HEADER_NAME || "X-API-KEY").toLowerCase(),

    // Envelope / content validation
    EXPECT_JSON_CONTENT_TYPE: toBool(process.env.EXPECT_JSON_CONTENT_TYPE, true),
    REQUIRE_CLOUDEVENTS: toBool(process.env.REQUIRE_CLOUDEVENTS, false),
    EXPECT_CLOUDEVENT_TYPE: process.env.EXPECT_CLOUDEVENT_TYPE || "",
    MAX_BODY_BYTES: toNumber(process.env.MAX_BODY_BYTES, 262144),

    // Loan Import notification field validation
    REQUIRE_TRANSACTION_ID: toBool(process.env.REQUIRE_TRANSACTION_ID, true),
    REQUIRE_LOAN_STATUS: toBool(process.env.REQUIRE_LOAN_STATUS, true),
    REQUIRE_MESSAGE: toBool(process.env.REQUIRE_MESSAGE, true),
    REQUIRE_LOG_DATE_TIME: toBool(process.env.REQUIRE_LOG_DATE_TIME, true),

    // Optional transaction tracking
    TARGET_TRANSACTION_ID: process.env.TARGET_TRANSACTION_ID || "",

    // EASE URL generation
    EASE_ENV: process.env.EASE_ENV || process.env.STAGE_NAME || "stage",

    // CORS / response behavior
    ALLOWED_ORIGIN: process.env.ALLOWED_ORIGIN || process.env.ALLOWED_ORIGINS || "*",
    ALLOWED_HEADERS:
      process.env.ALLOWED_HEADERS ||
      "Content-Type,Authorization,correlationid,correlation-id,X-API-KEY",
    ALLOWED_METHODS: process.env.ALLOWED_METHODS || "POST,OPTIONS",

    // Logging
    LOG_REQUEST_HEADERS: toBool(process.env.LOG_REQUEST_HEADERS, true),
    LOG_REQUEST_BODY: toBool(process.env.LOG_REQUEST_BODY, false),
    MAX_LOG_BODY_CHARS: toNumber(process.env.MAX_LOG_BODY_CHARS, 2000),

    // Metadata
    WEBHOOK_NAME: process.env.WEBHOOK_NAME || "uwm-loan-import",
    STAGE_NAME: process.env.STAGE_NAME || "stage",

    // Salesforce sync
    SALESFORCE_SYNC_ENABLED: toBool(process.env.SALESFORCE_SYNC_ENABLED, false),
    SALESFORCE_TOKEN_URL: process.env.SALESFORCE_TOKEN_URL || "",
    SALESFORCE_CLIENT_ID: process.env.SALESFORCE_CLIENT_ID || "",
    SALESFORCE_CLIENT_SECRET: process.env.SALESFORCE_CLIENT_SECRET || "",
    SALESFORCE_API_BASE_URL: process.env.SALESFORCE_API_BASE_URL || "",
    SALESFORCE_SYNC_PATH: process.env.SALESFORCE_SYNC_PATH || "/services/apexrest/uwm/loan-import-sync",
    SALESFORCE_TIMEOUT_MS: toNumber(process.env.SALESFORCE_TIMEOUT_MS, 15000),

    // Multi-org webhook routing — DDB lookup of originating SF org by transactionId.
    // When set, the webhook queries this table's transactionId GSI and syncs back
    // to the SF instanceUrl recorded by the orchestrator for that transaction.
    LOAN_METADATA_TABLE_NAME: process.env.LOAN_METADATA_TABLE_NAME || "",
    LOAN_METADATA_TXN_INDEX: process.env.LOAN_METADATA_TXN_INDEX || "transactionId-index",

    // Per-org credentials — Secrets Manager entry pattern for orgId-keyed creds.
    // {orgId} is replaced at runtime; secret payload must be JSON with
    // client_id, client_secret, token_url, base_url.
    ORG_CREDS_SECRET_TEMPLATE: process.env.ORG_CREDS_SECRET_TEMPLATE || "salesforce/{orgId}/outbound"
  };

  const method = getRequestMethod(event);
  const path = getRequestPath(event);
  const headers = normalizeHeaders(event?.headers || {});

  const requestId = event?.requestContext?.requestId || `req-${Date.now()}`;
  const correlationId = headers["correlationid"] || headers["correlation-id"] || requestId;

  // Handle CORS preflight quickly.
  if (method === "OPTIONS") {
    return {
      statusCode: 204,
      headers: {
        "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN,
        "Access-Control-Allow-Headers": env.ALLOWED_HEADERS,
        "Access-Control-Allow-Methods": env.ALLOWED_METHODS
      },
      body: ""
    };
  }

  // Only POST is allowed for the webhook receiver.
  if (method !== "POST") {
    console.warn(
      JSON.stringify({
        eventName: "webhook_method_not_allowed",
        webhookName: env.WEBHOOK_NAME,
        stageName: env.STAGE_NAME,
        requestId,
        correlationId,
        method,
        path
      })
    );

    return jsonResponse(
      405,
      {
        success: false,
        message: "Method Not Allowed",
        correlationId
      },
      env
    );
  }

  // Validate JSON-ish content types.
  const contentType = cleanString(headers["content-type"]).toLowerCase();

  if (env.EXPECT_JSON_CONTENT_TYPE && !isJsonishContentType(contentType)) {
    console.warn(
      JSON.stringify({
        eventName: "webhook_invalid_content_type",
        webhookName: env.WEBHOOK_NAME,
        stageName: env.STAGE_NAME,
        requestId,
        correlationId,
        method,
        path,
        contentType
      })
    );

    return jsonResponse(
      415,
      {
        success: false,
        message: "Unsupported Media Type. Expected JSON payload.",
        correlationId
      },
      env
    );
  }

  // Validate API key in constant time.
  const providedApiKey = cleanString(headers[env.API_KEY_HEADER_NAME]);

  if (env.REQUIRE_API_KEY) {
    if (!env.WEBHOOK_API_KEY) {
      console.error(
        JSON.stringify({
          eventName: "webhook_server_misconfigured_missing_api_key",
          webhookName: env.WEBHOOK_NAME,
          stageName: env.STAGE_NAME,
          requestId,
          correlationId,
          method,
          path
        })
      );

      return jsonResponse(
        500,
        {
          success: false,
          message: "Server misconfiguration",
          correlationId
        },
        env
      );
    }

    if (!secureEquals(providedApiKey, env.WEBHOOK_API_KEY)) {
      console.warn(
        JSON.stringify({
          eventName: "webhook_unauthorized",
          webhookName: env.WEBHOOK_NAME,
          stageName: env.STAGE_NAME,
          requestId,
          correlationId,
          method,
          path,
          providedApiKeyMasked: maskSecret(providedApiKey),
          expectedApiKeyMasked: maskSecret(env.WEBHOOK_API_KEY)
        })
      );

      return jsonResponse(
        401,
        {
          success: false,
          message: "Unauthorized",
          correlationId
        },
        env
      );
    }
  }

  // Read and size-check the raw request body.
  const rawBody = getRawBody(event);
  const rawBodyBytes = Buffer.byteLength(rawBody || "", "utf8");

  if (rawBodyBytes > env.MAX_BODY_BYTES) {
    console.warn(
      JSON.stringify({
        eventName: "webhook_payload_too_large",
        webhookName: env.WEBHOOK_NAME,
        stageName: env.STAGE_NAME,
        requestId,
        correlationId,
        method,
        path,
        rawBodyBytes,
        maxAllowedBytes: env.MAX_BODY_BYTES
      })
    );

    return jsonResponse(
      413,
      {
        success: false,
        message: "Payload too large",
        correlationId
      },
      env
    );
  }

  // Parse the inbound JSON safely.
  let payload = {};

  try {
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch (error) {
    console.error(
      JSON.stringify({
        eventName: "webhook_invalid_json",
        webhookName: env.WEBHOOK_NAME,
        stageName: env.STAGE_NAME,
        requestId,
        correlationId,
        method,
        path,
        error: error.message,
        rawBodyPreview: truncateForLog(rawBody, env.MAX_LOG_BODY_CHARS)
      })
    );

    return jsonResponse(
      400,
      {
        success: false,
        message: "Invalid JSON body",
        correlationId
      },
      env
    );
  }

  // Unwrap CloudEvents envelopes when present.
  const unwrapped = unwrapLoanImportNotification(payload, env);

  if (unwrapped.error) {
    console.warn(
      JSON.stringify({
        eventName: "webhook_invalid_envelope",
        webhookName: env.WEBHOOK_NAME,
        stageName: env.STAGE_NAME,
        requestId,
        correlationId,
        method,
        path,
        validationError: unwrapped.error,
        cloudEventType: unwrapped.cloudEvent?.type || null,
        cloudEventId: unwrapped.cloudEvent?.id || null,
        rawBodyPreview: truncateForLog(rawBody, env.MAX_LOG_BODY_CHARS)
      })
    );

    return jsonResponse(
      400,
      {
        success: false,
        message: unwrapped.error,
        correlationId
      },
      env
    );
  }

  // Validate the actual Loan Import notification object.
  const payloadValidationError = validateLoanImportPayload(unwrapped.notification, env);

  if (payloadValidationError) {
    console.warn(
      JSON.stringify({
        eventName: "webhook_invalid_payload_shape",
        webhookName: env.WEBHOOK_NAME,
        stageName: env.STAGE_NAME,
        requestId,
        correlationId,
        method,
        path,
        validationError: payloadValidationError,
        cloudEventType: unwrapped.cloudEvent?.type || null,
        cloudEventId: unwrapped.cloudEvent?.id || null,
        rawBodyPreview: truncateForLog(rawBody, env.MAX_LOG_BODY_CHARS)
      })
    );

    return jsonResponse(
      400,
      {
        success: false,
        message: payloadValidationError,
        correlationId
      },
      env
    );
  }

  // Extract the canonical fields now that the payload is known-good.
  const eventSummary = extractEventSummary(unwrapped.notification);
  const processingSummary = buildProcessingSummary(eventSummary, env);

  // IMPORTANT:
  // Attempt Salesforce sync AFTER the webhook is validated,
  // but NEVER let sync failure turn this into a non-200 response to UWM.
  let salesforceSync = {
    attempted: false,
    success: false,
    message: "Not attempted"
  };

  try {
    salesforceSync = await syncSalesforceLoanImport({
      eventSummary,
      processingSummary,
      env,
      correlationId
    });
  } catch (error) {
    salesforceSync = {
      attempted: true,
      success: false,
      message: error?.message || "Unknown Salesforce sync error"
    };
  }

  // Backfill loanNumber to DDB so downstream webhooks (conditions,
  // date-tracking, loan-export) can look up the originating SF org.
  if (eventSummary?.loanNumber && eventSummary?.transactionId) {
    backfillLoanNumber({
      transactionId: eventSummary.transactionId,
      loanNumber: eventSummary.loanNumber,
      env,
      correlationId
    }).catch(() => {}); // fire-and-forget; never block the 200 response
  }

  // Build a structured CloudWatch log.
  const logPayload = {
    eventName: "uwm_loan_import_webhook_received",
    webhookName: env.WEBHOOK_NAME,
    stageName: env.STAGE_NAME,
    requestId,
    correlationId,
    method,
    path,
    contentType,
    sourceIp: event?.requestContext?.http?.sourceIp || null,
    userAgent: headers["user-agent"] || null,
    rawBodyBytes,
    cloudEvent: unwrapped.cloudEvent,
    eventSummary,
    processingSummary,
    salesforceSync
  };

  if (env.LOG_REQUEST_HEADERS) {
    logPayload.headers = sanitizeHeadersForLog(headers, env.API_KEY_HEADER_NAME);
  }

  if (env.LOG_REQUEST_BODY) {
    logPayload.rawPayload = payload;
    logPayload.notificationPayload = unwrapped.notification;
  }

  if (processingSummary.matchedTargetTransaction) {
    logPayload.alert = {
      message: "Target Loan Import transaction matched",
      targetTransactionId: env.TARGET_TRANSACTION_ID,
      loanNumber: eventSummary.loanNumber,
      loanStatus: eventSummary.loanStatus
    };
  }

  console.log(JSON.stringify(logPayload));

  // Return 200 quickly after validated receipt.
  // Salesforce sync result is included only for your own debugging.
  return jsonResponse(
    200,
    {
      success: true,
      message: "Webhook received",
      correlationId,
      webhookName: env.WEBHOOK_NAME,
      stageName: env.STAGE_NAME,
      transactionId: eventSummary.transactionId,
      matchedTargetTransaction: processingSummary.matchedTargetTransaction,
      loanNumber: eventSummary.loanNumber,
      loanStatus: eventSummary.loanStatus,
      obfuscatedLoanRecordId: eventSummary.obfuscatedLoanRecordId,
      obfuscatedLenderDatabaseId: eventSummary.obfuscatedLenderDatabaseId,
      easeLinks: processingSummary.easeLinks,
      cloudEventType: unwrapped.cloudEvent?.type || null,
      cloudEventId: unwrapped.cloudEvent?.id || null,
      salesforceSyncAttempted: salesforceSync.attempted,
      salesforceSyncSuccess: salesforceSync.success
    },
    env
  );
};