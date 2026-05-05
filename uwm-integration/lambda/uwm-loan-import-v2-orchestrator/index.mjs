/**
 * uwm-loan-import-v2-orchestrator
 *
 * Standalone Node.js Lambda that implements the UWM Public API Loan Import V3
 * sequence (per the docs audit at
 * D:\Vs Projects\WIP\uwm-loan-import-button-v2-audit\uwm-doc-audit\).
 *
 * Side-by-side with the legacy uwmLoanImportOrchestrator: a separate Lambda,
 * separate API GW route, separate CloudWatch log group. Doesn't touch the
 * legacy implementation.
 *
 * Reuses these existing Lambdas via direct Lambda Invoke:
 *   - uwm-oauth-token         (OAuth bearer token)
 *   - uwm-broker-identity     (entityId + contactId resolution)
 *   - uwmMismoXmlGeneratorLambda  (MISMO 3.4 XML, with V3 reference model)
 *
 * Then hits UWM directly for steps 5–9 of the V3 sequence:
 *   POST /public/v1/transactions               → transactionId + SAS URI
 *   PUT  {sasUri}                              → upload MISMO XML to Azure Blob
 *   POST /public/v1/transactions/{id}/scan-result   → broker context, validate
 *   POST /public/v1/transactions/{id}          → finalize / accept request
 *
 * UWM webhook (op #10) lands on a separate uwm-loan-import-v2-webhook Lambda.
 *
 * V3 doc page references kept inline in comments ("V3 p.NN") for traceability.
 */

import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import crypto from 'crypto';

const REGION = process.env.AWS_REGION || 'us-east-2';
const lambda = new LambdaClient({ region: REGION });
const ddb = new DynamoDBClient({ region: REGION });
const LOAN_METADATA_TABLE = process.env.LOAN_METADATA_TABLE_NAME || 'uwm_prod_loan_metadata';

// ── Config (env-driven so QA-vs-prod can be flipped without code changes) ──
const ENV = process.env.UWM_ENV || 'prod';                         // 'prod' | 'stg' | 'int'
const UWM_API_BASE = ENV === 'prod'
  ? 'https://api.uwm.com'
  : 'https://stg.api.uwm.com';                                     // V3 p.26
const OAUTH_FN = process.env.OAUTH_FUNCTION_NAME || 'uwm-oauth-token';
const BROKER_FN = process.env.BROKER_IDENTITY_FUNCTION_NAME || 'uwm-broker-identity';
const MISMO_FN = process.env.MISMO_FUNCTION_NAME || 'uwmMismoXmlGeneratorLambda';
const ALLOWED_ORIGIN = (process.env.ALLOWED_ORIGIN || 'https://urmortgage--qatesting.sandbox.lightning.force.com').split(',');
const UPSTREAM_TIMEOUT_MS = parseInt(process.env.UPSTREAM_TIMEOUT_MS || '20000', 10);
const STRICT_VALIDATION = (process.env.STRICT_VALIDATION || 'true').toLowerCase() === 'true';

// ── Helpers ──────────────────────────────────────────────────────────────

const log = (level, msg, fields = {}) => {
  // Structured JSON logs, PII-masked at call sites.
  console.log(JSON.stringify({ level, msg, ...fields }));
};

const mask = (s, keep = 4) => {
  if (s == null) return null;
  const str = String(s);
  return str.length <= keep ? '*'.repeat(str.length) : '*'.repeat(str.length - keep) + str.slice(-keep);
};

const now = () => new Date().toISOString();

const corsHeaders = (origin) => {
  const allow = ALLOWED_ORIGIN.includes(origin) ? origin : ALLOWED_ORIGIN[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,correlationid,correlation-id,X-API-KEY',
    'Access-Control-Allow-Methods': 'POST,OPTIONS',
    'Vary': 'Origin'
  };
};

const respond = (statusCode, bodyObj, origin) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
  body: JSON.stringify(bodyObj)
});

const fail = (statusCode, code, message, errors = [], origin, extra = {}) => respond(statusCode, {
  success: false,
  code,
  message,
  errors,
  ...extra
}, origin);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Lambda invoke helpers (RequestResponse) ──────────────────────────────

