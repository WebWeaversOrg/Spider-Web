'use strict';

/**
 * UWM Loan Import Orchestrator - prod-safe rewrite (patched)
 *
 * Patch notes:
 * ------------
 * - Fixed: transactionId extraction from worker response (was only looking
 *   inside normalizedResponse, but worker returns it as a sibling field)
 * - Fixed: "AWS response did not include a usable transaction identifier"
 *   error when UWM returns success without a synchronous loan number
 * - Added: loanNumberPendingWebhook flag when import succeeds but UWM
 *   delivers the loan number asynchronously via webhook
 * - Added: transactionId is now surfaced in the orchestrator response
 *   as a fallback identifier for Salesforce
 */

const crypto = require('crypto');
const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');
const {
  SecretsManagerClient,
  GetSecretValueCommand
} = require('@aws-sdk/client-secrets-manager');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DynamoDBDocumentClient,
  PutCommand
} = require('@aws-sdk/lib-dynamodb');

/* -------------------------------------------------------------------------- */
/* Shared AWS clients                                                         */
/* -------------------------------------------------------------------------- */

const lambdaClient = new LambdaClient({});
const secretsClient = new SecretsManagerClient({});
const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);

const secretCache = new Map();

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

const DEFAULT_ALLOWED_ORIGIN = '*';
const DEFAULT_ALLOWED_HEADERS =
  'Content-Type,Authorization,correlationid,correlation-id';
const DEFAULT_ALLOWED_METHODS = 'POST,OPTIONS';

const UWM_ENV_STAGE = 'stage';
const UWM_ENV_PROD = 'prod';

const OAUTH_SCOPE_BY_ENV = {
  [UWM_ENV_STAGE]: 'https://api.uwm.com/loanorigination-stg',
  [UWM_ENV_PROD]: 'https://api.uwm.com/loanorigination'
};

const IMPORT_HOSTS_BY_ENV = {
  [UWM_ENV_STAGE]: ['stg.api.uwm.com', 'api.uwm.com'],
  [UWM_ENV_PROD]: ['api.uwm.com']
};

const DEFAULT_UWM_ENV = UWM_ENV_PROD;
const DEFAULT_UWM_TOKEN_URL = 'https://sso.uwm.com/adfs/oauth2/token';
const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;

const LOAN_ORIGINATOR_TYPE_BROKER = 'Broker';
const LOAN_ORIGINATOR_TYPE_CORRESPONDENT = 'Correspondent';
const LOAN_ORIGINATOR_TYPE_LENDER = 'Lender';
const LOAN_ORIGINATOR_TYPE_OTHER = 'Other';

const DEFAULT_NON_BROKER_LOAN_ORIGINATOR_TYPE =
  LOAN_ORIGINATOR_TYPE_CORRESPONDENT;

const CORRESPONDENT_REASON_WAREHOUSE_LINE_PRODUCT_TYPE_NOT_ALLOWED =
  'WarehouseLineProductTypeNotAllowed';

const ALLOWED_LOAN_ORIGINATOR_TYPES = new Set([
  LOAN_ORIGINATOR_TYPE_BROKER,
  LOAN_ORIGINATOR_TYPE_CORRESPONDENT,
  LOAN_ORIGINATOR_TYPE_LENDER,
  LOAN_ORIGINATOR_TYPE_OTHER
]);

const ALLOWED_CORRESPONDENT_REASONS = new Set([
  'BranchNotCorrespondent',
  'CorrespondentNotFHAApproved',
  'NotLicensedInPropertyType',
  'TransitioningToCorrespondent',
  'WarehouseLineProductTypeNotAllowed',
  'WarehouseLineMaxedOut'
]);

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Resolve the response Access-Control-Allow-Origin from a (possibly
 * comma-separated) ALLOWED_ORIGIN env var. Echoes the request Origin header
 * if it matches the list; falls back to the first allowed origin.
 *
 * Multi-origin support added 2026-04-30 to allow sandbox Lightning origins
 * (devsandbox + qatesting) alongside prod.
 */
function resolveAllowedOriginHeader(event) {
  const raw = (process.env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN).trim();
  if (raw === '*') return '*';

  const list = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  if (list.length === 0) return DEFAULT_ALLOWED_ORIGIN;
  if (list.includes('*')) return '*';

  const headers = event?.headers || {};
  const reqOrigin = headers.origin || headers.Origin || headers.ORIGIN || null;
  if (reqOrigin && list.includes(reqOrigin)) return reqOrigin;

  return list[0];
}

function jsonResponse(statusCode, payload, event = null) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': resolveAllowedOriginHeader(event),
      'Access-Control-Allow-Headers': process.env.ALLOWED_HEADERS || DEFAULT_ALLOWED_HEADERS,
      'Access-Control-Allow-Methods': process.env.ALLOWED_METHODS || DEFAULT_ALLOWED_METHODS,
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
      Expires: '0',
      'X-Content-Type-Options': 'nosniff'
    },
    body: JSON.stringify(payload, null, 2)
  };
}

function createError(statusCode, message, code, details = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code || 'APP_ERROR';
  error.details = details;
  return error;
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const wanted = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === wanted) return value;
  }
  return undefined;
}

function getCorrelationId(event) {
  const headers = event?.headers || {};
  return getHeader(headers, 'correlationid') || getHeader(headers, 'correlation-id') || `loan-import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function coerceBoolean(value, defaultValue = false) {
  if (value === true || value === 'true' || value === 'TRUE' || value === '1' || value === 1) return true;
  if (value === false || value === 'false' || value === 'FALSE' || value === '0' || value === 0) return false;
  return defaultValue;
}

function coerceInteger(value, defaultValue) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : defaultValue;
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function trimString(value) {
  return typeof value === 'string' ? value.trim() : value;
}

function clipText(value, maxLength = 500) {
  const text = String(value || '');
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}...[truncated]`;
}

