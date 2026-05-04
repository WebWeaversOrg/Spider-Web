// src/functions/loan-import/index.js
const { getAccessToken } = require('./shared/auth');
const { buildMismoLoanXml } = require('./shared/mismo-builder');
const { json } = require('./shared/response');
const { getConfig } = require('./shared/config');
const http = require('./shared/http');

async function getBrokerInfo(accessToken, cfg) {
    const response = await http.get(cfg.uwm.brokerInfoUrl, {
        headers: { Authorization: `Bearer ${accessToken}` }
    });
    return response.data?.data || response.data;
}

function determineEaseLinks({ obfuscatedLoanRecordId, obfuscatedLenderDatabaseId }) {
    if (!obfuscatedLoanRecordId || !obfuscatedLenderDatabaseId) {
        return null;
    }

    return {
        loanInformation: `https://ease.uwm.com/loans/${obfuscatedLenderDatabaseId}/${obfuscatedLoanRecordId}`,
        productsAndPricing: `https://ease.uwm.com/loans/${obfuscatedLenderDatabaseId}/${obfuscatedLoanRecordId}/pricing`,
        conditions: `https://ease.uwm.com/loans/${obfuscatedLenderDatabaseId}/${obfuscatedLoanRecordId}/conditions`,
        aus: `https://ease.uwm.com/loans/${obfuscatedLenderDatabaseId}/${obfuscatedLoanRecordId}/aus`
    };
}

/**
 * Checks whether a UWM error response indicates the loan was already imported.
 * UWM may return 409 Conflict or include "already imported/exists/duplicate" in
 * the message body. When detected, we treat it as a soft success so Salesforce
 * can proceed with Lead→Opportunity conversion.
 */
function isAlreadyImported(status, errorData) {
    if (status === 409) return true;

    const msg = typeof errorData === 'string'
        ? errorData
        : (errorData?.message || errorData?.Message || errorData?.error || '');

    return /already\s*(imported|exists?|submitted|created)|duplicate\s*loan/i.test(msg);
}

/**
 * Extracts loan identifiers from a UWM response object, checking both
 * PascalCase (UWM standard) and camelCase variants.
 */
function extractLoanData(data) {
    if (!data || typeof data !== 'object') return {};
    return {
        transactionId: data.TransactionId || data.transactionId || null,
        loanNumber: data.LoanNumber || data.loanNumber || data.UWMLoanNumber || null,
        obfuscatedLoanRecordId: data.ObfuscatedLoanRecordId || data.obfuscatedLoanRecordId || null,
        obfuscatedLenderDatabaseId: data.ObfuscatedLenderDatabaseId || data.obfuscatedLenderDatabaseId || null
    };
}