async function invokeLambda(fnName, payload) {
  const cmd = new InvokeCommand({
    FunctionName: fnName,
    InvocationType: 'RequestResponse',
    Payload: Buffer.from(JSON.stringify(payload || {}))
  });
  const t0 = Date.now();
  const resp = await lambda.send(cmd);
  const ms = Date.now() - t0;
  const text = resp.Payload ? Buffer.from(resp.Payload).toString('utf8') : '';
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
  // Lambda Invoke returns the function's raw return; if the function returned
  // an API-Gateway-shaped envelope ({ statusCode, body }), unwrap once.
  if (parsed && typeof parsed === 'object' && 'body' in parsed && typeof parsed.body === 'string') {
    try { parsed = JSON.parse(parsed.body); } catch { /* keep wrapper */ }
  }
  log('info', 'invokeLambda', { fnName, durationMs: ms, ok: !resp.FunctionError, fnError: resp.FunctionError || null });
  if (resp.FunctionError) {
    const err = new Error(`Invoke ${fnName} failed: ${resp.FunctionError}`);
    err.detail = parsed;
    throw err;
  }
  return parsed;
}

// ── UWM HTTP with the right header (V3 p.30 et al: 'Auth: Bearer') ───────

async function uwmFetch(method, path, token, opts = {}) {
  const url = `${UWM_API_BASE}${path}`;
  const headers = {
    // V3 docs explicitly use `Auth: Bearer` (V3 p.30, 35, 134, 143, 176).
    // Some downstream endpoints (Azure APIM gateway?) appear to require the
    // standard `Authorization: Bearer` header — broker-associations works
    // with one but /public/v1/transactions returned 401 with only `Auth:`.
    // Sending BOTH is safe: any endpoint that accepts either is satisfied,
    // and UWM doesn't reject the duplicate.
    Auth: `Bearer ${token}`,
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    ...(opts.headers || {})
  };
  const init = { method, headers };
  if (opts.body !== undefined) {
    if (typeof opts.body === 'string') {
      init.body = opts.body;
    } else {
      init.body = JSON.stringify(opts.body);
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    }
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  init.signal = ctrl.signal;
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(url, init);
  } finally {
    clearTimeout(t);
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* leave null */ }
  log('info', 'uwmFetch', { method, path, status: res.status, durationMs: Date.now() - t0 });
  return { status: res.status, text, json, headers: res.headers };
}

async function azureBlobPut(sasUri, xmlBody) {
  // V3 p.140-141: PUT to SAS URI, header x-ms-blob-type: BlockBlob, expect 201.
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(sasUri, {
      method: 'PUT',
      headers: { 'x-ms-blob-type': 'BlockBlob', 'Content-Type': 'application/xml' },
      body: xmlBody,
      signal: ctrl.signal
    });
  } finally {
    clearTimeout(t);
  }
  const text = await res.text();
  log('info', 'azureBlobPut', { status: res.status, durationMs: Date.now() - t0, bodyChars: xmlBody?.length ?? 0 });
  return { status: res.status, text };
}

// ── Handler ──────────────────────────────────────────────────────────────

