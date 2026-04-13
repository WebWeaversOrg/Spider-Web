@IsTest
private class ConditionDocsControllerTest {

    private static Opportunity createOppWithLoanNumber(String loanNumber) {
        Account acct = new Account(Name = 'Test Account');
        insert acct;
        Opportunity opp = new Opportunity(
            Name            = 'Test Condition Docs',
            AccountId       = acct.Id,
            StageName       = 'Prospecting',
            CloseDate       = Date.today().addDays(30),
            UWM_Loan_Number__c = loanNumber
        );
        insert opp;
        return opp;
    }

    private static Opportunity createOppWithoutLoanNumber() {
        Account acct = new Account(Name = 'Test Account');
        insert acct;
        Opportunity opp = new Opportunity(
            Name      = 'Test No Loan',
            AccountId = acct.Id,
            StageName = 'Prospecting',
            CloseDate = Date.today().addDays(30)
        );
        insert opp;
        return opp;
    }

    private class SubmitMockSuccess implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(JSON.serialize(new Map<String, Object>{
                'success' => true,
                'correlationId' => 'cid-cond-001',
                'code' => 'ATTACHMENT_SUBMIT_OK',
                'request' => new Map<String, Object>{
                    'loanNumber' => '1234567890',
                    'attachmentCount' => 1,
                    'submittedDocumentTypes' => new List<String>{ 'Underwriter II Conditions' }
                },
                'normalized' => new Map<String, Object>{
                    'fullySubmitted' => true,
                    'partiallySubmitted' => false,
                    'rejected' => false,
                    'errorCount' => 0,
                    'errors' => new List<String>()
                }
            }));
            return res;
        }
    }

    private class SubmitMockPartial implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(JSON.serialize(new Map<String, Object>{
                'success' => true,
                'correlationId' => 'cid-cond-002',
                'normalized' => new Map<String, Object>{
                    'fullySubmitted' => false,
                    'partiallySubmitted' => true,
                    'rejected' => false,
                    'errorCount' => 1,
                    'errors' => new List<String>{ 'Unprocessable Content' }
                }
            }));
            return res;
        }
    }

    private class SubmitMockValidationError implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(JSON.serialize(new Map<String, Object>{
                'success' => false,
                'correlationId' => 'cid-cond-003',
                'code' => 'VALIDATION_FAILED',
                'message' => 'Request validation failed.',
                'validation' => new Map<String, Object>{
                    'isValid' => false,
                    'errorCount' => 1,
                    'errors' => new List<String>{ 'attachments[0].documentType must be one of the allowed types' }
                }
            }));
            return res;
        }
    }

    @IsTest
    static void testGetDocumentTypes() {
        List<String> types = ConditionDocsController.getDocumentTypes();
        System.assertEquals(6, types.size());
        System.assert(types.contains('All Conditions'));
        System.assert(types.contains('Master Conditions'));
    }

    @IsTest
    static void testSubmit_Success() {
        Opportunity opp = createOppWithLoanNumber('1234567890');
        Test.setMock(HttpCalloutMock.class, new SubmitMockSuccess());

        Test.startTest();
        ConditionDocsController.SubmitResult r = ConditionDocsController.submitAttachments(
            opp.Id, 'Underwriter II Conditions', '1234', '123456789_1_123', 'See page 3'
        );
        Test.stopTest();

        System.assertEquals(true, r.success);
        System.assertEquals('cid-cond-001', r.correlationId);
        System.assertEquals(true, r.fullySubmitted);
        System.assertEquals(false, r.partiallySubmitted);
        System.assertEquals(0, r.errorCount);
    }

    @IsTest
    static void testSubmit_PartialSuccess() {
        Opportunity opp = createOppWithLoanNumber('1234567890');
        Test.setMock(HttpCalloutMock.class, new SubmitMockPartial());

        Test.startTest();
        ConditionDocsController.SubmitResult r = ConditionDocsController.submitAttachments(
            opp.Id, 'Senior Underwriter Conditions', '5678', '987654321_1_321', null
        );
        Test.stopTest();

        System.assertEquals(true, r.success);
        System.assertEquals(true, r.partiallySubmitted);
        System.assertEquals(1, r.errorCount);
    }

    @IsTest
    static void testSubmit_NoLoanNumber() {
        Opportunity opp = createOppWithoutLoanNumber();

        Test.startTest();
        ConditionDocsController.SubmitResult r = ConditionDocsController.submitAttachments(
            opp.Id, 'All Conditions', '1234', '123_1_1', null
        );
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('No UWM Loan Number'));
    }

    @IsTest
    static void testSubmit_InvalidDocType() {
        Opportunity opp = createOppWithLoanNumber('1234567890');

        Test.startTest();
        ConditionDocsController.SubmitResult r = ConditionDocsController.submitAttachments(
            opp.Id, 'Invalid Type', '1234', '123_1_1', null
        );
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('Invalid document type'));
    }

    @IsTest
    static void testSubmit_MissingDocIds() {
        Opportunity opp = createOppWithLoanNumber('1234567890');

        Test.startTest();
        ConditionDocsController.SubmitResult r = ConditionDocsController.submitAttachments(
            opp.Id, 'All Conditions', '', '123_1_1', null
        );
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('Document ID'));
    }

    @IsTest
    static void testSubmit_MissingConditionIds() {
        Opportunity opp = createOppWithLoanNumber('1234567890');

        Test.startTest();
        ConditionDocsController.SubmitResult r = ConditionDocsController.submitAttachments(
            opp.Id, 'All Conditions', '1234', '', null
        );
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('Condition ID'));
    }

    @IsTest
    static void testSubmit_ValidationError() {
        Opportunity opp = createOppWithLoanNumber('1234567890');
        Test.setMock(HttpCalloutMock.class, new SubmitMockValidationError());

        Test.startTest();
        ConditionDocsController.SubmitResult r = ConditionDocsController.submitAttachments(
            opp.Id, 'All Conditions', '1234', '123_1_1', null
        );
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('validation failed'));
        System.assertEquals(1, r.errors.size());
    }

    @IsTest
    static void testSubmit_MultipleDocIds() {
        Opportunity opp = createOppWithLoanNumber('1234567890');
        Test.setMock(HttpCalloutMock.class, new SubmitMockSuccess());

        Test.startTest();
        ConditionDocsController.SubmitResult r = ConditionDocsController.submitAttachments(
            opp.Id, 'All Conditions', '1234, 5678, 9012', '123_1_1, 456_2_2', 'Multiple docs'
        );
        Test.stopTest();

        System.assertEquals(true, r.success);
    }
}