function parseJsonString(value) {
  try { return JSON.parse(value); }
  catch (error) { throw createError(400, 'Request body is not valid JSON.', 'INVALID_JSON'); }
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function normalizeUwmEnv(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if ([UWM_ENV_STAGE, 'stg', 'staging'].includes(normalized)) return UWM_ENV_STAGE;
  if ([UWM_ENV_PROD, 'production'].includes(normalized)) return UWM_ENV_PROD;
  throw createError(500, `Unsupported UWM_ENV '${value}'.`, 'INVALID_UWM_ENV', { provided: value });
}

function getExpectedOauthScope(uwmEnv) {
  const scope = OAUTH_SCOPE_BY_ENV[uwmEnv];
  if (!scope) throw createError(500, `No OAuth scope for UWM_ENV '${uwmEnv}'.`, 'MISSING_EXPECTED_SCOPE', { uwmEnv });
  return scope;
}

function validateHttpsUrl(value, envName, allowedHosts) {
  if (!hasText(value)) throw createError(500, `Missing: ${envName}`, 'MISSING_ENVIRONMENT_VARIABLE', { envName });
  let parsed;
  try { parsed = new URL(String(value)); } catch (e) { throw createError(500, `${envName} is not a valid URL.`, 'INVALID_URL', { envName, value }); }
  if (parsed.protocol !== 'https:') throw createError(500, `${envName} must use https.`, 'INVALID_URL_PROTOCOL', { envName, value });
  if (Array.isArray(allowedHosts) && allowedHosts.length > 0 && !allowedHosts.includes(parsed.host)) {
    throw createError(500, `${envName} host '${parsed.host}' not allowed.`, 'INVALID_URL_HOST', { envName, value, allowedHosts });
  }
  return parsed.toString();
}

function fingerprintText(value, length = 12) {
  return hasText(value) ? sha256(value).slice(0, length) : null;
}

function firstNonEmpty(values, fallback = null) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '' && !(typeof value === 'string' && value.trim() === '')) return value;
  }
  return fallback;
}

function digitsOnly(value) { return String(value || '').replace(/\D+/g, ''); }

function canonicalizeEnumToken(value) { return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]/g, ''); }

function collapseLoanPurpose(value) {
  return String(value || '').trim().toLowerCase().replace(/&/g, ' and ').replace(/[\/_-]/g, ' ').replace(/\s+/g, ' ').trim();
}

function isHelocSelection(value) {
  const collapsed = collapseLoanPurpose(value);
  return Boolean(collapsed && collapsed.includes('heloc'));
}

function normalizeLoanOriginatorType(value) {
  const token = canonicalizeEnumToken(value);
  if (!token) return null;
  if (token === 'broker') return LOAN_ORIGINATOR_TYPE_BROKER;
  if (token === 'correspondent') return LOAN_ORIGINATOR_TYPE_CORRESPONDENT;
  if (token === 'lender') return LOAN_ORIGINATOR_TYPE_LENDER;
  if (token === 'other') return LOAN_ORIGINATOR_TYPE_OTHER;
  return null;
}

function normalizeCorrespondentReason(value) {
  const token = canonicalizeEnumToken(value);
  if (!token) return null;
  const aliasMap = new Map([
    ['branchnotcorrespondent', 'BranchNotCorrespondent'],
    ['correspondentnotfhaapproved', 'CorrespondentNotFHAApproved'],
    ['notlicensedinpropertytype', 'NotLicensedInPropertyType'],
    ['transitioningtocorrespondent', 'TransitioningToCorrespondent'],
    ['warehouselineproducttypenotallowed', 'WarehouseLineProductTypeNotAllowed'],
    ['warehouselinemaxedout', 'WarehouseLineMaxedOut'],
    ['thewarehousedoesnotallowthistypeofproduct', 'WarehouseLineProductTypeNotAllowed']
  ]);
  return aliasMap.get(token) || null;
}