export async function handler(event) {
  const httpMethod = event?.requestContext?.http?.method || event?.httpMethod || 'POST';
  const headers = event?.headers || {};
  const origin = headers.origin || headers.Origin || ALLOWED_ORIGIN[0];

  if (httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders(origin), body: '' };
  }

  // Parse SF body
  let body;
  try {
    if (typeof event?.body === 'string') {
      body = JSON.parse(event.body || '{}');
    } else if (event?.body && typeof event.body === 'object') {
      body = event.body;
    } else {
      body = event || {};
    }
  } catch (e) {
    return fail(400, 'BAD_REQUEST', 'Body is not valid JSON', [String(e.message)], origin);
  }

  const correlationId = body?.salesforceContext?.correlationId
    || headers['correlation-id'] || headers['correlationid']
    || `aws-v2-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ctx = { correlationId };
  log('info', 'request_received', {
    correlationId,
    sourceRecordId: body?.salesforceContext?.recordId || null,
    pathVersion: body?.salesforceContext?.pathVersion || null,
    isHeloc: !!body?.payload?.loan?.isHeloc
  });

  // Hard-stop validation (defense-in-depth; SF also validates)
  const missing = validatePayload(body);
  if (missing.length) {
    return fail(400, 'V2_PAYLOAD_INVALID', 'Missing required payload fields', missing, origin, { correlationId });
  }

  try {
    // Step 1 — OAuth token. Legacy uwm-oauth-token Lambda contract:
    //   action ∈ {'token', 'refresh'} (other values → INVALID_ACTION)
    //   POST body envelope (it's an API GW handler).
    const tokenResp = await invokeLambda(OAUTH_FN, {
      httpMethod: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'token', correlationId }),
      requestContext: { http: { method: 'POST' } }
    }).catch((e) => ({ __invokeFailed: true, error: String(e?.message || e), stack: String(e?.stack || '').slice(0, 600) }));

    // The legacy uwm-oauth-token Lambda returns `accessToken` (camelCase).
    // We also tolerate snake_case and a few other shapes for safety.
    let accessToken = tokenResp?.accessToken
      || tokenResp?.access_token
      || tokenResp?.token
      || tokenResp?.data?.accessToken
      || tokenResp?.data?.access_token;
    if (!accessToken && tokenResp && typeof tokenResp === 'object' && typeof tokenResp.body === 'string') {
      try {
        const inner = JSON.parse(tokenResp.body);
        accessToken = inner.accessToken || inner.access_token || inner.token || inner?.data?.accessToken || inner?.data?.access_token;
      } catch { /* ignore */ }
    }
    if (!accessToken) {
      log('error', 'oauth_failed', {
        correlationId,
        tokenRespKeys: tokenResp ? Object.keys(tokenResp) : null,
        invokeError: tokenResp?.error || null,
        invokeStack: tokenResp?.stack || null,
        tokenRespSnippet: typeof tokenResp === 'object' ? JSON.stringify(tokenResp).slice(0, 600) : String(tokenResp).slice(0, 600)
      });
      return fail(502, 'OAUTH_FAILED', 'Could not obtain UWM bearer token', tokenResp?.error ? [tokenResp.error] : [], origin, { correlationId });
    }

    // Step 2 — Broker identity (entityId + contactId).
    // The legacy uwm-broker-identity Lambda is also API-Gateway-shaped (GET).
    const brokerResp = await invokeLambda(BROKER_FN, {
      httpMethod: 'GET',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ correlationId, loanOfficer: body?.payload?.loanOfficer || null }),
      requestContext: { http: { method: 'GET' } }
    }).catch((e) => ({ __invokeFailed: true, error: String(e?.message || e) }));

    const broker = unwrapBroker(brokerResp);
    if (!broker || !broker.entityId || !broker.contactId) {
      log('error', 'broker_identity_failed', { correlationId, broker });
      return fail(502, 'BROKER_IDENTITY_FAILED',
        'Could not resolve UWM entityId/contactId for the selected Loan Officer.',
        ['Authenticated to UWM successfully.', 'Broker associations could not be parsed or no contact matched.'],
        origin, { correlationId });
    }
    log('info', 'broker_identity_ok', {
      correlationId,
      entityIdMasked: mask(String(broker.entityId)),
      contactIdMasked: mask(String(broker.contactId)),
      correspondent: broker.correspondent ?? null
    });

    // Step 3 — MISMO XML generation
    const mismoResp = await invokeLambda(MISMO_FN, {
      action: 'generate',
      env: ENV,
      correlationId,
      strictValidation: STRICT_VALIDATION,
      loanOriginatorType: body.loanOriginatorType,
      correspondentReason: body.correspondentReason,
      payload: body.payload,
      brokerIdentity: broker
    }).catch((e) => ({ __invokeFailed: true, error: e.message, detail: e.detail }));

    const mismoXml = unwrapMismo(mismoResp);
    if (!mismoXml) {
      const fieldErrors = extractMismoErrors(mismoResp);
      log('error', 'mismo_failed', { correlationId, fieldErrors });
      return fail(400, 'MISMO_REQUEST_FAILED',
        fieldErrors[0]?.message || 'MISMO XML generation failed.',
        fieldErrors, origin, { correlationId });
    }

    // Step 4 — Create transactionId + SAS URI (V3 p.134)
    const txn = await uwmFetch('POST', '/public/v1/transactions', accessToken);
    if (txn.status !== 200 || !txn.json?.success || !txn.json?.data?.transactionId || !txn.json?.data?.uri) {
      log('error', 'transactions_create_failed', { correlationId, status: txn.status, body: (txn.text || '').slice(0, 500) });
      return fail(502, 'UWM_TRANSACTION_CREATE_FAILED',
        txn.json?.message || `Could not create transactionId/SAS URI (HTTP ${txn.status})`,
        Array.isArray(txn.json?.errors) ? txn.json.errors : [], origin, { correlationId });
    }
    const transactionId = txn.json.data.transactionId;
    const sasUri = txn.json.data.uri;
    log('info', 'transaction_created', { correlationId, transactionIdMasked: mask(transactionId, 6) });

    // Step 5 — PUT XML to Azure Blob (V3 p.140)
    const blob = await azureBlobPut(sasUri, mismoXml);
    if (blob.status !== 201) {
      log('error', 'blob_put_failed', { correlationId, status: blob.status, body: (blob.text || '').slice(0, 500) });
      return fail(502, 'AZURE_BLOB_PUT_FAILED',
        `Azure Blob upload failed (HTTP ${blob.status})`,
        [blob.text?.slice(0, 200) || ''].filter(Boolean), origin, { correlationId, transactionId });
    }

    // Step 6 — Scan-result (V3 p.143)
    // Resolve LO name + email. NEXA's UWM submissions are always under the
    // single Loan Originator of record: Milad Romaya / mromaya@nexamortgage.com
    // (NMLS 1585131; matches legacy UwmLoanCreateController constants and the
    //  MISMO Lambda DEFAULT_LOAN_ORIGINATOR_* env vars).
    // Resolution order:
    //   1. Whatever SF Apex actively passed (future per-LO support).
    //   2. broker-identity contacts[0] firstName+lastName (returns Milad).
    //   3. Hardcoded fallback (Milad Romaya / mromaya@nexamortgage.com).
    // UWM rejects null/empty here even though V3 p.144 marks both optional.
    const NEXA_LO_FALLBACK_NAME = 'Milad Romaya';
    const NEXA_LO_FALLBACK_EMAIL = 'mromaya@nexamortgage.com';
    const sfLoName = (body?.payload?.loanOfficer?.name || '').trim();
    const sfLoEmail = (body?.payload?.loanOfficer?.email || '').trim();
    let resolvedName = sfLoName;
    let resolvedEmail = sfLoEmail;
    if (!resolvedName) {
      const c0 = Array.isArray(broker.contacts) && broker.contacts[0] ? broker.contacts[0] : null;
      if (c0) {
        resolvedName = [c0.firstName, c0.lastName].filter(Boolean).join(' ').trim();
      }
    }
    if (!resolvedName) resolvedName = NEXA_LO_FALLBACK_NAME;
    // broker-identity contacts don't include email; fall back to NEXA's known LO email.
    if (!resolvedEmail) resolvedEmail = NEXA_LO_FALLBACK_EMAIL;

    const scanBody = {
      entityId: String(broker.entityId),       // V3 p.144: STRINGS, not Numbers
      contactId: String(broker.contactId),
      alternativeContactId: broker.alternativeContactId ? String(broker.alternativeContactId) : null,
      lockAndShop: false,
      loanOriginatorType: body.loanOriginatorType || 'Broker',
      correspondentReason: body.correspondentReason || 'BranchNotCorrespondent',
      teamMemberLoan: false,
      name: resolvedName.slice(0, 50),
      email: resolvedEmail.slice(0, 50)
    };
    log('info', 'scan_result_request', {
      correlationId, transactionId,
      nameSource: sfLoName ? 'sf' : (resolvedName === 'NEXA Loan Officer' ? 'fallback' : 'broker'),
      emailSource: sfLoEmail ? 'sf' : (resolvedEmail === 'apisupport@nexamortgage.com' ? 'fallback' : 'broker')
    });
    const scan = await uwmFetch('POST', `/public/v1/transactions/${encodeURIComponent(transactionId)}/scan-result`, accessToken, { body: scanBody });
    if (scan.status !== 200 || !scan.json?.success) {
      const fieldErrors = scan.json?.validationErrors || scan.json?.errors || [];
      log('error', 'scan_result_failed', { correlationId, status: scan.status, body: (scan.text || '').slice(0, 500) });
      return fail(scan.status >= 400 ? scan.status : 502, 'UWM_SCAN_RESULT_FAILED',
        scan.json?.message || `Scan-result failed (HTTP ${scan.status})`,
        Array.isArray(fieldErrors) ? fieldErrors : [], origin, { correlationId, transactionId });
    }
    // Scan returns fields[] of MISSING required/recommended (V3 p.146).
    const fields = scan.json?.data?.fields || [];
    const requiredMissing = fields.filter((f) => f && f.required === true && f.validated === false);
    if (requiredMissing.length > 0) {
      log('error', 'scan_required_missing', { correlationId, count: requiredMissing.length });
      return fail(400, 'SCAN_REQUIRED_MISSING',
        `${requiredMissing.length} required element(s) missing from MISMO XML`,
        requiredMissing.map((f) => ({ field: f.label || f.id, code: f.id, message: f.toolTip || 'required' })),
        origin, { correlationId, transactionId });
    }

    // Step 7 — Finalize / create loan in pipeline (V3 p.176)
    const finalize = await uwmFetch('POST', `/public/v1/transactions/${encodeURIComponent(transactionId)}`, accessToken);
    if (finalize.status !== 200) {
      const fieldErrors = finalize.json?.errors || [];
      log('error', 'create_loan_failed', { correlationId, status: finalize.status, body: (finalize.text || '').slice(0, 500) });
      return fail(finalize.status >= 400 ? finalize.status : 502, 'UWM_CREATE_LOAN_FAILED',
        finalize.json?.message || finalize.json?.validationError?.message || `Finalize failed (HTTP ${finalize.status})`,
        Array.isArray(fieldErrors) ? fieldErrors : [], origin, { correlationId, transactionId });
    }

    log('info', 'finalize_accepted', { correlationId, transactionIdMasked: mask(transactionId, 6) });

    // Step 8 — Write to uwm_prod_loan_metadata so the legacy
    // uwm-loan-import-webhook Lambda can route the eventual UWM webhook back
    // to the SF org that originated the submission. The legacy webhook handler
    // looks up the row by transactionId-index, then posts to salesforceInstanceUrl
    // using the salesforce/{salesforceOrgId}/outbound secret. Without this row
    // the webhook would fall through to the prod hardcode.
    try {
      const xmlSha256 = crypto.createHash('sha256').update(mismoXml).digest('hex');
      const epoch = Date.now();
      const sfOrgId = body?.salesforceContext?.salesforceOrgId || null;
      const sfInstanceUrl = body?.salesforceContext?.salesforceInstanceUrl || null;
      const item = {
        pk:                          { S: `UWM_IMPORT#${correlationId}` },
        sk:                          { S: `UWM_IMPORT#${epoch}` },
        correlationId:               { S: correlationId },
        transactionId:               { S: transactionId },
        createdAt:                   { S: new Date(epoch).toISOString() },
        entityId:                    { S: String(broker.entityId) },
        contactId:                   { S: String(broker.contactId) },
        xmlSha256:                   { S: xmlSha256 },
        xmlLength:                   { N: String(mismoXml.length) },
        loanStatus:                  { S: 'Pending Webhook' },
        pathVersion:                 { S: 'v2' },
        sourceRecordId:              { S: body?.salesforceContext?.recordId || '' },
        sourceObjectApi:             { S: body?.salesforceContext?.objectApi || 'Lead' }
      };
      if (broker.alternativeContactId) item.alternativeContactId = { S: String(broker.alternativeContactId) };
      if (sfOrgId)        item.salesforceOrgId      = { S: String(sfOrgId) };
      if (sfInstanceUrl)  item.salesforceInstanceUrl = { S: String(sfInstanceUrl) };
      await ddb.send(new PutItemCommand({ TableName: LOAN_METADATA_TABLE, Item: item }));
      log('info', 'ddb_metadata_written', { correlationId, transactionIdMasked: mask(transactionId, 6), sfOrgIdMasked: mask(sfOrgId || '', 6), sfInstanceUrl: sfInstanceUrl || null });
    } catch (eDdb) {
      // Don't fail the import if DDB write fails — the loan was still accepted at UWM.
      // The webhook will land at the legacy hardcode (prod) instead of QA, but that's
      // the existing baseline behavior, not a regression.
      log('error', 'ddb_metadata_write_failed', { correlationId, error: String(eDdb?.message || eDdb) });
    }

    // V3 p.177: 200 here means "request accepted." Final loan number arrives via webhook.
    return respond(200, {
      success: true,
      accepted: true,
      correlationId,
      transactionId,
      status: 'Pending Webhook',
      message: 'UWM import request accepted. Loan number will populate when UWM webhook fires.',
      v2: true
    }, origin);
  } catch (e) {
    log('error', 'unhandled_exception', { correlationId, message: e.message, stack: e.stack?.slice(0, 1500) });
    return fail(500, 'INTERNAL_ERROR', e.message || 'Unhandled error', [], origin, { correlationId });
  }
}

