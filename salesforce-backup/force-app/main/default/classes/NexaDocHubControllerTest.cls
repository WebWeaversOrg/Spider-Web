@IsTest
private class NexaDocHubControllerTest {

    private class InviteSuccessMock implements HttpCalloutMock {
        public HttpResponse respond(HttpRequest req) {
            System.assertEquals('POST', req.getMethod());
            System.assert(req.getEndpoint().contains('callout:Nexa_Doc_Hub/invite/generate'));
            System.assertEquals('application/json', req.getHeader('Content-Type'));

            Map<String, Object> body =
            (Map<String, Object>) JSON.deserializeUntyped(req.getBody());

            System.assertNotEquals(null, body.get('email'));
            System.assertNotEquals(null, body.get('sfRecordId'));
            System.assertNotEquals(null, body.get('sfRecordType'));
            System.assertNotEquals(null, body.get('sfOrgId'));
            System.assertNotEquals(null, body.get('loanOfficerName'));

            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody('{"ok":true,"inviteUrl":"https://portal.example.com/invite/abc123"}');
            return res;
        }
    }

    private class InviteFailureMock implements HttpCalloutMock {
        public HttpResponse respond(HttpRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(500);
            res.setHeader('Content-Type', 'application/json');
            res.setBody('{"error":"backend invite failed"}');
            return res;
        }
    }

    private class DownloadSuccessMock implements HttpCalloutMock {
        public HttpResponse respond(HttpRequest req) {
            System.assertEquals('GET', req.getMethod());
            System.assert(req.getEndpoint().contains('callout:Nexa_Doc_Hub/documents/'));
            System.assert(req.getEndpoint().contains('/download-url?sfRecordId='));

            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody('{"downloadUrl":"https://files.example.com/download/xyz"}');
            return res;
        }
    }

    private class DownloadFailureMock implements HttpCalloutMock {
        public HttpResponse respond(HttpRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(500);
            res.setHeader('Content-Type', 'application/json');
            res.setBody('{"error":"download failure"}');
            return res;
        }
    }

    private static void populateRequiredFields(SObject sobj) {
        Map<String, Schema.SObjectField> fieldMap =
        sobj.getSObjectType().getDescribe().fields.getMap();

        for (String fieldName : fieldMap.keySet()) {
            Schema.DescribeFieldResult d = fieldMap.get(fieldName).getDescribe();

            if (!d.isCreateable()) continue;
            if (d.isNillable()) continue;
            if (d.isDefaultedOnCreate()) continue;
            if (sobj.get(fieldName) != null) continue;

            Schema.DisplayType t = d.getType();

            if (t == Schema.DisplayType.String
            || t == Schema.DisplayType.TextArea
            || t == Schema.DisplayType.EncryptedString
            || t == Schema.DisplayType.Phone
            || t == Schema.DisplayType.Url
            || t == Schema.DisplayType.Email
            || t == Schema.DisplayType.Id) {
                sobj.put(fieldName, 'TEST');
            } else if (t == Schema.DisplayType.Boolean) {
                sobj.put(fieldName, false);
            } else if (t == Schema.DisplayType.Date) {
                sobj.put(fieldName, Date.today());
            } else if (t == Schema.DisplayType.DateTime) {
                sobj.put(fieldName, System.now());
            } else if (t == Schema.DisplayType.Integer
            || t == Schema.DisplayType.Double
            || t == Schema.DisplayType.Currency
            || t == Schema.DisplayType.Percent) {
                sobj.put(fieldName, 1);
            } else if (t == Schema.DisplayType.Long) {
                sobj.put(fieldName, 1L);
            } else if (t == Schema.DisplayType.Picklist) {
                List<Schema.PicklistEntry> entries = d.getPicklistValues();
                for (Schema.PicklistEntry pe : entries) {
                    if (pe.isActive()) {
                        sobj.put(fieldName, pe.getValue());
                        break;
                    }
                }
            }
        }
    }

    private static Lead makeLead() {
        Lead l = new Lead(
        LastName = 'Portal Lead',
        Company = 'Test Company'
        );
        populateRequiredFields(l);
        return l;
    }

    private static Opportunity makeOpportunity() {
        Opportunity o = new Opportunity(
        Name = 'Portal Opportunity',
        StageName = 'Prospecting',
        CloseDate = Date.today().addDays(30)
        );
        populateRequiredFields(o);
        return o;
    }

    private static Nexa_Document__c makeDoc(
    String sfRecordId,
    String portalDocId,
    String nameValue,
    Datetime uploadedAt
    ) {
        Nexa_Document__c doc = new Nexa_Document__c(
        Name = nameValue,
        Nexa_SF_Record_Id__c = sfRecordId,
        Nexa_Portal_Document_Id__c = portalDocId,
        Nexa_Uploaded_At__c = uploadedAt,
        Nexa_Document_Type__c = 'Test Type',
        Nexa_Document_Note__c = 'Test Note',
        Nexa_Content_Document_Id__c = '069TESTDOCID',
        Nexa_Uploader_Email__c = 'uploader@example.com',
        Nexa_Uploader_Name__c = 'Uploader Name'
        );
        populateRequiredFields(doc);
        return doc;
    }

    @IsTest
    static void testSendPortalInvite_blankEmail_throws() {
        Lead l = makeLead();
        insert l;

        Boolean threw = false;

        Test.startTest();
        try {
            NexaDocHubController.sendPortalInvite(
            l.Id,
            'Lead',
            null,
            'John',
            'Doe'
            );
        } catch (AuraHandledException e) {
            threw = true;
        }
        Test.stopTest();

        System.assertEquals(true, threw);
    }

