/**
 * lib/salesforce.js
 * 
 * Syncs uploaded documents back to Salesforce using the SF Files (ContentDocument)
 * API, linking each file to the originating Lead or Opportunity record.
 * 
 * Flow:
 *   1. Get/refresh OAuth token via Connected App Client Credentials flow
 *   2. Create ContentVersion (the actual file record in SF)
 *   3. Retrieve auto-created ContentDocument ID
 *   4. Create ContentDocumentLink tying the ContentDocument to the Lead/Opp
 *   5. (Optional) Update a custom object "Nexa_Document__c" for LO dashboard querying
 * 
 * Authentication:
 *   SF Connected App → Client Credentials OAuth (server-to-server)
 *   Credentials stored in AWS Secrets Manager as:
 *     nexa/salesforce/clientId
 *     nexa/salesforce/clientSecret
 *     nexa/salesforce/instanceUrl   (e.g. https://nexalending.my.salesforce.com)
 */

'use strict';

const axios = require('axios');
const { getSecret } = require('./secrets');

// Module-level token cache (warm across Lambda invocations in the same container)
let _tokenCache = null;

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * upsertDocumentToRecord
 * Creates or updates a Salesforce ContentVersion + ContentDocumentLink for one
 * uploaded document.
 *
 * @param {Object} params
 * @param {string} params.sfRecordId        - Lead or Opportunity ID (15 or 18 char)
 * @param {string} params.sfRecordType      - 'Lead' | 'Opportunity'
 * @param {string} params.documentId        - Internal UUID
 * @param {string} params.fileName          - Final filename (always .pdf)
 * @param {string} params.docType           - id | income | insurance | ssn | mortgage | other
 * @param {string|null} params.note         - Borrower note (for 'other' type)
 * @param {string} params.downloadUrl       - Presigned S3 URL for SF to fetch
 * @param {string} params.uploaderEmail     - Borrower email
 * @param {string} params.uploaderName      - Borrower full name
 * @param {string} params.uploadedAt        - ISO timestamp
 */