// ── Validation + unwrap helpers ──────────────────────────────────────────

function validatePayload(b) {
  const m = [];
  if (!b || typeof b !== 'object') { m.push('body'); return m; }
  if (b.action !== 'import') m.push('action=import');
  const p = b.payload || {};
  const br = p.borrower || {};
  if (!br.firstName) m.push('borrower.firstName');
  if (!br.lastName) m.push('borrower.lastName');
  if (!br.email) m.push('borrower.email');
  if (!br.phone) m.push('borrower.phone');
  if (!br.ssn || String(br.ssn).replace(/\D/g, '').length !== 9) m.push('borrower.ssn (9 digits)');
  const pr = p.property || {};
  if (!pr.street) m.push('property.street');
  if (!pr.city) m.push('property.city');
  if (!pr.state) m.push('property.state');
  if (!pr.zip) m.push('property.zip');
  const ln = p.loan || {};
  if (!['Purchase', 'Refinance'].includes(ln.purpose)) m.push('loan.purpose (Purchase|Refinance)');
  if (typeof ln.creditScore !== 'number' || ln.creditScore < 300 || ln.creditScore > 850) m.push('loan.creditScore (300-850)');
  if (!ln.estimatedClosingDate || !/^\d{4}-\d{2}-\d{2}$/.test(ln.estimatedClosingDate)) m.push('loan.estimatedClosingDate (YYYY-MM-DD)');
  return m;
}