exports.handler = async (event) => {
    let entityId, contactId, alternativeContactId;

    try {
        const body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || event);

        const cfg = await getConfig();
        const token = await getAccessToken();
        const brokerInfoRaw = await getBrokerInfo(token.access_token, cfg);
        // UWM returns an array of broker associations; grab the first entry
        const brokerInfo = Array.isArray(brokerInfoRaw) ? brokerInfoRaw[0] : brokerInfoRaw;
        console.log('loan-import: brokerInfo resolved', { entityId: brokerInfo?.entityId, branchCount: brokerInfo?.branches?.length });

        const xml = body.mismoXml || buildMismoLoanXml(body);

        // V3 doc: use branch entityId/contactId when branches exist; fall back to root only if no branches
        const branch = (brokerInfo?.branches || [])[0] || null;
        entityId = body.entityId || (branch ? branch.entityId : null) || brokerInfo?.entityId || brokerInfo?.EntityId;
        contactId = body.contactId || (branch ? (branch.contacts?.[0]?.contactId || branch.accountExecutive?.contactId) : null) || brokerInfo?.contactId || brokerInfo?.ContactId;
        alternativeContactId =
            body.alternativeContactId ||
            brokerInfo?.alternativeContactId ||
            brokerInfo?.AlternativeContactId;

        const authHeader = { Authorization: `Bearer ${token.access_token}` };
        const apiBase = process.env.UWM_API_BASE_URL || 'https://api.uwm.com';

        // ── V3 Step 1: Create transactionId & SAS URI ────────────────
        console.log('loan-import: step 1 — creating transactionId + SAS URI', { apiBase });
        const txnResponse = await http.post(
            `${apiBase}/public/v1/transactions`,
            null,
            { headers: authHeader }
        );
        const txnData = txnResponse.data?.data || txnResponse.data || {};
        const transactionId = txnData.transactionId;
        const sasUri = txnData.uri;
        const fileName = txnData.fileName;

        if (!transactionId || !sasUri) {
            throw new Error(`Step 1 failed: no transactionId or SAS URI. Response: ${JSON.stringify(txnResponse.data)}`);
        }
        console.log('loan-import: step 1 done', { transactionId, fileName });

        // ── V3 Step 2: Upload XML to Azure Blob Storage ──────────────
        console.log('loan-import: step 2 — uploading XML to Azure Blob');
        const blobResponse = await http.put(sasUri, xml, {
            headers: {
                'x-ms-blob-type': 'BlockBlob',
                'Content-Type': 'application/xml'
            }
        });
        if (blobResponse.status !== 201 && blobResponse.status !== 200) {
            throw new Error(`Step 2 failed: Azure Blob upload returned ${blobResponse.status}`);
        }
        console.log('loan-import: step 2 done — XML uploaded to Azure');

        // ── V3 Step 3: Scan XML content & format ─────────────────────
        console.log('loan-import: step 3 — scanning XML', { entityId, contactId, alternativeContactId });
        const loanOriginatorType = body.loanOriginatorType || 'Broker';
        // Default Correspondent → BranchNotCorrespondent. loan-import is invoked directly by API Gateway
        // (not via the orchestrator), so it must own this default for the NEXA-as-Correspondent path.
        const correspondentReason = body.correspondentReason
            || (loanOriginatorType === 'Correspondent' ? 'BranchNotCorrespondent' : null);
        const scanBody = {
            entityId: String(entityId),
            contactId: String(contactId),
            loanOriginatorType,
            lockAndShop: false,
            teamMemberLoan: false
        };
        if (correspondentReason && loanOriginatorType === 'Correspondent') scanBody.correspondentReason = correspondentReason;
        if (alternativeContactId) {
            scanBody.alternativeContactId = String(alternativeContactId);
        }
        if (body.loName) scanBody.name = body.loName;
        if (body.loEmail) scanBody.email = body.loEmail;

        const scanResponse = await http.post(
            `${apiBase}/public/v1/transactions/${transactionId}/scan-result`,
            scanBody,
            { headers: { ...authHeader, 'Content-Type': 'application/json' } }
        );
        const scanData = scanResponse.data || {};
        console.log('loan-import: step 3 done', {
            success: scanData.success,
            validationErrors: scanData.validationErrors ? 'present' : 'none'
        });

        if (scanData.validationErrors) {
            return json(400, {
                success: false,
                error: 'XML validation failed during scan',
                validationErrors: scanData.validationErrors,
                transactionId,
                entityId,
                contactId
            });
        }

        // ── V3 Step 4: Create loan in pipeline ──────────────────────
        console.log('loan-import: step 4 — creating loan in pipeline');
        const importResponse = await http.post(
            `${apiBase}/public/v1/transactions/${transactionId}`,
            null,
            { headers: authHeader }
        );
        const importData = importResponse.data || {};
        console.log('loan-import: step 4 done', {
            message: importData.message,
            transactionId: importData.transactionId || transactionId
        });

        const loan = extractLoanData(importData);
        // Use the transactionId from step 1 (UWM's, not ours)
        loan.transactionId = loan.transactionId || importData.transactionId || transactionId;

        const easeLinks = determineEaseLinks({
            obfuscatedLoanRecordId: loan.obfuscatedLoanRecordId,
            obfuscatedLenderDatabaseId: loan.obfuscatedLenderDatabaseId
        });

        return json(200, {
            success: true,
            ok: true,
            imported: true,
            alreadyExisted: false,
            transactionId: loan.transactionId,
            loanNumber: loan.loanNumber,
            obfuscatedLoanRecordId: loan.obfuscatedLoanRecordId,
            obfuscatedLenderDatabaseId: loan.obfuscatedLenderDatabaseId,
            loanUrl: easeLinks?.loanInformation || null,
            easeLinks,
            entityId,
            contactId,
            alternativeContactId: alternativeContactId || null,
            normalizedResponse: {
                transactionId: loan.transactionId,
                loanNumber: loan.loanNumber,
                obfuscatedLoanRecordId: loan.obfuscatedLoanRecordId,
                obfuscatedLenderDatabaseId: loan.obfuscatedLenderDatabaseId,
                easeLinks,
                raw: importData
            }
        });
    } catch (error) {
        const status = error.response?.status;
        const errorData = error.response?.data || {};

        // Explicit CloudWatch logging so failures surface in logs, not just in
        // the response body. Without this, the function appeared to "silently
        // exit" because the catch returned a json() response without logging.
        // Redact secrets/tokens from any nested error context before logging.
        const redact = (obj) => {
            if (!obj || typeof obj !== 'object') return obj;
            return Object.fromEntries(
                Object.entries(obj).filter(([k]) => !/auth|token|secret|password|bearer/i.test(k))
            );
        };
        console.error('loan-import: caught error', {
            message: error?.message,
            httpStatus: status || null,
            errorType: error?.name || null,
            errorCode: error?.code || null,
            url: error?.config?.url || error?.request?.path || null,
            errorData: redact(typeof errorData === 'object' ? errorData : { detail: String(errorData) }),
            stack: error?.stack
        });

        // If UWM says the loan already exists, treat as success so SF
        // can proceed with Lead → Opportunity conversion.
        if (isAlreadyImported(status, errorData)) {
            const loan = extractLoanData(typeof errorData === 'object' ? errorData : {});

            const easeLinks = determineEaseLinks({
                obfuscatedLoanRecordId: loan.obfuscatedLoanRecordId,
                obfuscatedLenderDatabaseId: loan.obfuscatedLenderDatabaseId
            });

            return json(200, {
                success: true,
                ok: true,
                imported: true,
                alreadyExisted: true,
                transactionId: loan.transactionId,
                loanNumber: loan.loanNumber,
                obfuscatedLoanRecordId: loan.obfuscatedLoanRecordId,
                obfuscatedLenderDatabaseId: loan.obfuscatedLenderDatabaseId,
                loanUrl: easeLinks?.loanInformation || null,
                easeLinks,
                entityId: entityId || null,
                contactId: contactId || null,
                message: 'Loan was already imported in UWM. Returning existing data.',
                normalizedResponse: {
                    transactionId: loan.transactionId,
                    loanNumber: loan.loanNumber,
                    obfuscatedLoanRecordId: loan.obfuscatedLoanRecordId,
                    obfuscatedLenderDatabaseId: loan.obfuscatedLenderDatabaseId,
                    easeLinks,
                    raw: errorData
                }
            });
        }

        return json(status || 500, {
            success: false,
            ok: false,
            imported: false,
            message: 'Loan import failed',
            error: typeof errorData === 'object' ? errorData : { detail: errorData || error.message }
        });
    }
};