async function upsertDocumentToRecord(params) {
  const { token, instanceUrl } = await getAccessToken();

  const {
    sfRecordId, sfRecordType, documentId,
    fileName, docType, note,
    downloadUrl, uploaderEmail, uploaderName, uploadedAt,
  } = params;

  // ── Step 1: Fetch the file bytes from S3 (presigned URL) ─────────────────
  // SF's ContentVersion API accepts Base64-encoded file content.
  const fileResponse = await axios.get(downloadUrl, { responseType: 'arraybuffer' });
  const base64Content = Buffer.from(fileResponse.data).toString('base64');

  // ── Step 2: Create ContentVersion ────────────────────────────────────────
  const cvPayload = {
    Title: fileName,
    PathOnClient: fileName,
    VersionData: base64Content,
    // Custom fields on ContentVersion (add these to your SF org)
    Nexa_Document_Type__c: DOC_TYPE_LABELS[docType] || 'Other',
    Nexa_Document_Note__c: note || '',
    Nexa_Portal_Document_Id__c: documentId,    // unique external ID for upsert
    Nexa_Uploader_Email__c: uploaderEmail,
    Nexa_Uploader_Name__c: uploaderName,
    Nexa_Uploaded_At__c: uploadedAt,
    Nexa_SF_Record_Id__c: sfRecordId,
  };

  const cvResponse = await sfPost(token, instanceUrl, '/services/data/v59.0/sobjects/ContentVersion', cvPayload);
  const contentVersionId = cvResponse.id;

  // ── Step 3: Retrieve ContentDocumentId from the ContentVersion ────────────
  const cvDetail = await sfGet(
    token, instanceUrl,
    `/services/data/v59.0/sobjects/ContentVersion/${contentVersionId}?fields=ContentDocumentId`
  );
  const contentDocumentId = cvDetail.ContentDocumentId;

  // ── Step 4: Link ContentDocument to the Lead or Opportunity ──────────────
  // Check if link already exists (re-upload scenario)
  const existingLinks = await sfGet(
    token, instanceUrl,
    `/services/data/v59.0/query?q=${encodeURIComponent(
      `SELECT Id FROM ContentDocumentLink WHERE ContentDocumentId='${contentDocumentId}' AND LinkedEntityId='${sfRecordId}'`
    )}`
  );

  if (existingLinks.totalSize === 0) {
    await sfPost(token, instanceUrl, '/services/data/v59.0/sobjects/ContentDocumentLink', {
      ContentDocumentId: contentDocumentId,
      LinkedEntityId: sfRecordId,
      ShareType: 'V',        // Viewer access — LO can see but not edit
      Visibility: 'AllUsers',
    });
  }

  // ── Step 5: Upsert custom Nexa_Document__c record ─────────────────────────
  // This custom object powers the LO-facing Document Hub component in SF.
  // Upsert by external ID (Nexa_Portal_Document_Id__c) so re-uploads don't dupe.
  await sfPatch(
    token, instanceUrl,
    `/services/data/v59.0/sobjects/Nexa_Document__c/Nexa_Portal_Document_Id__c/${documentId}`,
    {
      Name: fileName,
      Nexa_Document_Type__c: DOC_TYPE_LABELS[docType] || 'Other',
      Nexa_Document_Note__c: note || '',
      Nexa_Portal_Document_Id__c: documentId,
      Nexa_Content_Document_Id__c: contentDocumentId,
      Nexa_Uploader_Email__c: uploaderEmail,
      Nexa_Uploader_Name__c: uploaderName,
      Nexa_Uploaded_At__c: uploadedAt,
      Nexa_SF_Record_Id__c: sfRecordId,
      Nexa_Record_Type__c: sfRecordType,
    }
  );

  console.log(`[sf-sync] doc ${documentId} linked to ${sfRecordType} ${sfRecordId}`);
  return { contentVersionId, contentDocumentId };
}

// ─── OAuth token management ───────────────────────────────────────────────────

async function getAccessToken() {
  // Return cached token if still valid (5-minute buffer)
  if (_tokenCache && _tokenCache.expiresAt > Date.now() + 300_000) {
    return { token: _tokenCache.token, instanceUrl: _tokenCache.instanceUrl };
  }

  const [clientId, clientSecret, instanceUrl] = await Promise.all([
    getSecret('nexa/salesforce/clientId'),
    getSecret('nexa/salesforce/clientSecret'),
    getSecret('nexa/salesforce/instanceUrl'),
  ]);

  const params = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_secret: clientSecret,
  });

  const response = await axios.post(`${instanceUrl}/services/oauth2/token`, params.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });

  const expiresIn = response.data.expires_in ?? 7200; // SF tokens typically last 2h
  _tokenCache = {
    token: response.data.access_token,
    instanceUrl: response.data.instance_url || instanceUrl,
    expiresAt: Date.now() + expiresIn * 1000,
  };

  return { token: _tokenCache.token, instanceUrl: _tokenCache.instanceUrl };
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────

async function sfPost(token, instanceUrl, path, data) {
  const resp = await axios.post(`${instanceUrl}${path}`, data, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  return resp.data;
}

async function sfGet(token, instanceUrl, path) {
  const resp = await axios.get(`${instanceUrl}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return resp.data;
}

async function sfPatch(token, instanceUrl, path, data) {
  await axios.patch(`${instanceUrl}${path}`, data, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
}

// ─── Constants ────────────────────────────────────────────────────────────────

const DOC_TYPE_LABELS = {
  id: 'ID / Driver\'s License',
  income: 'Income Documents',
  insurance: 'Homeowners Insurance',
  ssn: 'Social Security Card',
  mortgage: 'Mortgage Statement',
  other: 'Other',
};

module.exports = { upsertDocumentToRecord };
