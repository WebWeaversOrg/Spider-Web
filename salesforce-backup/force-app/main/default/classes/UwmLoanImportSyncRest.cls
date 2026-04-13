@RestResource(urlMapping='/uwm/loan-import-sync')
global with sharing class UwmLoanImportSyncRest {

    // ============================================================
    // Constants
    // ============================================================

    private static final String STATUS_PENDING_WEBHOOK = 'Pending Webhook';
    private static final String STATUS_SUCCESS = 'Success';
    private static final String STATUS_FAILED = 'Failed';

    private static final String FIELD_TXN_ID = 'UWM_Transaction_Id__c';
    private static final String FIELD_LOAN_ID = 'UWM_Loan_Id__c';
    private static final String FIELD_LOAN_URL = 'UWM_Loan_Url__c';
    private static final String FIELD_STATUS = 'UWM_Submission_Status__c';
    private static final String FIELD_LAST_ERROR = 'UWM_Last_Error__c';

    // Optional fields. Safe if missing.
    // The deployed Opportunity schema uses Latest_UWM_*_Id__c for obfuscated IDs
    // (the earlier UWM_Obfuscated_*__c names were never deployed, so the previous
    // putIfExists calls silently no-op'd and dropped UWM's webhook data on the
    // floor). Switching to the deployed names so the EASE Hub LWC actually sees
    // the obfuscated IDs the webhook delivers.
    private static final String FIELD_OBF_LOAN_RECORD_ID = 'Latest_UWM_Loan_Id__c';
    private static final String FIELD_OBF_LENDER_DB_ID = 'Latest_UWM_Lender_Database_Id__c';
    // EASE URL fields (EASE_Loan_Info__c, EASE_Pricing_URL__c, EASE_Conditions_URL__c,
    // EASE_Workspace__c) are READ-ONLY / formula fields in this org. Attempting to
    // write them via putIfExists threw "Field EASE_Loan_Info__c is not editable"
    // which aborted the ENTIRE update transaction and dropped the loan number,
    // obfuscated IDs, and status. UwmEaseHubController builds these URLs at read
    // time from the obfuscated IDs, so nothing downstream needs them persisted.

    // ============================================================
    // DTOs
    // ============================================================

    global class EaseLinks {
        public String loanInformationUrl;
        public String pricingUrl;
        public String conditionsUrl;
        public String ausUrl;
    }

    global class SyncRequest {
        public String transactionId;
        public String loanNumber;
        public String loanStatus;
        public String message;
        public String obfuscatedLoanRecordId;
        public String obfuscatedLenderDatabaseId;
        public String logDateTime;
        public EaseLinks easeLinks;
    }

    global class SyncResponse {
        public Boolean success;
        public String message;
        public String updatedObject;
        public Id recordId;
        public String transactionId;
        public String loanNumber;
        public String loanStatus;
    }

    // ============================================================
    // Entry point
    // ============================================================

    @HttpPost
    global static void syncLoanImport() {
        RestRequest req = RestContext.request;

        try {
            SyncRequest payload = parseRequestBody(req);

            if (payload == null) {
                setResponse(
                    400,
                    buildErrorResponse('Request body must be a JSON object.')
                );
                return;
            }

            if (isBlank(payload.transactionId)) {
                setResponse(
                    400,
                    buildErrorResponse('Missing required field: transactionId')
                );
                return;
            }

            // ----------------------------------------------------
            // Find the target record by TransactionId.
            // Prefer Opportunity first, then Lead fallback.
            // ----------------------------------------------------
            SObject target = findTargetRecord(payload.transactionId);

            if (target == null) {
                setResponse(
                    404,
                    buildErrorResponse('No Opportunity or Lead found for transactionId: ' + payload.transactionId)
                );
                return;
            }

            String objectApiName = target.getSObjectType().getDescribe().getName();

            // ----------------------------------------------------
            // Build a sparse update record.
            // ----------------------------------------------------
            SObject updateRecord = target.getSObjectType().newSObject((Id) target.get('Id'));

            // Always keep the transaction id in sync.
            putIfExists(updateRecord, FIELD_TXN_ID, payload.transactionId);

            // Final UWM loan number, if present.
            if (!isBlank(payload.loanNumber)) {
                putIfExists(updateRecord, FIELD_LOAN_ID, payload.loanNumber);
            }

            // Best primary URL for the Opportunity page to use.
            String primaryLoanUrl = null;
            if (payload.easeLinks != null) {
                primaryLoanUrl = payload.easeLinks.loanInformationUrl;
            }

            if (!isBlank(primaryLoanUrl)) {
                putIfExists(updateRecord, FIELD_LOAN_URL, primaryLoanUrl);
            }

            // Optional UWM / EASE detail fields.
            putIfExists(updateRecord, FIELD_OBF_LOAN_RECORD_ID, blankToNull(payload.obfuscatedLoanRecordId));
            putIfExists(updateRecord, FIELD_OBF_LENDER_DB_ID, blankToNull(payload.obfuscatedLenderDatabaseId));
            // NB: the EASE URL fields (EASE_Loan_Info__c, EASE_Pricing_URL__c, etc.)
            // are formulas in this org and can't be written. UwmEaseHubController
            // derives the URLs at read time from the obfuscated IDs above.

            // ----------------------------------------------------
            // Status / error handling
            // ----------------------------------------------------
            String normalizedLoanStatus = isBlank(payload.loanStatus) ? null : payload.loanStatus.trim();

            if (!isBlank(payload.loanNumber)) {
                putIfExists(updateRecord, FIELD_STATUS, STATUS_SUCCESS);
                putIfExists(updateRecord, FIELD_LAST_ERROR, null);
            } else if ('Completed'.equalsIgnoreCase(normalizedLoanStatus)) {
                putIfExists(updateRecord, FIELD_STATUS, STATUS_PENDING_WEBHOOK);
                putIfExists(updateRecord, FIELD_LAST_ERROR, null);
            } else if ('NotCompleted'.equalsIgnoreCase(normalizedLoanStatus)) {
                putIfExists(updateRecord, FIELD_STATUS, STATUS_FAILED);
                putIfExists(updateRecord, FIELD_LAST_ERROR, safeTrim(payload.message, 32000));
            } else {
                putIfExists(updateRecord, FIELD_STATUS, STATUS_PENDING_WEBHOOK);
            }

            update updateRecord;

            SyncResponse responseBody = new SyncResponse();
            responseBody.success = true;
            responseBody.message = 'Salesforce updated successfully.';
            responseBody.updatedObject = objectApiName;
            responseBody.recordId = (Id) target.get('Id');
            responseBody.transactionId = payload.transactionId;
            responseBody.loanNumber = payload.loanNumber;
            responseBody.loanStatus = payload.loanStatus;

            setResponse(200, responseBody);

        } catch (Exception e) {
            setResponse(
                500,
                buildErrorResponse('Salesforce sync exception: ' + e.getMessage())
            );
        }
    }

    // ============================================================
    // Parsing
    // ============================================================

    private static SyncRequest parseRequestBody(RestRequest req) {
        if (req == null || req.requestBody == null) {
            return null;
        }

        String raw = req.requestBody.toString();
        if (isBlank(raw)) {
            return null;
        }

        Object parsed = JSON.deserializeUntyped(raw);
        if (!(parsed instanceof Map<String, Object>)) {
            return null;
        }

        Map<String, Object> body = (Map<String, Object>) parsed;
        SyncRequest payload = new SyncRequest();

        payload.transactionId = getString(body, 'transactionId');
        payload.loanNumber = getString(body, 'loanNumber');
        payload.loanStatus = getString(body, 'loanStatus');
        payload.message = getString(body, 'message');
        payload.obfuscatedLoanRecordId = getString(body, 'obfuscatedLoanRecordId');
        payload.obfuscatedLenderDatabaseId = getString(body, 'obfuscatedLenderDatabaseId');
        payload.logDateTime = getString(body, 'logDateTime');

        Map<String, Object> easeLinksMap = getNestedMap(body, 'easeLinks');
        if (easeLinksMap != null) {
            EaseLinks links = new EaseLinks();
            links.loanInformationUrl = getString(easeLinksMap, 'loanInformationUrl');
            links.pricingUrl = getString(easeLinksMap, 'pricingUrl');
            links.conditionsUrl = getString(easeLinksMap, 'conditionsUrl');
            links.ausUrl = getString(easeLinksMap, 'ausUrl');
            payload.easeLinks = links;
        }

        return payload;
    }

    // ============================================================
    // Record lookup
    // ============================================================

    private static SObject findTargetRecord(String transactionId) {
        SObject opp = findSingleByTransactionId('Opportunity', transactionId);
        if (opp != null) {
            return opp;
        }

        return findSingleByTransactionId('Lead', transactionId);
    }

    private static SObject findSingleByTransactionId(String objectApiName, String transactionId) {
        if (!hasField(objectApiName, FIELD_TXN_ID)) {
            return null;
        }

        String soql =
            'SELECT Id ' +
            'FROM ' + objectApiName + ' ' +
            'WHERE ' + FIELD_TXN_ID + ' = :transactionId ' +
            'ORDER BY LastModifiedDate DESC ' +
            'LIMIT 1';

        List<SObject> rows = Database.query(soql);
        return rows.isEmpty() ? null : rows[0];
    }

    // ============================================================
    // Response helpers
    // ============================================================

    private static SyncResponse buildErrorResponse(String message) {
        SyncResponse r = new SyncResponse();
        r.success = false;
        r.message = message;
        return r;
    }

    private static void setResponse(Integer statusCode, Object bodyObj) {
        RestContext.response.statusCode = statusCode;
        RestContext.response.addHeader('Content-Type', 'application/json');
        RestContext.response.responseBody = Blob.valueOf(JSON.serialize(bodyObj));
    }

    // ============================================================
    // Generic helpers
    // ============================================================

    private static Boolean hasField(String objectApiName, String fieldApiName) {
        Schema.SObjectType typeRef = Schema.getGlobalDescribe().get(objectApiName);
        if (typeRef == null) {
            return false;
        }

        return typeRef.getDescribe().fields.getMap().containsKey(fieldApiName);
    }

    private static void putIfExists(SObject record, String fieldApiName, Object value) {
        if (record == null || isBlank(fieldApiName)) {
            return;
        }

        Map<String, Schema.SObjectField> fieldMap =
            record.getSObjectType().getDescribe().fields.getMap();

        if (fieldMap.containsKey(fieldApiName)) {
            record.put(fieldApiName, value);
        }
    }

    private static Map<String, Object> getNestedMap(Map<String, Object> source, String key) {
        if (source == null || isBlank(key)) {
            return null;
        }

        Object candidate = source.get(key);
        if (candidate instanceof Map<String, Object>) {
            return (Map<String, Object>) candidate;
        }

        return null;
    }

    private static String getString(Map<String, Object> source, String key) {
        if (source == null || isBlank(key) || !source.containsKey(key)) {
            return null;
        }

        Object value = source.get(key);
        return value == null ? null : String.valueOf(value);
    }

    private static String blankToNull(String value) {
        return isBlank(value) ? null : value.trim();
    }

    private static Boolean isBlank(String s) {
        return s == null || s.trim().length() == 0;
    }

    private static String safeTrim(String s, Integer maxLen) {
        if (s == null) {
            return null;
        }
        return s.length() <= maxLen ? s : s.substring(0, maxLen);
    }
}