function getPath(source, path) {
  if (!source || typeof source !== 'object') return undefined;
  const parts = String(path).split('.');
  let current = source;
  for (const part of parts) {
    if (current == null || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function pick(source, aliases, fallback = null) {
  for (const alias of aliases) {
    const value = alias.includes('.') ? getPath(source, alias) : source?.[alias];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return fallback;
}

/* -------------------------------------------------------------------------- */
/* Event parsing                                                              */
/* -------------------------------------------------------------------------- */

function parseEvent(event, config) {
  if (!event) return {};
  if (typeof event.body === 'string') {
    const rawBody = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    if (Buffer.byteLength(rawBody, 'utf8') > config.maxRequestBytes) throw createError(413, `Request body exceeds ${config.maxRequestBytes} byte limit.`, 'REQUEST_TOO_LARGE');
    if (!rawBody.trim()) return {};
    return parseJsonString(rawBody);
  }
  if (event.body && typeof event.body === 'object') return event.body;
  const serialized = JSON.stringify(event);
  if (Buffer.byteLength(serialized, 'utf8') > config.maxRequestBytes) throw createError(413, `Request body exceeds ${config.maxRequestBytes} byte limit.`, 'REQUEST_TOO_LARGE');
  return event;
}

/* -------------------------------------------------------------------------- */
/* Config                                                                     */
/* -------------------------------------------------------------------------- */

function getConfig() {
  const uwmEnv = normalizeUwmEnv(process.env.UWM_ENV || DEFAULT_UWM_ENV);
  const expectedOauthScope = getExpectedOauthScope(uwmEnv);
  const explicitOauthScope = trimString(process.env.UWM_OAUTH_SCOPE) || null;
  const legacyOauthTokenAlias = trimString(process.env.UWM_OAUTH_TOKEN) || null;
  const oauthScope = explicitOauthScope || legacyOauthTokenAlias || expectedOauthScope;
  const configuredTokenUrl = trimString(process.env.UWM_TOKEN_URL) || null;
  const tokenUrl = configuredTokenUrl ? validateHttpsUrl(configuredTokenUrl, 'UWM_TOKEN_URL', ['sso.uwm.com']) : DEFAULT_UWM_TOKEN_URL;
  const configuredImportUrl = trimString(process.env.UWM_LOAN_IMPORT_URL) || null;
  const loanImportUrl = configuredImportUrl ? validateHttpsUrl(configuredImportUrl, 'UWM_LOAN_IMPORT_URL', IMPORT_HOSTS_BY_ENV[uwmEnv]) : null;

  return {
    uwmEnv, expectedOauthScope, oauthScope, tokenUrl, loanImportUrl,
    mismoGeneratorFunctionName: trimString(process.env.MISMO_GENERATOR_FUNCTION_NAME || process.env.MISMO_GENERATOR_FUNCTION) || null,
    loanImportFunctionName: trimString(process.env.LOAN_IMPORT_FUNCTION_NAME || process.env.LOAN_IMPORT_FUNCTION) || null,
    secretRef: trimString(process.env.UWM_LOAN_ORIGINATION_SECRET_ARN || process.env.UWM_LOAN_ORIGINATION_SECRET || process.env.SECRET_NAME) || null,
    defaultAuthUserKey: trimString(process.env.DEFAULT_UWM_AUTH_USER_KEY) || null,
    strictValidation: coerceBoolean(process.env.STRICT_VALIDATION, true),
    allowBrokerOverride: coerceBoolean(process.env.ALLOW_BROKER_OVERRIDE, false),
    includeNormalizedInResponse: coerceBoolean(process.env.RESPONSE_INCLUDE_NORMALIZED, true),
    persistImportMetadata: coerceBoolean(process.env.PERSIST_IMPORT_METADATA, true),
    loanMetadataTableName: trimString(process.env.LOAN_METADATA_TABLE_NAME) || null,
    maxRequestBytes: coerceInteger(process.env.MAX_REQUEST_BYTES, DEFAULT_MAX_REQUEST_BYTES),
    upstreamTimeoutMs: coerceInteger(process.env.UPSTREAM_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    legacyOauthTokenAliasDetected: Boolean(legacyOauthTokenAlias),
    explicitOauthScopeConfigured: Boolean(explicitOauthScope)
  };
}

function validateConfig(config, action) {
  const missing = [];
  if (!config.mismoGeneratorFunctionName) missing.push('MISMO_GENERATOR_FUNCTION_NAME');
  if (!config.loanImportFunctionName && action === 'import' && !config.loanImportUrl) missing.push('LOAN_IMPORT_FUNCTION_NAME or UWM_LOAN_IMPORT_URL');
  if (!config.loanImportFunctionName && ['import', 'dryrun'].includes(action) && !config.secretRef) missing.push('UWM_LOAN_ORIGINATION_SECRET_ARN or UWM_LOAN_ORIGINATION_SECRET');
  if (missing.length > 0) throw createError(500, `Missing: ${missing.join(', ')}`, 'MISSING_ENVIRONMENT_VARIABLES', { missing });
  if (config.oauthScope !== config.expectedOauthScope) throw createError(500, `UWM_OAUTH_SCOPE mismatch for '${config.uwmEnv}'.`, 'INVALID_OAUTH_SCOPE_FOR_ENV', { uwmEnv: config.uwmEnv, expectedOauthScope: config.expectedOauthScope, actualOauthScope: config.oauthScope });
}

/* -------------------------------------------------------------------------- */
/* Import-routing normalization                                               */
/* -------------------------------------------------------------------------- */

function resolveImportRouting(request, payload) {
  const explicitLoanOriginatorType = pick(request, ['loanOriginatorType', 'LoanOriginatorType']) || pick(payload, ['loanOriginatorType', 'LoanOriginatorType', 'import.loanOriginatorType']);
  const explicitCorrespondentReason = pick(request, ['correspondentReason', 'CorrespondentReason', 'correspondentReasonType', 'CorrespondentReasonType', 'brokerReason']) || pick(payload, ['correspondentReason', 'CorrespondentReason', 'correspondentReasonType', 'CorrespondentReasonType', 'loan.correspondentReason', 'loan.correspondentReasonType', 'import.correspondentReason', 'import.correspondentReasonType']);
  const rawPurposeSelection = firstNonEmpty([pick(payload, ['loan.sourceLoanPurposeSelection', 'loan.rawLoanPurposeSelection', 'sourceLoanPurposeSelection', 'rawLoanPurposeSelection', 'Loan_Req_Type__c', 'LoanPurpose__c', 'Loan_Purpose__c', 'Purpose__c']), pick(request, ['loan.sourceLoanPurposeSelection', 'loan.rawLoanPurposeSelection'])]);
  const explicitHelocFlag = coerceBoolean(firstNonEmpty([pick(request, ['isHelocSelection', 'loan.isHelocSelection']), pick(payload, ['isHelocSelection', 'loan.isHelocSelection', 'import.isHelocSelection'])]), false);
  const inferredHeloc = explicitHelocFlag || isHelocSelection(rawPurposeSelection);

  let loanOriginatorType = normalizeLoanOriginatorType(explicitLoanOriginatorType) || null;
  let correspondentReason = normalizeCorrespondentReason(explicitCorrespondentReason) || null;

  if (!loanOriginatorType && inferredHeloc) loanOriginatorType = LOAN_ORIGINATOR_TYPE_BROKER;
  if (!correspondentReason && inferredHeloc) correspondentReason = CORRESPONDENT_REASON_WAREHOUSE_LINE_PRODUCT_TYPE_NOT_ALLOWED;
  if (!loanOriginatorType) loanOriginatorType = DEFAULT_NON_BROKER_LOAN_ORIGINATOR_TYPE;
  // correspondentReason is required for Correspondent; null is correct for non-HELOC Broker per UWM V3 docs.
  // HELOC keeps WarehouseLineProductTypeNotAllowed (set at line 366) — needed in MISMO XML for Correspondent entities.
  if (loanOriginatorType === LOAN_ORIGINATOR_TYPE_CORRESPONDENT && !correspondentReason) {
    correspondentReason = 'BranchNotCorrespondent';
  } else if (loanOriginatorType !== LOAN_ORIGINATOR_TYPE_CORRESPONDENT && !inferredHeloc) {
    correspondentReason = null;
  }

  return { rawPurposeSelection: rawPurposeSelection || null, isHelocSelection: inferredHeloc, explicitHelocFlag, loanOriginatorType, correspondentReason };
}

function buildMismoGeneratorPayload(payload, routing) {
  const generatorPayload = payload && typeof payload === 'object' ? { ...payload } : {};
  generatorPayload.loanOriginatorType = routing.loanOriginatorType;
  if (routing.correspondentReason) {
    generatorPayload.correspondentReason = routing.correspondentReason;
    generatorPayload.correspondentReasonType = routing.correspondentReason;
  } else {
    delete generatorPayload.correspondentReason;
    delete generatorPayload.correspondentReasonType;
  }
  generatorPayload.isHelocSelection = routing.isHelocSelection;
  if (routing.rawPurposeSelection && !hasText(generatorPayload.sourceLoanPurposeSelection)) {
    generatorPayload.sourceLoanPurposeSelection = routing.rawPurposeSelection;
  }
  if (generatorPayload.loan && typeof generatorPayload.loan === 'object') {
    generatorPayload.loan = { ...generatorPayload.loan, isHelocSelection: routing.isHelocSelection, sourceLoanPurposeSelection: generatorPayload.loan.sourceLoanPurposeSelection || routing.rawPurposeSelection };
    if (routing.correspondentReason) {
      generatorPayload.loan.correspondentReason = routing.correspondentReason;
      generatorPayload.loan.correspondentReasonType = routing.correspondentReason;
    }
  }
  return generatorPayload;
}

/* -------------------------------------------------------------------------- */
/* HTTP helpers                                                               */
/* -------------------------------------------------------------------------- */

async function readResponseBody(response) {
  const text = await response.text();
  const contentType = response.headers.get('content-type') || '';
  if (contentType.toLowerCase().includes('application/json')) {
    try { return { text, json: JSON.parse(text), contentType }; } catch (e) { return { text, json: null, contentType }; }
  }
  return { text, json: null, contentType };
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') throw createError(504, 'Upstream request timed out.', 'UPSTREAM_TIMEOUT', { url, timeoutMs });
    throw createError(502, 'Upstream request failed.', 'UPSTREAM_REQUEST_FAILED', { url, message: error?.message });
  } finally { clearTimeout(timer); }
}

/* -------------------------------------------------------------------------- */
/* Secrets Manager helpers                                                    */
/* -------------------------------------------------------------------------- */

async function getSecretJson(secretRef) {
  if (secretCache.has(secretRef)) return secretCache.get(secretRef);
  const response = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretRef }));
  const secretString = response?.SecretString;
  if (!hasText(secretString)) throw createError(500, 'Configured secret is empty.', 'EMPTY_SECRET', { secretRef });
  let parsed;
  try { parsed = JSON.parse(secretString); } catch (e) { throw createError(500, 'Configured secret is not valid JSON.', 'INVALID_SECRET_JSON', { secretRef }); }
  secretCache.set(secretRef, parsed);
  return parsed;
}

/* -------------------------------------------------------------------------- */
/* Lambda invocations                                                         */
/* -------------------------------------------------------------------------- */

async function invokeMismoGenerator(action, requestPayload, correlationId, config) {
  const invokePayload = { action, payload: requestPayload, includeXml: action === 'buildxml', includeNormalized: config.includeNormalizedInResponse };
  const command = new InvokeCommand({ FunctionName: config.mismoGeneratorFunctionName, InvocationType: 'RequestResponse', Payload: Buffer.from(JSON.stringify(invokePayload), 'utf8') });
  const response = await lambdaClient.send(command);
  const rawPayload = response?.Payload ? Buffer.from(response.Payload).toString('utf8') : '{}';
  let outer;
  try { outer = JSON.parse(rawPayload); } catch (e) { throw createError(502, 'MISMO generator returned invalid JSON.', 'MISMO_INVALID_RESPONSE', { rawPayload: clipText(rawPayload, 1000) }); }
  if (response?.FunctionError) throw createError(502, 'MISMO generator Lambda function error.', 'MISMO_FUNCTION_ERROR', { functionError: response.FunctionError, response: outer });
  const statusCode = outer?.statusCode;
  let innerBody = outer?.body;
  if (typeof innerBody === 'string') { try { innerBody = JSON.parse(innerBody); } catch (e) { throw createError(502, 'MISMO generator returned non-JSON body.', 'MISMO_INVALID_BODY', { statusCode, bodyPreview: clipText(innerBody, 1000) }); } }
  if (!Number.isInteger(statusCode) || !innerBody || typeof innerBody !== 'object') throw createError(502, 'MISMO generator response shape unexpected.', 'MISMO_BAD_SHAPE', { response: outer });
  if (statusCode >= 400) throw createError(statusCode, innerBody?.message || 'MISMO generator error.', innerBody?.code || 'MISMO_REQUEST_FAILED', { correlationId, mismoResponse: innerBody });
  return innerBody;
}

async function invokeLoanImportWorker(action, requestPayload, correlationId, config) {
  if (!config.loanImportFunctionName) throw createError(500, 'LOAN_IMPORT_FUNCTION_NAME required.', 'LOAN_IMPORT_WORKER_NOT_CONFIGURED');
  const invokePayload = { action, ...requestPayload };
  const command = new InvokeCommand({ FunctionName: config.loanImportFunctionName, InvocationType: 'RequestResponse', Payload: Buffer.from(JSON.stringify(invokePayload), 'utf8') });
  const response = await lambdaClient.send(command);
  const rawPayload = response?.Payload ? Buffer.from(response.Payload).toString('utf8') : '{}';
  let outer;
  try { outer = JSON.parse(rawPayload); } catch (e) { throw createError(502, 'Loan-import worker returned invalid JSON.', 'LOAN_IMPORT_WORKER_INVALID_RESPONSE', { rawPayload: clipText(rawPayload, 1000) }); }
  if (response?.FunctionError) throw createError(502, 'Loan-import worker Lambda function error.', 'LOAN_IMPORT_WORKER_FUNCTION_ERROR', { functionError: response.FunctionError, response: outer });
  const statusCode = outer?.statusCode;
  let innerBody = outer?.body;
  if (typeof innerBody === 'string') { try { innerBody = JSON.parse(innerBody); } catch (e) { throw createError(502, 'Loan-import worker returned non-JSON body.', 'LOAN_IMPORT_WORKER_INVALID_BODY', { statusCode, bodyPreview: clipText(innerBody, 1000) }); } }
  if (!Number.isInteger(statusCode) || !innerBody || typeof innerBody !== 'object') throw createError(502, 'Loan-import worker response shape unexpected.', 'LOAN_IMPORT_WORKER_BAD_SHAPE', { response: outer });
  return { statusCode, body: innerBody };
}

/* -------------------------------------------------------------------------- */
/* Auth context                                                               */
/* -------------------------------------------------------------------------- */

function readRequestedAuthFields(request) {
  const auth = request?.auth || {};
  const brokerContext = request?.brokerContext || {};
  return {
    authUserKey: trimString(request?.authUserKey) || trimString(auth?.userKey) || trimString(request?.loanOwnerKey) || null,
    accessToken: trimString(request?.accessToken) || trimString(auth?.accessToken) || null,
    entityId: request?.entityId ?? auth?.entityId ?? brokerContext?.entityId ?? null,
    contactId: request?.contactId ?? auth?.contactId ?? brokerContext?.contactId ?? null,
    alternativeContactId: request?.alternativeContactId ?? auth?.alternativeContactId ?? brokerContext?.alternativeContactId ?? null
  };
}

function resolveSecretUser(secretJson, authUserKey, defaultAuthUserKey) {
  if (secretJson?.users && typeof secretJson.users === 'object') {
    const selectedKey = authUserKey || defaultAuthUserKey;
    if (!selectedKey) throw createError(400, 'authUserKey required for multi-user secret.', 'AUTH_USER_KEY_REQUIRED');
    const userRecord = secretJson.users[selectedKey];
    if (!userRecord || typeof userRecord !== 'object') throw createError(400, `No credentials for '${selectedKey}'.`, 'AUTH_USER_NOT_FOUND', { authUserKey: selectedKey });
    return { authUserKey: selectedKey, userRecord };
  }
  return { authUserKey: authUserKey || defaultAuthUserKey || 'default', userRecord: secretJson };
}

async function resolveAuthContext(request, config) {
  const requested = readRequestedAuthFields(request);
  if (hasText(requested.accessToken)) {
    return { mode: 'direct-token', authUserKey: requested.authUserKey, accessToken: requested.accessToken, accessTokenFingerprint: fingerprintText(requested.accessToken), entityId: requested.entityId, contactId: requested.contactId, alternativeContactId: requested.alternativeContactId, username: null };
  }
  if (!config.secretRef) throw createError(400, 'No accessToken and no secret configured.', 'AUTH_CONFIGURATION_MISSING');
  const secretJson = await getSecretJson(config.secretRef);
  const { authUserKey, userRecord } = resolveSecretUser(secretJson, requested.authUserKey, config.defaultAuthUserKey);
  const username = trimString(userRecord.username) || trimString(userRecord.user_name) || trimString(userRecord.user) || null;
  const password = trimString(userRecord.password) || trimString(userRecord.pass) || null;
  const clientId = trimString(userRecord.client_id) || trimString(userRecord.clientId) || null;
  const clientSecret = trimString(userRecord.client_secret) || trimString(userRecord.clientSecret) || null;
  const scope = trimString(userRecord.scope) || config.oauthScope;
  const entityId = requested.entityId ?? userRecord.entityId ?? userRecord.entity_id ?? null;
  const contactId = requested.contactId ?? userRecord.contactId ?? userRecord.contact_id ?? null;
  const alternativeContactId = requested.alternativeContactId ?? userRecord.alternativeContactId ?? userRecord.alternative_contact_id ?? null;
  const missing = [];
  if (!username) missing.push('username');
  if (!password) missing.push('password');
  if (!clientId) missing.push('client_id');
  if (!clientSecret) missing.push('client_secret');
  if (missing.length > 0) throw createError(500, `Secret missing: ${missing.join(', ')}`, 'SECRET_FIELDS_MISSING', { secretRef: config.secretRef, authUserKey, missing });
  const accessToken = await requestOauthAccessToken({ username, password, clientId, clientSecret, scope }, config);
  return { mode: 'secret-token', authUserKey, accessToken, accessTokenFingerprint: fingerprintText(accessToken), entityId, contactId, alternativeContactId, username };
}

async function requestOauthAccessToken(authFields, config) {
  const body = new URLSearchParams({ grant_type: 'password', username: authFields.username, password: authFields.password, client_id: authFields.clientId, client_secret: authFields.clientSecret, scope: authFields.scope });
  const response = await fetchWithTimeout(config.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }, config.upstreamTimeoutMs);
  const bodyResult = await readResponseBody(response);
  if (!response.ok) throw createError(response.status, 'Failed to obtain UWM OAuth token.', 'TOKEN_REQUEST_FAILED', { tokenUrl: config.tokenUrl, status: response.status, responseBody: bodyResult?.json || clipText(bodyResult?.text, 1000) });
  const accessToken = bodyResult?.json?.access_token;
  if (!hasText(accessToken)) throw createError(502, 'UWM token response missing access_token.', 'TOKEN_RESPONSE_MISSING_ACCESS_TOKEN', { tokenUrl: config.tokenUrl });
  return accessToken;
}

