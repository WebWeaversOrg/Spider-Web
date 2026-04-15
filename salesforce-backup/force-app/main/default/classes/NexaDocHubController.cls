public with sharing class NexaDocHubController {

    private static final String NAMED_CRED = 'callout:Nexa_Doc_Hub';

    @AuraEnabled
    public static Map<String, Object> sendPortalInvite(
    String recordId,
    String recordType,
    String email,
    String firstName,
    String lastName
    ) {
        if (String.isBlank(email)) {
            throw new AuraHandledException(
            'An email address is required before sending the portal link.'
            );
        }

        String loName = [SELECT Name FROM User WHERE Id = :UserInfo.getUserId() LIMIT 1].Name;
        Organization org = [SELECT Id FROM Organization LIMIT 1];
        String orgId = org.Id;

        Map<String, Object> requestBody = new Map<String, Object>{
            'email'          => email,
            'firstName'      => firstName,
            'lastName'       => lastName,
            'sfRecordId'     => recordId,
            'sfRecordType'   => recordType,
            'sfOrgId'        => orgId,
            'loanOfficerName'=> loName
        };

        HttpRequest req = new HttpRequest();
        req.setEndpoint(NAMED_CRED + '/invite/generate');
        req.setMethod('POST');
        req.setHeader('Content-Type', 'application/json');
        req.setBody(JSON.serialize(requestBody));
        req.setTimeout(30000);

        HttpResponse res = new Http().send(req);

        if (res.getStatusCode() != 200) {
            Map<String, Object> errBody = (Map<String, Object>) JSON.deserializeUntyped(res.getBody());
            String errMsg = (String) errBody.get('error');
            throw new AuraHandledException(
            'Portal send failed: ' + (String.isNotBlank(errMsg) ? errMsg : res.getStatus())
            );
        }

        Map<String, Object> responseData = (Map<String, Object>) JSON.deserializeUntyped(res.getBody());

        if (recordType == 'Lead') {
            Lead l = new Lead(Id = recordId);
            l.Status = 'Working - Contacted';
            l.Nexa_Portal_Sent__c = true;
            l.Nexa_Portal_Sent_At__c = DateTime.now();
            update l;
        } else if (recordType == 'Opportunity') {
            Opportunity o = new Opportunity(Id = recordId);
            o.Nexa_Portal_Sent__c = true;
            o.Nexa_Portal_Sent_At__c = DateTime.now();
            update o;
        }

        return responseData;
    }

    @AuraEnabled(cacheable=false)
    public static List<Nexa_Document__c> getDocumentsForRecord(String recordId) {
        return [
        SELECT
        Id,
        Nexa_Portal_Document_Id__c,
        Nexa_Document_Type__c,
        Nexa_Document_Note__c,
        Nexa_Content_Document_Id__c,
        Nexa_Uploader_Email__c,
        Nexa_Uploader_Name__c,
        Nexa_Uploaded_At__c,
        Name
        FROM Nexa_Document__c
        WHERE Nexa_SF_Record_Id__c = :recordId
        ORDER BY Nexa_Uploaded_At__c DESC
        LIMIT 200
        ];
    }

    @AuraEnabled
    public static String getDownloadUrl(String documentId, String sfRecordId) {
        List<Nexa_Document__c> docs = [
        SELECT Nexa_SF_Record_Id__c
        FROM Nexa_Document__c
        WHERE Nexa_Portal_Document_Id__c = :documentId
        LIMIT 1
        ];
        if (docs.isEmpty() || docs[0].Nexa_SF_Record_Id__c != sfRecordId) {
            throw new AuraHandledException('Document not found or access denied.');
        }

        HttpRequest req = new HttpRequest();
        req.setEndpoint(NAMED_CRED + '/documents/' + documentId + '/download-url?sfRecordId=' + sfRecordId);
        req.setMethod('GET');
        req.setTimeout(15000);

        HttpResponse res = new Http().send(req);
        if (res.getStatusCode() != 200) {
            throw new AuraHandledException('Unable to retrieve download link.');
        }

        Map<String, Object> data = (Map<String, Object>) JSON.deserializeUntyped(res.getBody());
        return (String) data.get('downloadUrl');
    }
}