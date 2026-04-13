/**
 * ConditionDocsController
 *
 * Submits condition attachments to UWM Underwriting via the attachment-submit Lambda.
 * This handles step 4 of UWM's Condition Documents Workflow:
 *   1. View Loan Conditions (EASE / View Conditions API)
 *   2. Upload documents (Documents API → returns documentId)
 *   3. Associate documents to conditions
 *   4. Submit attachments to Underwriting (this controller)
 *
 * The user provides UWM documentId(s) and conditionId(s) from EASE.
 * Once Phase 7 (conditions webhook) is deployed, conditionIds will
 * auto-populate from UWM_Condition__c records in Salesforce.
 */
public with sharing class ConditionDocsController {

    private static final List<String> ALLOWED_DOC_TYPES = new List<String>{
        'All Conditions',
        'Underwriter II Conditions',
        'Senior Underwriter Conditions',
        'Project Review Conditions',
        'Disclosures/Compliance Conditions',
        'Master Conditions'
    };

    // ── DTOs ──────────────────────────────────────────────────────────────

    public class SubmitResult {
        @AuraEnabled public Boolean success;
        @AuraEnabled public String  correlationId;
        @AuraEnabled public String  errorMessage;
        @AuraEnabled public Boolean fullySubmitted;
        @AuraEnabled public Boolean partiallySubmitted;
        @AuraEnabled public Boolean rejected;
        @AuraEnabled public Integer errorCount;
        @AuraEnabled public List<String> errors;
        @AuraEnabled public List<String> submittedDocumentTypes;
    }

    // ── Public Methods ────────────────────────────────────────────────────

    @AuraEnabled(cacheable=true)
    public static List<String> getDocumentTypes() {
        return ALLOWED_DOC_TYPES;
    }

    /**
     * Submit condition attachments to UWM.
     *
     * @param opportunityId   The Opportunity record ID
     * @param documentType    One of the 6 allowed document types
     * @param documentIds     Comma-separated UWM document IDs (integers from Documents API)
     * @param conditionIds    Comma-separated UWM condition IDs (e.g. "123456789_1_123")
     * @param comments        Optional comments for the underwriter
     */
    @AuraEnabled
    public static SubmitResult submitAttachments(
        Id opportunityId,
        String documentType,
        String documentIds,
        String conditionIds,
        String comments
    ) {
        SubmitResult result = new SubmitResult();
        result.errors = new List<String>();

        try {
            // Validate Opportunity has loan number. createInUwm writes to
            // UWM_Loan_Id__c; UWM_Loan_Number__c is a legacy/alternate field.
            Opportunity opp = [
                SELECT Id, UWM_Loan_Number__c, UWM_Loan_Id__c
                FROM Opportunity
                WHERE Id = :opportunityId
                LIMIT 1
            ];

            String loanNumber = String.isNotBlank(opp.UWM_Loan_Number__c)
                ? opp.UWM_Loan_Number__c
                : opp.UWM_Loan_Id__c;

            if (String.isBlank(loanNumber)) {
                result.success = false;
                result.errorMessage = 'No UWM Loan Number on this Opportunity. Import the Loan first.';
                return result;
            }

            // Validate document type
            if (String.isBlank(documentType) || !ALLOWED_DOC_TYPES.contains(documentType)) {
                result.success = false;
                result.errorMessage = 'Invalid document type. Must be one of: ' + String.join(ALLOWED_DOC_TYPES, ', ');
                return result;
            }

            // Parse document IDs
            List<Integer> parsedDocIds = parseIntegerList(documentIds);
            if (parsedDocIds.isEmpty()) {
                result.success = false;
                result.errorMessage = 'At least one UWM Document ID is required.';
                return result;
            }

            // Parse condition IDs
            List<String> parsedConditionIds = parseStringList(conditionIds);
            if (parsedConditionIds.isEmpty()) {
                result.success = false;
                result.errorMessage = 'At least one Condition ID is required.';
                return result;
            }

            // Build files array
            List<Map<String, Object>> files = new List<Map<String, Object>>();
            for (Integer docId : parsedDocIds) {
                files.add(new Map<String, Object>{ 'documentId' => docId });
            }

            // Build attachment object
            Map<String, Object> attachment = new Map<String, Object>();
            attachment.put('documentType', documentType);
            attachment.put('files', files);
            attachment.put('conditions', parsedConditionIds);
            if (String.isNotBlank(comments)) {
                attachment.put('comments', comments);
            }

            // Build Lambda payload
            Map<String, Object> payload = new Map<String, Object>();
            payload.put('loanNumber', loanNumber);
            payload.put('attachments', new List<Object>{ attachment });

            String jsonBody = JSON.serialize(payload);

            UWMApiService.ApiResult apiResult = UWMApiService.postJson('/conditions/attachments', jsonBody);

            if (apiResult.statusCode != 200) {
                result.success = false;
                result.errorMessage = 'Lambda returned HTTP ' + apiResult.statusCode;
                if (String.isNotBlank(apiResult.error)) {
                    result.errorMessage += ': ' + apiResult.error;
                } else if (String.isNotBlank(apiResult.body)) {
                    result.errorMessage += ': ' + truncate(apiResult.body, 500);
                }
                return result;
            }

            // Parse response
            Map<String, Object> response = (Map<String, Object>) JSON.deserializeUntyped(apiResult.body);
            Boolean lambdaSuccess = (Boolean) response.get('success');
            result.correlationId = (String) response.get('correlationId');

            if (lambdaSuccess != true) {
                result.success = false;
                result.errorMessage = (String) response.get('message');

                // Check for validation errors
                Map<String, Object> validation = (Map<String, Object>) response.get('validation');
                if (validation != null) {
                    Object errorsObj = validation.get('errors');
                    if (errorsObj instanceof List<Object>) {
                        for (Object e : (List<Object>) errorsObj) {
                            result.errors.add(String.valueOf(e));
                        }
                    }
                    result.errorCount = result.errors.size();
                }

                if (result.errorMessage == null) {
                    result.errorMessage = 'Attachment submission returned success=false';
                }
                return result;
            }

            result.success = true;

            // Extract normalized results
            Map<String, Object> normalized = (Map<String, Object>) response.get('normalized');
            if (normalized != null) {
                result.fullySubmitted    = toBool(normalized.get('fullySubmitted'));
                result.partiallySubmitted = toBool(normalized.get('partiallySubmitted'));
                result.rejected          = toBool(normalized.get('rejected'));
                result.errorCount        = toInteger(normalized.get('errorCount'));

                Object errorsObj = normalized.get('errors');
                if (errorsObj instanceof List<Object>) {
                    for (Object e : (List<Object>) errorsObj) {
                        result.errors.add(String.valueOf(e));
                    }
                }
            }

            // Extract submitted document types
            Map<String, Object> reqInfo = (Map<String, Object>) response.get('request');
            if (reqInfo != null) {
                Object docTypes = reqInfo.get('submittedDocumentTypes');
                if (docTypes instanceof List<Object>) {
                    result.submittedDocumentTypes = new List<String>();
                    for (Object dt : (List<Object>) docTypes) {
                        result.submittedDocumentTypes.add(String.valueOf(dt));
                    }
                }
            }

        } catch (Exception e) {
            result.success = false;
            result.errorMessage = e.getTypeName() + ': ' + e.getMessage();
        }

        return result;
    }

    // ── Private Helpers ───────────────────────────────────────────────────

    private static List<Integer> parseIntegerList(String csv) {
        List<Integer> ids = new List<Integer>();
        if (String.isBlank(csv)) return ids;
        for (String s : csv.split('[,\\s]+')) {
            String trimmed = s.trim();
            if (String.isNotBlank(trimmed)) {
                try {
                    Integer val = Integer.valueOf(trimmed);
                    if (val > 0 && val < 2147483647) {
                        ids.add(val);
                    }
                } catch (Exception e) {
                    // Skip non-integer values
                }
            }
        }
        return ids;
    }

    private static List<String> parseStringList(String csv) {
        List<String> ids = new List<String>();
        if (String.isBlank(csv)) return ids;
        for (String s : csv.split('[,\\s]+')) {
            String trimmed = s.trim();
            if (String.isNotBlank(trimmed)) {
                ids.add(trimmed);
            }
        }
        return ids;
    }

    private static Boolean toBool(Object val) {
        if (val == null) return null;
        if (val instanceof Boolean) return (Boolean) val;
        return Boolean.valueOf(String.valueOf(val));
    }

    private static Integer toInteger(Object val) {
        if (val == null) return null;
        if (val instanceof Integer) return (Integer) val;
        if (val instanceof Decimal) return ((Decimal) val).intValue();
        try {
            return Integer.valueOf(String.valueOf(val));
        } catch (Exception e) {
            return null;
        }
    }

    private static String truncate(String s, Integer maxLen) {
        if (s == null) return null;
        return s.length() <= maxLen ? s : s.substring(0, maxLen) + '...';
    }
}