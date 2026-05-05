/**
 * /documents routes
 * 
 * POST /documents/upload-url      — Get S3 presigned PUT URL + documentId
 * POST /documents/confirm         — Mark upload complete, trigger SF sync
 * GET  /documents                 — List caller's documents
 * GET  /documents/:documentId     — Get presigned download URL for one doc
 * DELETE /documents/:documentId   — Soft-delete a document
 * 
 * Document type enum:
 *   id | income | insurance | ssn | mortgage | other
 * 
 * Linkage:
 *   Every document record stores { userId, sfRecordId, sfRecordType, inviteToken, email }
 *   The SF sync uses sfRecordId to upsert a ContentDocumentLink on the Lead/Opportunity.
 *   When an LO opens the record in SF, a SOQL query filters by sfRecordId → they only
 *   see documents for THAT specific borrower file.
 * 
 * PDF conversion:
 *   Non-PDF uploads are put in an S3 "inbox/" prefix.
 *   An S3 Event → Lambda triggers pdf-converter.js (LibreOffice/Ghostscript layer)
 *   which converts and writes to "documents/" prefix, then calls /documents/confirm.
 *   Pure PDF uploads skip conversion and go straight to documents/.
 */

'use strict';

const router = require('express').Router();
const { body, param, validationResult } = require('express-validator');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const s3 = require('../lib/s3');
const db = require('../lib/db');
const sf = require('../lib/salesforce');
const { requireAuth } = require('../middleware/requireAuth');
const { asyncWrap } = require('../middleware/asyncWrap');

const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'image/heic',
  'image/webp',
];

const DOC_TYPES = ['id', 'income', 'insurance', 'ssn', 'mortgage', 'other'];

// All document routes require a valid JWT access token
router.use(requireAuth);

// ─── POST /documents/upload-url ───────────────────────────────────────────────
// Returns a presigned S3 PUT URL. The client uploads directly to S3 — the file
// never touches this API server, keeping costs and latency low.
router.post('/upload-url', [
  body('fileName').trim().notEmpty().isLength({ max: 255 }),
  body('mimeType').isIn(ALLOWED_MIME_TYPES),
  body('fileSize').isInt({ min: 1, max: 50 * 1024 * 1024 }), // 50MB max
  body('docType').isIn(DOC_TYPES),
  body('note').optional().trim().isLength({ max: 500 }),
], asyncWrap(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

  const { fileName, mimeType, fileSize, docType, note } = req.body;
  const user = req.user; // injected by requireAuth

  // Validate: "other" type requires a note
  if (docType === 'other' && (!note || note.trim().length < 3)) {
    return res.status(422).json({ error: 'A description is required for "Other" document type.' });
  }

  const documentId = uuidv4();
  const isPdf = mimeType === 'application/pdf';
  const ext = path.extname(fileName).toLowerCase() || '.bin';

  // Non-PDF files go to inbox/ for Lambda conversion; PDF goes straight to documents/
  const s3Key = isPdf
    ? `documents/${user.sfRecordId}/${documentId}${ext}`
    : `inbox/${user.sfRecordId}/${documentId}${ext}`;

  const presignedUrl = await s3.getPresignedPutUrl({
    bucket: process.env.S3_DOCS_BUCKET,
    key: s3Key,
    mimeType,
    expiresIn: 300, // 5 minutes to complete the upload
    maxBytes: fileSize,
    metadata: {
      'x-amz-meta-document-id': documentId,
      'x-amz-meta-user-id': user.userId,
      'x-amz-meta-sf-record-id': user.sfRecordId,
    },
  });

  // Create a pending document record in DynamoDB
  await db.createDocument({
    documentId,
    userId: user.userId,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    sfRecordId: user.sfRecordId,
    sfRecordType: user.sfRecordType,
    sfOrgId: user.sfOrgId,
    docType,
    note: note || null,
    originalFileName: fileName,
    // finalFileName set after conversion (or same as original if PDF)
    finalFileName: isPdf ? fileName : fileName.replace(/\.[^.]+$/, '_converted.pdf'),
    s3Key,
    mimeType,
    fileSize,
    status: 'pending', // → 'available' after confirm
    needsConversion: !isPdf,
    uploadedAt: new Date().toISOString(),
    sfSynced: false,
  });

  return res.json({
    documentId,
    presignedUrl,
    needsConversion: !isPdf,
    finalFileName: isPdf ? fileName : fileName.replace(/\.[^.]+$/, '_converted.pdf'),
  });
}));