/* -------------------------------------------------------------------------- */
/* Direct import fallback                                                     */
/* -------------------------------------------------------------------------- */

async function submitLoanImportDirect(xml, authContext, request, config) {
  if (!hasText(config.loanImportUrl)) throw createError(500, 'UWM_LOAN_IMPORT_URL required for direct import.', 'LOAN_IMPORT_URL_MISSING');
  const headers = { Authorization: `Bearer ${authContext.accessToken}`, 'Content-Type': 'application/xml', Accept: 'application/json' };
  if (config.allowBrokerOverride) {
    const entityId = request?.entityId ?? authContext.entityId; if (entityId != null) headers.EntityId = String(entityId);
    const contactId = request?.contactId ?? authContext.contactId; if (contactId != null) headers.ContactId = String(contactId);
    const altContactId = request?.alternativeContactId ?? authContext.alternativeContactId; if (altContactId != null) headers.AlternativeContactId = String(altContactId);
  }
  const response = await fetchWithTimeout(config.loanImportUrl, { method: 'POST', headers, body: xml }, config.upstreamTimeoutMs);
  const bodyResult = await readResponseBody(response);
  if (!response.ok) throw createError(response.status, 'UWM Loan Import returned an error.', 'LOAN_IMPORT_FAILED', { url: config.loanImportUrl, status: response.status, responseBody: bodyResult?.json || clipText(bodyResult?.text, 2000) });
  return { httpStatus: response.status, headers: Object.fromEntries(response.headers.entries()), parsedBody: bodyResult?.json || null, rawBody: bodyResult?.text || '' };
}

