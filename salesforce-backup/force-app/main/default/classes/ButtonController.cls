public with sharing class ButtonController {
    
    

    // ----- Public DTOs -----
    public class ReadinessResult {
        @AuraEnabled public Boolean ready;
        @AuraEnabled public List<String> missing;
        @AuraEnabled public String message;
    }

    public class CreateResult {
        @AuraEnabled public Boolean success;
        @AuraEnabled public String uwmLoanId;
        @AuraEnabled public Id opportunityId;
        @AuraEnabled public String uwmLoanUrl;
        @AuraEnabled public String message;
        @AuraEnabled public String rawError;
    }
    
    
    

    // ----- Readiness check (keep this strict + easy to maintain) -----
    @AuraEnabled
    public static ReadinessResult checkReadiness(Id leadId) {
        Lead l = [
            SELECT Id, App_FName__c, App_LName__c, App_Email_Address__c, Phone,
                   Subject_Street_Address__c, Subject_City__c, State__c, postal_code__c,
                   App_Social_Security__c, App_Phone_Number__c,
                   Credit_Score__c, App_Credit_Score__c, Loan_Req_Type__c, Estimated_Closing_Date__c,
                   UWM_Submission_Status__c, UWM_Loan_Id__c, LO__c
            FROM Lead
            WHERE Id = :leadId
            LIMIT 1
        ];

        List<String> missing = new List<String>();

        // Borrower
        if (isBlank(l.App_FName__c)) missing.add('Borrower First Name');
        if (isBlank(l.App_LName__c)) missing.add('Borrower Last Name');
        if (isBlank((String)l.get('App_Social_Security__c'))) missing.add('Borrower SSN');
        if (isBlank((String)l.get('App_Phone_Number__c')) && isBlank(l.Phone)) missing.add('Borrower Phone');
        if (isBlank(l.App_Email_Address__c)) missing.add('Borrower Email');

        // Team
        if (l.LO__c == null) missing.add('Loan Officer (LO)');

        // Property
        if (isBlank(l.Subject_Street_Address__c)) missing.add('Subject Property Street');
        if (isBlank(l.Subject_City__c)) missing.add('Subject Property City');
        if (isBlank(l.State__c)) missing.add('Subject Property State');
        if (isBlank(l.postal_code__c)) missing.add('Subject Property Zip');

        // Loan
        if (isBlank((String)l.get('Loan_Req_Type__c'))) missing.add('Loan Purpose');
        
        //if (l.get('Credit_Score__c') == null) missing.add('Credit Score');
        
        Decimal score = (Decimal) l.get('App_Credit_Score__c');
        if (score == null) score = (Decimal) l.get('Credit_Score__c');
        if (score == null || score <= 0) missing.add('Credit Score');
        
        if (l.get('Estimated_Closing_Date__c') == null) missing.add('Estimated Closing Date');

        ReadinessResult r = new ReadinessResult();
        r.missing = missing;
        r.ready = missing.isEmpty();

        // If already submitted, block accidental duplicates
        if (!isBlank((String)l.get('UWM_Loan_Id__c'))) {
            r.ready = false;
            r.message = 'This lead already has a UWM Loan ID. Duplicate submissions are blocked.';
        } else if (String.valueOf(l.get('UWM_Submission_Status__c')) == 'Submitting') {
            r.ready = false;
            r.message = 'Submission already in progress. Please refresh in a moment.';
        } else {
            r.message = r.ready ? 'Ready to submit to UWM.' : 'Missing required fields.';
        }
        return r;
    }

    // ----- Create in UWM (single-click “transaction”) -----
        @AuraEnabled
        public static CreateResult createInUwm(Id leadId) {
            System.debug('METHOD STARTED');
            CreateResult out = new CreateResult();
            out.success = false;

            // Lock lead row
            Lead l = [
                SELECT Id, App_FName__c, App_LName__c, App_Email_Address__c, Phone,
                    Subject_Street_Address__c, Subject_City__c, State__c, postal_code__c,
                    App_Social_Security__c, App_Phone_Number__c,
                    Credit_Score__c, App_Credit_Score__c, Loan_Req_Type__c, Estimated_Closing_Date__c,
                    UWM_Submission_Status__c, UWM_Loan_Id__c
                FROM Lead
                WHERE Id = :leadId
                LIMIT 1
                FOR UPDATE
            ];

            // Guardrails
            if (!isBlank((String)l.get('UWM_Loan_Id__c'))) {
                out.message = 'Blocked: Lead already has a UWM Loan ID.';
                return out;
            }
    if ('Submitting'.equals(String.valueOf(l.get('UWM_Submission_Status__c')))) {
        out.message = 'Blocked: Submission already in progress.';
        return out;
    }

    // Re-check readiness
    ReadinessResult readiness = checkReadiness(leadId);
    if (!readiness.ready) {
        out.message = readiness.message;
        out.rawError = readiness.missing != null ? String.join(readiness.missing, ', ') : null;
        return out;
    }

    // Build payload
    Decimal score = (Decimal) l.get('App_Credit_Score__c');
    if (score == null) score = (Decimal) l.get('Credit_Score__c');
    String borrowerPhone = (String) l.get('App_Phone_Number__c');
    if (isBlank(borrowerPhone)) borrowerPhone = l.Phone;
    String borrowerSsn = (String) l.get('App_Social_Security__c');

    String mismoXml = MismoBuilder.buildMismoWithExtras(
    l.App_FName__c,
    l.App_LName__c,
    l.App_Email_Address__c,
    borrowerPhone,
    borrowerSsn,
    l.Subject_Street_Address__c,
    l.Subject_City__c,
    l.State__c,
    l.postal_code__c,
    String.valueOf(l.Loan_Req_Type__c),
    score,
    l.Estimated_Closing_Date__c
);

    HttpRequest req = new HttpRequest();
    req.setEndpoint('callout:UWM_OAuth/loan/import');
    req.setMethod('POST');
    req.setHeader('Content-Type','application/xml');
    req.setHeader('Accept','application/json');
    req.setTimeout(120000);
    req.setBody(mismoXml);

    try {
        Http http = new Http();
        HttpResponse res = http.send(req);

        Integer code = res.getStatusCode();
        String body = res.getBody();

        // If AWS returned nothing, surface it
        if (String.isBlank(body)) {
            out.message = 'AWS returned empty response';
            out.rawError = 'HTTP ' + code;
            putLeadIfExists(l, 'UWM_Submission_Status__c', 'Failed');
            update l;
            return out;
    }

        // Parse outer JSON
        Map<String,Object> awsResp;
        try {
            awsResp = (Map<String,Object>) JSON.deserializeUntyped(body);
        } catch (Exception e) {
            out.message = 'Failed to parse AWS response';
            out.rawError = safeTrim(body, 8000);
            putLeadIfExists(l, 'UWM_Last_Error__c', out.rawError);
            putLeadIfExists(l, 'UWM_Submission_Status__c', 'Failed');
            update l;
            return out;
        }

        // Handle both AWS response formats
        Map<String,Object> parsed;

        if (awsResp.containsKey('body')) {

            Object awsinner = awsResp.get('body');

            if (awsinner instanceof String) {
                parsed = (Map<String,Object>) JSON.deserializeUntyped((String)awsinner);
            } else if (awsinner instanceof Map<String,Object>) {
                parsed = (Map<String,Object>) awsinner;
            } else {
                out.message = 'Unexpected AWS body type';
                out.rawError = String.valueOf(awsinner);
                putLeadIfExists(l, 'UWM_Last_Error__c', out.rawError);
                putLeadIfExists(l, 'UWM_Submission_Status__c', 'Failed');
                update l;
                return out;
         }

        } else {
         // API Gateway already unwrapped the body
          parsed = awsResp;
        } 
        // Extract fields
        String uwmLoanId = parsed.containsKey('uwmLoanId') ? String.valueOf(parsed.get('uwmLoanId')) : null;
        String loanUrl = parsed.containsKey('loanUrl') ? String.valueOf(parsed.get('loanUrl')) : null;

        if (isBlank(uwmLoanId)) {
            out.message = 'AWS returned empty uwmLoanId';
            out.rawError = safeTrim(JSON.serialize(parsed), 8000);
            putLeadIfExists(l, 'UWM_Last_Error__c', out.rawError);
            putLeadIfExists(l, 'UWM_Submission_Status__c', 'Failed');
            update l;
            return out;
        }

// --- Success path ---
out.success = true;
out.uwmLoanId = uwmLoanId;
out.uwmLoanUrl = loanUrl;
out.message = 'UWM loan created successfully.';

// Update lead submission metadata
putLeadIfExists(l, 'UWM_Last_Error__c', null);
putLeadIfExists(l, 'UWM_Last_Submitted_At__c', System.now());
putLeadIfExists(l, 'UWM_Submission_Status__c', 'Success');
update l;

// ALWAYS convert lead
Id oppId = convertLeadToOpportunity(leadId);
out.opportunityId = oppId;

// Attach UWM Loan ID to Opportunity
try {
    Opportunity o = new Opportunity(Id = oppId);
    o.put('UWM_Loan_Id__c', uwmLoanId);
    update o;
} catch (Exception e) {
    throw new AuraHandledException('Opportunity update failed: ' + e.getMessage());
}

return out;
        
    } catch (Exception e) {
        putLeadIfExists(l, 'UWM_Submission_Status__c', 'Failed');
        putLeadIfExists(l, 'UWM_Last_Error__c', safeTrim(e.getMessage(), 32000));
        update l;

        out.message = 'Exception while creating UWM loan';
        out.rawError = safeTrim(e.getMessage(), 8000);
        return out;
    }
}

    // ----- Helpers -----
private static Id convertLeadToOpportunity(Id leadId) {

    LeadStatus converted = [
        SELECT MasterLabel
        FROM LeadStatus
        WHERE IsConverted = true
        LIMIT 1
    ];

    Database.LeadConvert lc = new Database.LeadConvert();
    lc.setLeadId(leadId);
    lc.setConvertedStatus(converted.MasterLabel);
    lc.setDoNotCreateOpportunity(false);

    Database.LeadConvertResult r = Database.convertLead(lc);

    if (!r.isSuccess()) {
        Database.Error err = r.getErrors().isEmpty() ? null : r.getErrors()[0];
        throw new AuraHandledException(
            'Lead conversion failed: ' +
            (err != null ? err.getMessage() : 'Unknown error')
        );
    }

    return r.getOpportunityId();
}    
    

    private static Boolean isBlank(String s) {
        return s == null || s.trim().length() == 0;
    }

    private static String safeTrim(String s, Integer maxLen) {
        if (s == null) return null;
        return (s.length() <= maxLen) ? s : s.substring(0, maxLen);
    }

    private static String parseAwsError(String body) {
        if (String.isBlank(body)) return null;
        try {
            Map<String, Object> parsed = (Map<String, Object>) JSON.deserializeUntyped(body);
            List<String> parts = new List<String>();
            if (parsed.containsKey('message') && !isBlank((String) parsed.get('message'))) {
                parts.add((String) parsed.get('message'));
            }
            if (parsed.containsKey('error') && !isBlank((String) parsed.get('error'))) {
                parts.add((String) parsed.get('error'));
            }
            if (parsed.containsKey('details') && parsed.get('details') != null) {
                parts.add('details=' + String.valueOf(parsed.get('details')));
            }
            if (parsed.containsKey('correlationId') && !isBlank((String) parsed.get('correlationId'))) {
                parts.add('correlationId=' + (String) parsed.get('correlationId'));
            }
            return parts.isEmpty() ? null : String.join(parts, ' | ');
        } catch (Exception ex) {
            return null;
        }
    }

    private static String buildHttpError(Integer statusCode, String body, String parsedAwsError) {
        List<String> parts = new List<String>{ 'HTTP ' + String.valueOf(statusCode) };
        if (!isBlank(parsedAwsError)) {
            parts.add(parsedAwsError);
        }
        if (!isBlank(body)) {
            parts.add('body=' + safeTrim(body, 1200));
        }
        return String.join(parts, ' | ');
    }

    private static void putLeadIfExists(Lead record, String fieldApiName, Object value) {
        if (record == null || String.isBlank(fieldApiName)) return;
        if (Lead.SObjectType.getDescribe().fields.getMap().containsKey(fieldApiName)) {
            record.put(fieldApiName, value);
        }
    }
    
    @AuraEnabled
    public static String testCall() {
    System.debug('TEST CALL HIT');
    return 'OK';
}


}