function unwrapBroker(resp) {
  if (!resp || resp.__invokeFailed) return null;
  // Tolerate several shapes
  if (resp.entityId && resp.contactId) return resp;
  if (resp.data && resp.data.entityId && resp.data.contactId) return resp.data;
  if (resp.broker && resp.broker.entityId && resp.broker.contactId) return resp.broker;
  // Existing uwm-broker-identity Lambda shape (best guess from BrokerIdentityService.cls):
  // { entityId, contactId, branchEntityId, headquartersEntityId, brokerName, branchName, correspondent, accountExecutive, isFallback }
  return null;
}

function unwrapMismo(resp) {
  if (!resp || resp.__invokeFailed) return null;
  // The legacy uwmMismoXmlGeneratorLambda returns success at top with `.xml`
  // (string starting with '<MESSAGE...'). On failure it returns
  // {success:false, validation:{isValid:false, errors:[...]}} with no xml.
  // It may also be wrapped in an API-GW envelope with .body string.
  const tryShapes = (obj) => {
    if (!obj) return null;
    if (typeof obj.xml === 'string' && obj.xml.startsWith('<')) return obj.xml;
    if (obj.data && typeof obj.data.xml === 'string') return obj.data.xml;
    if (typeof obj.mismoXml === 'string') return obj.mismoXml;
    return null;
  };
  const direct = tryShapes(resp);
  if (direct) return direct;
  if (typeof resp.body === 'string') {
    try { return tryShapes(JSON.parse(resp.body)); } catch { /* not JSON */ }
  }
  return null;
}

function extractMismoErrors(resp) {
  if (!resp) return [];
  // Look for validation.errors first (the legacy MISMO Lambda's actual shape),
  // then fall back to top-level errors[].
  const collect = (obj) => {
    if (!obj) return null;
    if (obj.validation && Array.isArray(obj.validation.errors)) return obj.validation.errors;
    if (Array.isArray(obj.errors)) return obj.errors;
    if (obj.data && obj.data.validation && Array.isArray(obj.data.validation.errors)) return obj.data.validation.errors;
    if (obj.data && Array.isArray(obj.data.errors)) return obj.data.errors;
    return null;
  };
  let errs = collect(resp);
  if (!errs && typeof resp.body === 'string') {
    try { errs = collect(JSON.parse(resp.body)); } catch { /* not JSON */ }
  }
  if (!errs && resp.detail) {
    errs = collect(resp.detail);
  }
  return errs || [];
}