function normalizeImportResult(importResponse, correlationId) {
  const body = importResponse?.parsedBody || {};
  const data = body?.data || body;
  return {
    success: true, correlationId, httpStatus: importResponse?.httpStatus || 200,
    loanNumber: data?.LoanNumber || data?.loanNumber || body?.LoanNumber || body?.loanNumber || null,
    transactionId: data?.transactionId || data?.TransactionId || body?.transactionId || body?.TransactionId || null,
    obfuscatedLoanRecordId: data?.ObfuscatedLoanRecordId || data?.obfuscatedLoanRecordId || body?.ObfuscatedLoanRecordId || body?.obfuscatedLoanRecordId || null,
    obfuscatedLenderDatabaseId: data?.ObfuscatedLenderDatabaseId || data?.obfuscatedLenderDatabaseId || body?.ObfuscatedLenderDatabaseId || body?.obfuscatedLenderDatabaseId || null,
    loanStatus: data?.LoanStatus || data?.loanStatus || body?.LoanStatus || body?.loanStatus || null,
    message: body?.message || body?.Message || 'Loan import request completed.',
    rawResponse: { body, headers: importResponse?.headers || {} }
  };
}

/* -------------------------------------------------------------------------- */
/* Persistence                                                                */
/* -------------------------------------------------------------------------- */

