public with sharing class UWMIntegrationService {

    @AuraEnabled
    public static String createLoanInUWM(Id leadId) {

        // Query Lead data
        Lead lead = [
            SELECT Id, FirstName, LastName, Email, Phone
            FROM Lead
            WHERE Id = :leadId
            LIMIT 1
        ];

        // Build payload for AWS
        Map<String, Object> payload = new Map<String, Object>();
        payload.put('leadId', lead.Id);
        payload.put('firstName', lead.FirstName);
        payload.put('lastName', lead.LastName);
        payload.put('email', lead.Email);
        payload.put('phone', lead.Phone);

        String body = JSON.serialize(payload);

        HttpRequest req = new HttpRequest();
        req.setEndpoint('callout:UWM_AWS/uwm/loan-import');
        req.setMethod('POST');
        req.setHeader('Content-Type', 'application/json');
        req.setBody(body);

        Http http = new Http();
        HttpResponse res = http.send(req);

        if(res.getStatusCode() == 200){

            Map<String, Object> response =
                (Map<String, Object>) JSON.deserializeUntyped(res.getBody());

            String loanId = (String) response.get('loanId');

            return loanId;

        } else {

            throw new AuraHandledException(
                'AWS/UWM Loan creation failed: ' + res.getBody()
            );
        }
        
    }
}