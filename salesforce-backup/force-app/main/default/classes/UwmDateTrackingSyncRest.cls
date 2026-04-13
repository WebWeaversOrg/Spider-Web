/**
 * UwmDateTrackingSyncRest
 *
 * Inbound REST endpoint for the date-tracking-webhook Lambda.
 * Receives UWM date tracking events and updates the matching
 * Opportunity with the date value.
 *
 * URL: /services/apexrest/uwm/date-tracking-sync
 * Method: POST
 * Auth: Connected App (client_credentials)
 */
// without sharing: required because the OAuth Connected App authenticates as a
// "Salesforce Integration" license user, which cannot edit standard Opportunity
// records via permission set. Running in system mode bypasses that restriction.
// The webhook secret + OAuth client_credentials still authenticate the caller.
@RestResource(urlMapping='/uwm/date-tracking-sync')
global without sharing class UwmDateTrackingSyncRest {

    // Maps UWM date keys to Opportunity field API names
    private static final Map<String, String> DATE_KEY_MAP = new Map<String, String>{
        'ClearToCloseDateTime'          => 'UWM_Clear_To_Close_Date__c',
        'ClosingDateTime'               => 'UWM_Closing_Date__c',
        'LockExpirationDate'            => 'UWM_Lock_Expiration_Date__c',
        'LockDateTime'                  => 'UWM_Lock_Expiration_Date__c',
        'DisbursementDateTime'          => 'UWM_Disbursement_Date__c',
        'InitialLoanEstimateDate'       => 'UWM_Initial_LE_Date__c',
        'MostRecentLoanEstimateDate'    => 'UWM_Initial_LE_Date__c',
        'InitialClosingDisclosureDate'  => 'UWM_Initial_CD_Date__c',
        'MostRecentClosingDisclosureDate' => 'UWM_Initial_CD_Date__c',
        '1003SignatureDate'              => 'UWM_1003_Signature_Date__c'
    };

    global class DatePayload {
        public String loanNumber;
        public String key;
        public String value;
    }

    global class SyncResponse {
        public Boolean success;
        public String  message;
        public Id      recordId;
        public String  dateKey;
        public Boolean mapped;
    }

    @HttpPost
    global static void syncDate() {
        RestRequest req = RestContext.request;

        try {
            DatePayload payload = parseBody(req);

            if (payload == null) {
                setResponse(400, errorResponse('Request body must be a JSON object.'));
                return;
            }

            if (String.isBlank(payload.loanNumber)) {
                setResponse(400, errorResponse('Missing required field: loanNumber'));
                return;
            }

            if (String.isBlank(payload.key)) {
                setResponse(400, errorResponse('Missing required field: key'));
                return;
            }

            // Find Opportunity by UWM Loan Number
            List<Opportunity> opps = [
                SELECT Id FROM Opportunity
                WHERE UWM_Loan_Number__c = :payload.loanNumber
                LIMIT 1
            ];

            if (opps.isEmpty()) {
                SyncResponse resp = new SyncResponse();
                resp.success  = true;
                resp.message  = 'No Opportunity found for loanNumber: ' + payload.loanNumber + '. Event acknowledged.';
                resp.dateKey  = payload.key;
                resp.mapped   = false;
                setResponse(200, JSON.serialize(resp));
                return;
            }

            Opportunity opp = new Opportunity(Id = opps[0].Id);
            opp.UWM_Date_Tracking_Last_Updated__c = Datetime.now();

            Boolean mapped = false;
            String fieldName = DATE_KEY_MAP.get(payload.key);

            if (fieldName != null && String.isNotBlank(payload.value)) {
                try {
                    // Parse date/datetime value
                    Datetime dtValue;
                    if (payload.value.contains('T')) {
                        // ISO datetime: 2026-04-05T14:30:00.000-04:00
                        dtValue = Datetime.valueOf(payload.value.replace('T', ' ').substring(0, 19));
                    } else {
                        // Date only: 2026-04-05
                        Date d = Date.valueOf(payload.value);
                        dtValue = Datetime.newInstance(d, Time.newInstance(0, 0, 0, 0));
                    }
                    opp.put(fieldName, dtValue);
                    mapped = true;
                } catch (Exception e) {
                    // If parse fails, still update the last-updated timestamp
                }
            }

            update opp;

            SyncResponse resp = new SyncResponse();
            resp.success  = true;
            resp.message  = mapped ? 'Date field updated' : 'Event acknowledged (unmapped key: ' + payload.key + ')';
            resp.recordId = opp.Id;
            resp.dateKey  = payload.key;
            resp.mapped   = mapped;

            setResponse(200, JSON.serialize(resp));

        } catch (Exception e) {
            System.debug(LoggingLevel.ERROR, 'UwmDateTrackingSyncRest error: ' + e.getTypeName() + ': ' + e.getMessage() + '\n' + e.getStackTraceString());
            setResponse(500, errorResponse('An internal error occurred processing the date tracking sync.'));
        }
    }

    // ── Helpers ───────────────────────────────────────────────────────────

    private static DatePayload parseBody(RestRequest req) {
        if (req.requestBody == null) return null;
        String body = req.requestBody.toString();
        if (String.isBlank(body)) return null;
        try {
            return (DatePayload) JSON.deserialize(body, DatePayload.class);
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