async function persistLoanMetadata(mismoResponse, importResult, authContext, correlationId, config, salesforceContext) {
  if (!config.persistImportMetadata || !hasText(config.loanMetadataTableName)) return { persisted: false, reason: 'Persistence disabled or table not configured.' };
  const normalized = importResult?.normalized || {};
  const item = {
    pk: `UWM_IMPORT#${correlationId}`, sk: `UWM_IMPORT#${Date.now()}`, correlationId,
    authUserKey: authContext?.authUserKey || null, username: authContext?.username || null,
    entityId: authContext?.entityId || null, contactId: authContext?.contactId || null, alternativeContactId: authContext?.alternativeContactId || null,
    ...(hasText(normalized.transactionId) ? { transactionId: normalized.transactionId } : {}),
    ...(hasText(normalized.loanNumber) ? { loanNumber: normalized.loanNumber } : {}),
    loanStatus: normalized.loanStatus || null,
    obfuscatedLoanRecordId: normalized.obfuscatedLoanRecordId || null, obfuscatedLenderDatabaseId: normalized.obfuscatedLenderDatabaseId || null,
    xmlSha256: mismoResponse?.metadata?.xmlSha256 || null, xmlLength: mismoResponse?.metadata?.xmlLength || null,
    salesforceInstanceUrl: salesforceContext?.instanceUrl || null,
    salesforceOrgId: salesforceContext?.orgId || null,
    createdAt: new Date().toISOString()
  };
  await docClient.send(new PutCommand({ TableName: config.loanMetadataTableName, Item: item }));
  return { persisted: true, tableName: config.loanMetadataTableName, key: { pk: item.pk, sk: item.sk } };
}

function buildMetadata(config, extra = {}) {
  return { uwmEnv: config.uwmEnv, expectedOauthScope: config.expectedOauthScope, explicitOauthScopeConfigured: config.explicitOauthScopeConfigured, legacyOauthTokenAliasDetected: config.legacyOauthTokenAliasDetected, ...extra };
}

/* -------------------------------------------------------------------------- */
/* Self-tests                                                                 */
/* -------------------------------------------------------------------------- */

async function runSelfTests(config, correlationId) {
  const results = [];
  function assert(c, m) { if (!c) throw new Error(m); }
  async function record(name, fn) { try { await fn(); results.push({ name, passed: true }); } catch (e) { results.push({ name, passed: false, message: e.message }); } }

  await record('UWM environment normalizes', async () => { assert([UWM_ENV_STAGE, UWM_ENV_PROD].includes(config.uwmEnv), 'Bad UWM env.'); });
  await record('OAuth scope matches env', async () => { assert(config.expectedOauthScope === OAUTH_SCOPE_BY_ENV[config.uwmEnv], 'Scope mismatch.'); });
  await record('MISMO generator configured', async () => { assert(hasText(config.mismoGeneratorFunctionName), 'Not configured.'); });
  await record('Loan-import worker or URL configured', async () => { assert(hasText(config.loanImportFunctionName) || hasText(config.loanImportUrl), 'Neither configured.'); });
  await record('Non-HELOC defaults to Correspondent with BranchNotCorrespondent reason', async () => { const r = resolveImportRouting({}, { loan: { sourceLoanPurposeSelection: 'Purchase' } }); assert(r.loanOriginatorType === LOAN_ORIGINATOR_TYPE_CORRESPONDENT, 'Wrong type.'); assert(r.correspondentReason === 'BranchNotCorrespondent', 'Should default to BranchNotCorrespondent.'); });
  await record('HELOC routes to Broker with null correspondentReason', async () => { const r = resolveImportRouting({}, { loan: { sourceLoanPurposeSelection: 'HELOC' } }); assert(r.loanOriginatorType === LOAN_ORIGINATOR_TYPE_BROKER, 'Wrong type.'); assert(r.correspondentReason === null, 'Broker path should null out correspondentReason.'); });
  if (hasText(config.loanImportFunctionName)) {
    await record('Loan-import worker selftest', async () => { const r = await invokeLoanImportWorker('selftest', {}, correlationId, config); assert(Number.isInteger(r.statusCode), 'No statusCode.'); assert(r.body && typeof r.body === 'object', 'No body.'); });
  }
  return { passed: results.every((x) => x.passed), testsRun: results.length, results };
}