// ─── POST /documents/confirm ──────────────────────────────────────────────────
// Called by the client after a successful S3 PUT (for PDFs), OR by the
// pdf-converter Lambda after conversion completes (for non-PDFs).
// This is the trigger point for Salesforce sync.
router.post('/confirm', [
  body('documentId').isUUID(),
  // Internal Lambda calls pass a shared secret instead of a user JWT
  body('internalSecret').optional(),
], asyncWrap(async (req, res) => {
  const { documentId, internalSecret, convertedS3Key } = req.body;

  // Allow internal Lambda calls to confirm without user auth
  const isInternalCall = internalSecret === process.env.INTERNAL_LAMBDA_SECRET;
  if (!isInternalCall && req.user?.userId === undefined) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }

  const doc = await db.getDocument(documentId);
  if (!doc) return res.status(404).json({ error: 'Document not found.' });

  // If coming from user, verify they own this document
  if (!isInternalCall && doc.userId !== req.user.userId) {
    return res.status(403).json({ error: 'Forbidden.' });
  }

  // Update document to available status
  const updates = {
    status: 'available',
    confirmedAt: new Date().toISOString(),
  };
  if (convertedS3Key) {
    // Converter Lambda passes back the final S3 key of the converted PDF
    updates.s3Key = convertedS3Key;
  }

  await db.updateDocument(documentId, updates);

  // ── Sync to Salesforce ────────────────────────────────────────────────────
  // We do this async so the client response isn't blocked by SF latency.
  // If SF sync fails, a CloudWatch alarm + retry Lambda handles it.
  syncToSalesforce(doc, updates).catch((err) => {
    console.error('[sf-sync] failed for doc', documentId, err.message);
    // Mark for retry
    db.updateDocument(documentId, { sfSyncError: err.message, sfSyncRetryAt: Date.now() + 60000 });
  });

  return res.json({ message: 'Document confirmed.', documentId });
}));

// ─── GET /documents ───────────────────────────────────────────────────────────
router.get('/', asyncWrap(async (req, res) => {
  const user = req.user;

  // Fetch all docs for this user's SF record (includes co-borrower docs if
  // the co-borrower was invited from the same SF record)
  const docs = await db.getDocumentsByRecord(user.sfRecordId);

  // Filter to only available docs, strip S3 keys from client response
  const safe = docs
    .filter((d) => d.status === 'available')
    .map(({ s3Key, ...rest }) => rest) // don't expose internal S3 paths
    .sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));

  return res.json({ documents: safe, total: safe.length });
}));

// ─── GET /documents/:documentId ───────────────────────────────────────────────
// Returns a short-lived presigned GET URL for viewing/downloading the doc
router.get('/:documentId', [
  param('documentId').isUUID(),
], asyncWrap(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(422).json({ errors: errors.array() });

  const doc = await db.getDocument(req.params.documentId);
  if (!doc) return res.status(404).json({ error: 'Not found.' });
  if (doc.sfRecordId !== req.user.sfRecordId) return res.status(403).json({ error: 'Forbidden.' });
  if (doc.status !== 'available') return res.status(400).json({ error: 'Document not yet available.' });

  const downloadUrl = await s3.getPresignedGetUrl({
    bucket: process.env.S3_DOCS_BUCKET,
    key: doc.s3Key,
    expiresIn: 300,
    fileName: doc.finalFileName,
  });

  return res.json({ downloadUrl, document: { ...doc, s3Key: undefined } });
}));

// ─── DELETE /documents/:documentId ───────────────────────────────────────────
router.delete('/:documentId', [
  param('documentId').isUUID(),
], asyncWrap(async (req, res) => {
  const doc = await db.getDocument(req.params.documentId);
  if (!doc) return res.status(404).json({ error: 'Not found.' });
  if (doc.userId !== req.user.userId) return res.status(403).json({ error: 'Forbidden.' });

  await db.updateDocument(req.params.documentId, {
    status: 'deleted',
    deletedAt: new Date().toISOString(),
  });

  return res.json({ message: 'Document removed.' });
}));

// ─── Internal: Salesforce sync ────────────────────────────────────────────────
async function syncToSalesforce(doc, updates) {
  const finalKey = updates.s3Key || doc.s3Key;

  // Get a short-lived download URL to pass to SF Files API
  const downloadUrl = await s3.getPresignedGetUrl({
    bucket: process.env.S3_DOCS_BUCKET,
    key: finalKey,
    expiresIn: 3600, // SF has 1hr to fetch it
    fileName: doc.finalFileName,
  });

  await sf.upsertDocumentToRecord({
    sfRecordId: doc.sfRecordId,
    sfRecordType: doc.sfRecordType,
    documentId: doc.documentId,
    fileName: doc.finalFileName,
    docType: doc.docType,
    note: doc.note,
    downloadUrl,
    uploaderEmail: doc.email,
    uploaderName: `${doc.firstName} ${doc.lastName}`,
    uploadedAt: doc.uploadedAt,
  });

  await db.updateDocument(doc.documentId, {
    sfSynced: true,
    sfSyncedAt: new Date().toISOString(),
  });
}

module.exports = router;
