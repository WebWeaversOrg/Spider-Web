/**
 * UwmConditionsSyncRest
 *
 * Inbound REST endpoint for the conditions-webhook Lambda.
 * Receives UWM condition export/satisfaction events and upserts
 * UWM_Condition__c records linked to the matching Opportunity.
 *
 * URL: /services/apexrest/uwm/conditions-sync
 * Method: POST
 * Auth: Connected App (client_credentials)
 */
// without sharing: allows the integration user (Salesforce Integration license)
// to upsert UWM_Condition__c and link to Opportunity.
// The OAuth Connected App authenticates the caller; system context handles the DML.
@RestResource(urlMapping='/uwm/conditions-sync')
global without sharing class UwmConditionsSyncRest {

    global class ConditionPayload {
        public String id;
        public String category;
        public String bucketKey;
        public String conditionDescription;
        public String conditionSatisfactionDate;
        public String loanNumber;
        public String loanStatus;
    }

    global class SyncResponse {
        public Boolean success;
        public String  message;
        public Id      recordId;
        public String  conditionId;
        public Boolean isCleared;
    }

    @HttpPost
    global static void syncCondition() {
        RestRequest req = RestContext.request;

        try {
            ConditionPayload payload = parseBody(req);

            if (payload == null) {
                setResponse(400, errorResponse('Request body must be a JSON object.'));
                return;
            }

            if (String.isBlank(payload.id)) {
                setResponse(400, errorResponse('Missing required field: id'));
                return;
            }

            if (String.isBlank(payload.loanNumber)) {
                setResponse(400, errorResponse('Missing required field: loanNumber'));
                return;
            }

            // Find Opportunity by UWM Loan Number
            List<Opportunity> opps = [
                SELECT Id FROM Opportunity
                WHERE UWM_Loan_Number__c = :payload.loanNumber
                LIMIT 1
            ];

            Id oppId = opps.isEmpty() ? null : opps[0].Id;

            // Parse satisfaction date
            Date satDate = null;
            if (String.isNotBlank(payload.conditionSatisfactionDate)) {
                try {
                    satDate = Date.valueOf(payload.conditionSatisfactionDate.substring(0, 10));
                } catch (Exception e) {
                    // Leave null if unparseable
                }
            }

            // Upsert UWM_Condition__c using external ID
            UWM_Condition__c condition = new UWM_Condition__c();
            condition.UWM_Condition_Id__c = payload.id;
            condition.Category__c         = payload.category;
            condition.Bucket_Key__c       = payload.bucketKey;
            condition.Description__c      = payload.conditionDescription;
            condition.Satisfaction_Date__c = satDate;
            condition.Loan_Number__c      = payload.loanNumber;
            condition.Loan_Status__c      = payload.loanStatus;
            condition.Received_At__c      = Datetime.now();

            if (oppId != null) {
                condition.Opportunity__c = oppId;
            }

            upsert condition UWM_Condition_Id__c;

            SyncResponse resp = new SyncResponse();
            resp.success     = true;
            resp.message     = 'Condition upserted';
            resp.recordId    = condition.Id;
            resp.conditionId = payload.id;
            resp.isCleared   = satDate != null;

            setResponse(200, JSON.serialize(resp));

        } catch (Exception e) {
            System.debug(LoggingLevel.ERROR, 'UwmConditionsSyncRest error: ' + e.getTypeName() + ': ' + e.getMessage() + '\n' + e.getStackTraceString());
            setResponse(500, errorResponse('An internal error occurred processing the condition sync.'));
        }
    }

    // ── Helpers ───────────────────────────────────────────────────────────

    private static ConditionPayload parseBody(RestRequest req) {
        if (req.requestBody == null) return null;
        String body = req.requestBody.toString();
        if (String.isBlank(body)) return null;
        try {
            return (ConditionPayload) JSON.deserialize(body, ConditionPayload.class);
        } catch (Exception e) {
            return null;
        }
    }

    private static String errorResponse(String message) {
        Map<String, Object> resp = new Map<String, Object>();
        resp.put('success', false);
        resp.put('message', message);
        return JSON.serialize(resp);
    }

    private static void setResponse(Integer statusCode, String body) {
        RestContext.response.statusCode = statusCode;
        RestContext.response.addHeader('Content-Type', 'application/json');
        RestContext.response.responseBody = Blob.valueOf(body);
    }
}