/* -------------------------------------------------------------------------- */
/* Main handler                                                               */
/* -------------------------------------------------------------------------- */

exports.handler = async (event) => {
  const config = getConfig();
  const correlationId = getCorrelationId(event);

  try {
    const method = event?.requestContext?.http?.method || event?.httpMethod || 'POST';
    if (method === 'OPTIONS') return jsonResponse(200, { ok: true }, event);

    const request = parseEvent(event, config);
    const action = String(request.action || 'import').toLowerCase();
    const salesforceContext = {
      instanceUrl: trimString(request?.salesforceContext?.instanceUrl) || null,
      orgId: trimString(request?.salesforceContext?.orgId) || null
    };

    if (!['selftest', 'validate', 'dryrun', 'import'].includes(action)) {
      throw createError(400, `Unsupported action '${action}'.`, 'UNSUPPORTED_ACTION');
    }

    validateConfig(config, action);

    console.log(`[${correlationId}] loan-import-orchestrator request received`, {
      action, method, uwmEnv: config.uwmEnv, strictValidation: config.strictValidation,
      loanImportConfigured: Boolean(config.loanImportFunctionName) || Boolean(config.loanImportUrl),
      persistenceEnabled: config.persistImportMetadata && Boolean(config.loanMetadataTableName),
      legacyOauthTokenAliasDetected: config.legacyOauthTokenAliasDetected
    });

    /* ---- selftest ---- */
    if (action === 'selftest') {
      const selfTest = await runSelfTests(config, correlationId);
      return jsonResponse(selfTest.passed ? 200 : 500, { success: selfTest.passed, correlationId, action, metadata: buildMetadata(config), selfTest }, event);
    }

    const payload = request.payload || request;
    const routing = resolveImportRouting(request, payload);
    const generatorPayload = buildMismoGeneratorPayload(payload, routing);

    /* ---- validate ---- */
    if (action === 'validate') {
      const validationResponse = await invokeMismoGenerator('validate', generatorPayload, correlationId, config);
      return jsonResponse(validationResponse?.validation?.isValid ? 200 : 422, {
        success: Boolean(validationResponse?.validation?.isValid), correlationId, action,
        metadata: buildMetadata(config, { mismoCorrelationId: validationResponse?.correlationId || null }),
        importRouting: routing,
        normalized: config.includeNormalizedInResponse ? validationResponse?.normalized : undefined,
        diagnostics: config.includeNormalizedInResponse ? validationResponse?.diagnostics : undefined,
        validation: validationResponse?.validation || null
      }, event);
    }

    /* ---- buildxml ---- */
    const mismoResponse = await invokeMismoGenerator('buildxml', generatorPayload, correlationId, config);

    if (!mismoResponse?.success || !mismoResponse?.validation?.isValid) {
      return jsonResponse(422, {
        success: false, correlationId, action, code: 'MISMO_VALIDATION_FAILED',
        message: 'MISMO generator did not produce a valid payload.',
        metadata: buildMetadata(config, { mismoCorrelationId: mismoResponse?.correlationId, xmlSha256: mismoResponse?.metadata?.xmlSha256, xmlLength: mismoResponse?.metadata?.xmlLength }),
        importRouting: routing,
        normalized: config.includeNormalizedInResponse ? mismoResponse?.normalized : undefined,
        validation: mismoResponse?.validation || null
      }, event);
    }

    const xml = mismoResponse?.xml;
    if (!hasText(xml)) throw createError(502, 'MISMO generator returned no XML.', 'MISMO_XML_MISSING');

    /* ---- dryrun ---- */
    if (action === 'dryrun') {
      if (config.loanImportFunctionName) {
        const workerSelfTest = await invokeLoanImportWorker('selftest', {}, correlationId, config);
        return jsonResponse(workerSelfTest.statusCode, {
          success: Boolean(workerSelfTest.body?.success), correlationId, action, code: workerSelfTest.body?.success ? 'DRY_RUN_OK' : 'DRY_RUN_FAILED',
          message: 'MISMO XML generated. Worker selftest completed. No import performed.',
          metadata: buildMetadata(config, { mismoCorrelationId: mismoResponse?.correlationId, xmlSha256: mismoResponse?.metadata?.xmlSha256, xmlLength: mismoResponse?.metadata?.xmlLength }),
          importRouting: routing,
          normalized: config.includeNormalizedInResponse ? mismoResponse?.normalized : undefined,
          validation: mismoResponse?.validation || null, workerSelfTest: workerSelfTest.body
        }, event);
      }
      const authContext = await resolveAuthContext(request, config);
      return jsonResponse(200, {
        success: true, correlationId, action, code: 'DRY_RUN_OK',
        message: 'MISMO XML generated. Auth resolved. No import performed.',
        metadata: buildMetadata(config, { mismoCorrelationId: mismoResponse?.correlationId, xmlSha256: mismoResponse?.metadata?.xmlSha256, xmlLength: mismoResponse?.metadata?.xmlLength }),
        importRouting: routing,
        normalized: config.includeNormalizedInResponse ? mismoResponse?.normalized : undefined,
        validation: mismoResponse?.validation || null,
        authContext: { mode: authContext.mode, authUserKey: authContext.authUserKey, accessTokenFingerprint: authContext.accessTokenFingerprint, entityId: authContext.entityId, contactId: authContext.contactId, alternativeContactId: authContext.alternativeContactId, username: authContext.username }
      }, event);
    }

    /* ---- import ---- */

    if (config.loanImportFunctionName) {
      const workerRequest = {
        payload: generatorPayload,
        mismoXml: xml,
        entityId: request.entityId ?? request.auth?.entityId ?? request.brokerContext?.entityId ?? null,
        contactId: request.contactId ?? request.auth?.contactId ?? request.brokerContext?.contactId ?? null,
        alternativeContactId: request.alternativeContactId ?? request.auth?.alternativeContactId ?? request.brokerContext?.alternativeContactId ?? null,
        accessToken: request.accessToken || request.auth?.accessToken || null,
        verifyLoanStatus: coerceBoolean(request.verifyLoanStatus, false),
        notificationType: request.notificationType || null,
        loanNumber: request.loanNumber || null,
        lockAndShop: coerceBoolean(request.lockAndShop, false),
        teamMemberLoan: coerceBoolean(request.teamMemberLoan, false),
        useInlineMockImport: coerceBoolean(request.useInlineMockImport, false),
        loanOriginatorType: routing.loanOriginatorType,
        correspondentReason: routing.correspondentReason,
        correspondentReasonType: routing.correspondentReason,
        isHelocSelection: routing.isHelocSelection,
        persistenceEnabled: config.persistImportMetadata && Boolean(config.loanMetadataTableName)
      };

      const workerResponse = await invokeLoanImportWorker('import', workerRequest, correlationId, config);
      const workerBody = workerResponse.body || {};
      const delegatedImport = workerBody?.normalizedResponse || {};
      const brokerContext = workerBody?.brokerContext || {};

      /**
       * PATCHED: Extract transactionId from BOTH normalizedResponse AND
       * the top-level workerBody. UWM's createLoanFromTransaction returns
       * { message, transactionId } — the worker passes transactionId as a
       * sibling of normalizedResponse, not inside it.
       *
       * Also extract loanNumber from the worker body top level as a fallback.
       */
      const extractedLoanNumber =
        delegatedImport.loanNumber ||
        workerBody.loanNumber ||
        workerBody.importResult?.loanNumber ||
        null;

      const extractedTransactionId =
        delegatedImport.transactionId ||
        workerBody.transactionId ||
        workerBody.importResult?.transactionId ||
        null;

      const loanNumberPendingWebhook =
        Boolean(workerBody.success) &&
        !extractedLoanNumber &&
        Boolean(extractedTransactionId);

      const persistenceAuthContext = {
        authUserKey: null, username: null,
        entityId: brokerContext.entityId || workerRequest.entityId || 'unknown',
        contactId: brokerContext.contactId || workerRequest.contactId || 'unknown',
        alternativeContactId: brokerContext.alternativeContactId || workerRequest.alternativeContactId || null
      };

      const persistenceImportResult = {
        normalized: {
          loanNumber: extractedLoanNumber,
          transactionId: extractedTransactionId,
          loanStatus: delegatedImport.loanStatus || null,
          obfuscatedLoanRecordId: delegatedImport.obfuscatedLoanRecordId || null,
          obfuscatedLenderDatabaseId: delegatedImport.obfuscatedLenderDatabaseId || null
        }
      };

      const persistence = await persistLoanMetadata(mismoResponse, persistenceImportResult, persistenceAuthContext, correlationId, config, salesforceContext);

      const responsePayload = {
        success: Boolean(workerBody?.success),
        correlationId,
        action,
        code: workerBody?.error?.code || delegatedImport.code || (workerBody?.success ? 'OK' : 'LOAN_IMPORT_WORKER_FAILED'),
        message: workerBody?.error?.message || delegatedImport.message || workerBody?.message || 'Loan import worker completed.',
        /**
         * PATCHED: Surface transactionId and loanNumberPendingWebhook so
         * Salesforce can use transactionId as a fallback identifier when
         * UWM delivers the loan number asynchronously via webhook.
         */
        loanNumber: extractedLoanNumber,
        transactionId: extractedTransactionId,
        loanNumberPendingWebhook,
        metadata: buildMetadata(config, {
          mismoCorrelationId: mismoResponse?.correlationId || null,
          xmlSha256: mismoResponse?.metadata?.xmlSha256 || null,
          xmlLength: mismoResponse?.metadata?.xmlLength || null,
          persisted: persistence?.persisted || false
        }),
        importRouting: routing,
        normalized: config.includeNormalizedInResponse ? mismoResponse?.normalized : undefined,
        diagnostics: config.includeNormalizedInResponse ? mismoResponse?.diagnostics : undefined,
        validation: mismoResponse?.validation || null,
        brokerContext,
        importResult: delegatedImport,
        workerError: workerBody?.error || null,
        persistence
      };
      console.log(`[${correlationId}] loan-import-orchestrator response (worker delegation path)`, JSON.stringify(responsePayload, null, 2));
      return jsonResponse(workerResponse.statusCode, responsePayload, event);
    }

    // Direct fallback path
    const authContext = await resolveAuthContext(request, config);
    const importResponse = await submitLoanImportDirect(xml, authContext, request, config);
    const normalizedImport = normalizeImportResult(importResponse, correlationId);
    const persistence = await persistLoanMetadata(mismoResponse, { normalized: normalizedImport }, authContext, correlationId, config, salesforceContext);

    const directResponsePayload = {
      success: true, correlationId, action,
      loanNumber: normalizedImport.loanNumber,
      transactionId: normalizedImport.transactionId,
      loanNumberPendingWebhook: !normalizedImport.loanNumber && Boolean(normalizedImport.transactionId),
      metadata: buildMetadata(config, { mismoCorrelationId: mismoResponse?.correlationId, xmlSha256: mismoResponse?.metadata?.xmlSha256, xmlLength: mismoResponse?.metadata?.xmlLength, persisted: persistence?.persisted || false }),
      importRouting: routing,
      normalized: config.includeNormalizedInResponse ? mismoResponse?.normalized : undefined,
      validation: mismoResponse?.validation || null,
      authContext: { mode: authContext.mode, authUserKey: authContext.authUserKey, accessTokenFingerprint: authContext.accessTokenFingerprint, entityId: authContext.entityId, contactId: authContext.contactId, alternativeContactId: authContext.alternativeContactId, username: authContext.username },
      importResult: normalizedImport,
      persistence
    };
    console.log(`[${correlationId}] loan-import-orchestrator response (direct path)`, JSON.stringify(directResponsePayload, null, 2));
    return jsonResponse(200, directResponsePayload, event);
  } catch (error) {
    console.error(`[${correlationId}] loan-import-orchestrator failure`, { message: error?.message, code: error?.code, statusCode: error?.statusCode, details: JSON.stringify(error?.details || null), stack: error?.stack });
    return jsonResponse(error?.statusCode || 500, { success: false, correlationId, code: error?.code || 'UNHANDLED_ERROR', message: error?.message || 'Unhandled error.', details: error?.details || null }, event);
  }
};