    @IsTest
    static void testSendPortalInvite_lead_success_updatesLead() {
        Lead l = makeLead();
        insert l;

        Test.setMock(HttpCalloutMock.class, new InviteSuccessMock());

        Test.startTest();
        Map<String, Object> resp = NexaDocHubController.sendPortalInvite(
        l.Id,
        'Lead',
        'lead@example.com',
        'John',
        'Doe'
        );
        Test.stopTest();

        System.assertEquals(true, (Boolean) resp.get('ok'));
        System.assertEquals(
        'https://portal.example.com/invite/abc123',
        (String) resp.get('inviteUrl')
        );

        Lead reloaded = [
        SELECT Status, Nexa_Portal_Sent__c, Nexa_Portal_Sent_At__c
        FROM Lead
        WHERE Id = :l.Id
        ];

        System.assertEquals('Working - Contacted', reloaded.Status);
        System.assertEquals(true, reloaded.Nexa_Portal_Sent__c);
        System.assertNotEquals(null, reloaded.Nexa_Portal_Sent_At__c);
    }

    @IsTest
    static void testSendPortalInvite_opportunity_success_updatesOpportunity() {
        Opportunity o = makeOpportunity();
        insert o;

        Test.setMock(HttpCalloutMock.class, new InviteSuccessMock());

        Test.startTest();
        Map<String, Object> resp = NexaDocHubController.sendPortalInvite(
        o.Id,
        'Opportunity',
        'opp@example.com',
        'Jane',
        'Smith'
        );
        Test.stopTest();

        System.assertEquals(true, (Boolean) resp.get('ok'));

        Opportunity reloaded = [
        SELECT Nexa_Portal_Sent__c, Nexa_Portal_Sent_At__c
        FROM Opportunity
        WHERE Id = :o.Id
        ];

        System.assertEquals(true, reloaded.Nexa_Portal_Sent__c);
        System.assertNotEquals(null, reloaded.Nexa_Portal_Sent_At__c);
    }

    @IsTest
    static void testSendPortalInvite_non200_throwsAuraHandledException() {
        Lead l = makeLead();
        insert l;

        Test.setMock(HttpCalloutMock.class, new InviteFailureMock());

        Boolean threw = false;

        Test.startTest();
        try {
            NexaDocHubController.sendPortalInvite(
            l.Id,
            'Lead',
            'lead@example.com',
            'John',
            'Doe'
            );
        } catch (AuraHandledException e) {
            threw = true;
        }
        Test.stopTest();

        System.assertEquals(true, threw);
    }

    @IsTest
    static void testGetDocumentsForRecord_ordersNewestFirst() {
        Lead l = makeLead();
        insert l;

        Datetime older = System.now().addHours(-2);
        Datetime newer = System.now().addHours(-1);

        Nexa_Document__c docOlder = makeDoc(l.Id, 'DOC-OLD', 'Older Doc', older);
        Nexa_Document__c docNewer = makeDoc(l.Id, 'DOC-NEW', 'Newer Doc', newer);
        insert new List<Nexa_Document__c>{ docOlder, docNewer };

        Test.startTest();
        List<Nexa_Document__c> docs = NexaDocHubController.getDocumentsForRecord(l.Id);
        Test.stopTest();

        System.assertEquals(2, docs.size());
        System.assertEquals('DOC-NEW', docs[0].Nexa_Portal_Document_Id__c);
        System.assertEquals('DOC-OLD', docs[1].Nexa_Portal_Document_Id__c);
    }

    @IsTest
    static void testGetDownloadUrl_success() {
        Lead l = makeLead();
        insert l;

        Nexa_Document__c doc = makeDoc(
        l.Id,
        'DOC-123',
        'Download Me',
        System.now()
        );
        insert doc;

        Test.setMock(HttpCalloutMock.class, new DownloadSuccessMock());

        Test.startTest();
        String url = NexaDocHubController.getDownloadUrl('DOC-123', l.Id);
        Test.stopTest();

        System.assertEquals('https://files.example.com/download/xyz', url);
    }

    @IsTest
    static void testGetDownloadUrl_accessDenied_throws() {
        Lead ownerLead = makeLead();
        insert ownerLead;

        Opportunity otherOpp = makeOpportunity();
        insert otherOpp;

        Nexa_Document__c doc = makeDoc(
        ownerLead.Id,
        'DOC-LOCKED',
        'Locked Doc',
        System.now()
        );
        insert doc;

        Boolean threw = false;

        Test.startTest();
        try {
            NexaDocHubController.getDownloadUrl('DOC-LOCKED', otherOpp.Id);
        } catch (AuraHandledException e) {
            threw = true;
        }
        Test.stopTest();

        System.assertEquals(true, threw);
    }

    @IsTest
    static void testGetDownloadUrl_non200_throws() {
        Lead l = makeLead();
        insert l;

        Nexa_Document__c doc = makeDoc(
        l.Id,
        'DOC-ERR',
        'Error Doc',
        System.now()
        );
        insert doc;

        Test.setMock(HttpCalloutMock.class, new DownloadFailureMock());

        Boolean threw = false;

        Test.startTest();
        try {
            NexaDocHubController.getDownloadUrl('DOC-ERR', l.Id);
        } catch (AuraHandledException e) {
            threw = true;
        }
        Test.stopTest();

        System.assertEquals(true, threw);
    }
}
