/**
 * NexaDocUploaderController
 *
 * Handles chunked file upload from the nexaDocUploader LWC.
 * For non-PDF files, calls an AWS Lambda function to convert to PDF,
 * then stores the result as a ContentVersion linked to the target record.
 *
 * Named Credential required: NexaDocConverterLambda
 *   → Endpoint: https://vkeftq1mj1.execute-api.us-east-2.amazonaws.com/prod
 */
public with sharing class NexaDocUploaderController {

    // ─── Upload & Convert ────────────────────────────────────────────────────

    /**
     * Called per-chunk from the LWC.
     * Returns the ContentDocumentId on the final chunk, staging CV Id otherwise.
     */
    @AuraEnabled
    public static String uploadAndConvert(
        String recordId,
        String fileName,
        String base64Data,
        String contentType,
        Boolean isLastChunk,
        Integer chunkNumber,
        String attachId,
        String description
    ) {
        try {
            if (chunkNumber == 0) {
                // First chunk — create new ContentVersion
                ContentVersion cv = new ContentVersion();
                cv.Title                  = stripExtension(fileName);
                cv.PathOnClient           = fileName;
                cv.VersionData            = EncodingUtil.base64Decode(base64Data);
                cv.ContentLocation        = 'S';
                cv.FirstPublishLocationId = recordId;
                if (String.isNotBlank(description)) cv.Description = description;
                insert cv;
                attachId = cv.Id;
            } else {
                // Subsequent chunks — fetch existing, combine blobs, re-insert
                ContentVersion existing = [
                    SELECT Id, VersionData, Title, PathOnClient, ContentDocumentId
                    FROM ContentVersion
                    WHERE Id = :attachId
                    LIMIT 1
                ];

                Blob combined = blobConcat(existing.VersionData, EncodingUtil.base64Decode(base64Data));

                ContentVersion replacement = new ContentVersion();
                replacement.Title             = existing.Title;
                replacement.PathOnClient      = existing.PathOnClient;
                replacement.VersionData       = combined;
                replacement.ContentLocation   = 'S';
                replacement.ContentDocumentId = existing.ContentDocumentId;
                insert replacement;

                attachId = replacement.Id;
            }

            // Not the final chunk — return staging ID for next round
            if (!isLastChunk) {
                return attachId;
            }

            // Final chunk — if not PDF, enqueue async conversion.
            // DML already happened above so callouts are blocked in this
            // transaction. The Queueable runs in a fresh transaction where
            // callouts are allowed. The LWC sees the original file immediately;
            // the PDF appears within seconds via the async job.
            String ext = getExtension(fileName).toLowerCase();
            if (ext != 'pdf') {
                System.enqueueJob(new PdfConversionJob(attachId, fileName, recordId));
            }

            // Return the ContentDocumentId of the uploaded file
            ContentVersion finalCv = [
                SELECT ContentDocumentId FROM ContentVersion WHERE Id = :attachId LIMIT 1
            ];
            return finalCv.ContentDocumentId;

        } catch (AuraHandledException e) {
            throw e;
        } catch (Exception e) {
            throw new AuraHandledException('Upload failed: ' + e.getMessage());
        }
    }

    // ─── PDF Conversion ──────────────────────────────────────────────────────

    /**
     * POSTs the staged file to AWS Lambda for LibreOffice conversion.
     * Deletes the original non-PDF staging document after successful conversion.
     * Returns the new ContentVersion Id of the converted PDF.
     */
    private static String convertToPdf(String stagingCvId, String originalFileName, String recordId) {
        ContentVersion staged = [
            SELECT VersionData, ContentDocumentId
            FROM ContentVersion
            WHERE Id = :stagingCvId
            LIMIT 1
        ];

        // Build Lambda payload
        Map<String, Object> payload = new Map<String, Object>{
            'fileName'   => originalFileName,
            'fileExt'    => getExtension(originalFileName).toLowerCase(),
            'fileBase64' => EncodingUtil.base64Encode(staged.VersionData)
        };

        HttpRequest req = new HttpRequest();
        req.setEndpoint('callout:NexaDocConverterLambda/convert');
        req.setMethod('POST');
        req.setHeader('Content-Type', 'application/json');
        req.setBody(JSON.serialize(payload));
        req.setTimeout(120000);

        HttpResponse res = new Http().send(req);

        if (res.getStatusCode() != 200) {
            throw new AuraHandledException(
                'PDF conversion failed (HTTP ' + res.getStatusCode() + '): ' + res.getBody()
            );
        }

        Map<String, Object> responseMap = (Map<String, Object>) JSON.deserializeUntyped(res.getBody());
        String pdfBase64 = (String) responseMap.get('pdfBase64');

        if (String.isBlank(pdfBase64)) {
            throw new AuraHandledException('PDF conversion returned an empty result from Lambda.');
        }

        // Store converted PDF as a new ContentVersion linked to the record
        ContentVersion pdfCv = new ContentVersion();
        pdfCv.Title                  = stripExtension(originalFileName) + ' (PDF)';
        pdfCv.PathOnClient           = stripExtension(originalFileName) + '.pdf';
        pdfCv.VersionData            = EncodingUtil.base64Decode(pdfBase64);
        pdfCv.ContentLocation        = 'S';
        pdfCv.FirstPublishLocationId = recordId;
        insert pdfCv;

        // Clean up the original non-PDF staging document
        if (staged.ContentDocumentId != null) {
            try {
                delete [SELECT Id FROM ContentDocument WHERE Id = :staged.ContentDocumentId];
            } catch (Exception e) {
                // Non-fatal — log but don't fail the upload
                System.debug('Warning: could not delete staging document: ' + e.getMessage());
            }
        }

        return pdfCv.Id;
    }

    // ─── Get Linked Files ────────────────────────────────────────────────────

    @AuraEnabled(cacheable=true)
    public static List<Map<String, Object>> getLinkedFiles(String recordId) {
        List<ContentDocumentLink> links = [
            SELECT ContentDocumentId
            FROM ContentDocumentLink
            WHERE LinkedEntityId = :recordId
            ORDER BY ContentDocument.CreatedDate DESC
            LIMIT 50
        ];
        Set<Id> docIds = new Set<Id>();
        for (ContentDocumentLink cdl : links) docIds.add(cdl.ContentDocumentId);
        if (docIds.isEmpty()) return new List<Map<String, Object>>();

        List<ContentVersion> versions = [
            SELECT Id, ContentDocumentId, Title, Description, FileType,
                   ContentSize, CreatedDate
            FROM ContentVersion
            WHERE ContentDocumentId IN :docIds
              AND IsLatest = true
            ORDER BY CreatedDate DESC
        ];

        // Get approval decisions for all documents in one query
        Set<String> docIdStrings = new Set<String>();
        for (Id did : docIds) docIdStrings.add(String.valueOf(did));

        Map<String, String> decisionMap = new Map<String, String>();
        for (Document_Review__c dr : [
            SELECT Content_Document_Id__c, Decision__c
            FROM Document_Review__c
            WHERE Content_Document_Id__c IN :docIdStrings
              AND Is_Decision__c = true
        ]) {
            decisionMap.put(dr.Content_Document_Id__c, dr.Decision__c);
        }

        List<Map<String, Object>> results = new List<Map<String, Object>>();
        for (ContentVersion cv : versions) {
            Map<String, Object> row = new Map<String, Object>();
            row.put('Id', cv.Id);
            row.put('ContentDocumentId', cv.ContentDocumentId);
            row.put('Title', cv.Title);
            row.put('FileType', cv.FileType);
            row.put('CreatedDate', cv.CreatedDate);
            String dec = decisionMap.get(String.valueOf(cv.ContentDocumentId));
            // Only Approved or Denied get color — everything else is no decision
            row.put('decision', (dec == 'Approved' || dec == 'Denied') ? dec : null);
            results.add(row);
        }
        return results;
    }

    @AuraEnabled
    public static void updateFileDetails(Id contentVersionId, String title, String description) {
        new FileDetailUpdater().doUpdate(contentVersionId, title, description);
    }

    private without sharing class FileDetailUpdater {
        public void doUpdate(Id cvId, String title, String description) {
            ContentVersion cv = [SELECT Id, Title, Description FROM ContentVersion WHERE Id = :cvId LIMIT 1];
            Boolean changed = false;
            if (String.isNotBlank(title) && title != cv.Title) {
                cv.Title = title;
                changed = true;
            }
            if (description != null && description != cv.Description) {
                cv.Description = description;
                changed = true;
            }
            if (changed) update cv;
        }
    }

    // ─── Utility ─────────────────────────────────────────────────────────────

    private static String getExtension(String fileName) {
        if (String.isBlank(fileName) || !fileName.contains('.')) return '';
        return fileName.substringAfterLast('.');
    }

    private static String stripExtension(String fileName) {
        if (String.isBlank(fileName) || !fileName.contains('.')) return fileName;
        return fileName.substringBeforeLast('.');
    }

    /**
     * Blob concatenation via hex encoding.
     * Hex has no padding/grouping — byte-level concatenation is always correct.
     * Previous base64 approach silently truncated files when b1's size wasn't
     * a multiple of 3 (padding chars caused the decoder to ignore b2 data).
     */
    private static Blob blobConcat(Blob b1, Blob b2) {
        return EncodingUtil.convertFromHex(
            EncodingUtil.convertToHex(b1) + EncodingUtil.convertToHex(b2)
        );
    }

    /**
     * Queueable job for async PDF conversion.
     * Runs in a separate transaction where callouts are allowed
     * (the upload transaction already did DML, blocking callouts).
     */
    public class PdfConversionJob implements Queueable, Database.AllowsCallouts {
        private String stagingCvId;
        private String originalFileName;
        private String recordId;

        public PdfConversionJob(String stagingCvId, String originalFileName, String recordId) {
            this.stagingCvId = stagingCvId;
            this.originalFileName = originalFileName;
            this.recordId = recordId;
        }

        public void execute(QueueableContext ctx) {
            try {
                convertToPdf(stagingCvId, originalFileName, recordId);
            } catch (Exception e) {
                System.debug(LoggingLevel.ERROR,
                    'PdfConversionJob failed for ' + originalFileName + ': ' + e.getMessage());
            }
        }
    }
}