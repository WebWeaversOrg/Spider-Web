@RestResource(urlMapping='/uwm/loan-export-sync')
global without sharing class UwmLoanExportSyncRest {

    global class SyncRequest {
        public String  loanNumber;
        public String  loanStatus;
        public String  productName;
        public String  lockStatusType;
        public Integer lockDurationDaysCount;
        public String  s3Key;
        public String  receivedAt;
    }

    global class SyncResponse {
        public Boolean success;
        public String  message;
        public Id      recordId;
        public String  loanNumber;
    }

    @HttpPost
    global static void syncLoanExport() {
        RestRequest req = RestContext.request;

        try {
            if (req == null || req.requestBody == null) {
                respond(400, errorResp('Request body is required.'));
                return;
            }

            Map<String, Object> body = (Map<String, Object>) JSON.deserializeUntyped(req.requestBody.toString());
            String loanNumber = str(body, 'loanNumber');

            if (String.isBlank(loanNumber)) {
                respond(400, errorResp('Missing required field: loanNumber'));
                return;
            }

            // Find Opportunity by UWM Loan Number or UWM Loan ID
            List<Opportunity> opps = [
                SELECT Id
                FROM Opportunity
                WHERE UWM_Loan_Number__c = :loanNumber
                   OR UWM_Loan_ID__c = :loanNumber
                ORDER BY LastModifiedDate DESC
                LIMIT 1
            ];

            if (opps.isEmpty()) {
                respond(404, errorResp('No Opportunity found for loanNumber: ' + loanNumber));
                return;
            }

            Opportunity opp = new Opportunity(Id = opps[0].Id);

            // Stamp MISMO metadata from the ULAD export
            String loanStatus = str(body, 'loanStatus');
            if (String.isNotBlank(loanStatus)) {
                putIfExists(opp, 'UWM_Export_Loan_Status__c', loanStatus);
            }

            String productName = str(body, 'productName');
            if (String.isNotBlank(productName)) {
                putIfExists(opp, 'UWM_Export_Product_Name__c', productName);
            }

            String lockStatusType = str(body, 'lockStatusType');
            if (String.isNotBlank(lockStatusType)) {
                putIfExists(opp, 'UWM_Lock_Status__c', lockStatusType);
            }

            Object lockDays = body.get('lockDurationDaysCount');
            if (lockDays != null) {
                putIfExists(opp, 'UWM_Lock_Duration_Days__c', Decimal.valueOf(String.valueOf(lockDays)));
            }

            String s3Key = str(body, 's3Key');
            if (String.isNotBlank(s3Key)) {
                putIfExists(opp, 'UWM_Export_S3_Key__c', s3Key);
            }

            putIfExists(opp, 'UWM_Export_Last_Received__c', System.now());

            update opp;

            SyncResponse resp = new SyncResponse();
            resp.success    = true;
            resp.message    = 'Opportunity updated with loan export data.';
            resp.recordId   = opp.Id;
            resp.loanNumber = loanNumber;
            respond(200, resp);

        } catch (Exception e) {
            respond(500, errorResp('Sync exception: ' + e.getMessage()));
        }
    }

    private static String str(Map<String, Object> m, String key) {
        Object v = m.get(key);
        return v == null ? null : String.valueOf(v);
    }

    private static void putIfExists(SObject record, String fieldApiName, Object value) {
        Map<String, Schema.SObjectField> fm = record.getSObjectType().getDescribe().fields.getMap();
        if (fm.containsKey(fieldApiName)) {
            record.put(fieldApiName, value);
        }
    }

    private static SyncResponse errorResp(String msg) {
        SyncResponse r = new SyncResponse();
        r.success = false;
        r.message = msg;
        return r;
    }

    private static void respond(Integer code, Object body) {
        RestContext.response.statusCode = code;
        RestContext.response.addHeader('Content-Type', 'application/json');
        RestContext.response.responseBody = Blob.valueOf(JSON.serialize(body));
    }
}
