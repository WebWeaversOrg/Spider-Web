@IsTest
private class LoanStatusControllerTest {

    // ── Test data factory ─────────────────────────────────────────────────

    private static Opportunity createOppWithLoanNumber(String loanNumber) {
        Account acct = new Account(Name = 'Test Account');
        insert acct;

        Opportunity opp = new Opportunity(
            Name            = 'Test Loan Status Opp',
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
            Name      = 'Test No Loan Opp',
            AccountId = acct.Id,
            StageName = 'Prospecting',
            CloseDate = Date.today().addDays(30)
        );
        insert opp;
        return opp;
    }

    // ── Mocks ─────────────────────────────────────────────────────────────

    private class StatusMockSuccess implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(JSON.serialize(new Map<String, Object>{
                'success' => true,
                'correlationId' => 'cid-status-001',
                'loanNumber' => 'LN-12345',
                'count' => 3,
                'currentStatus' => new Map<String, Object>{
                    'Status' => 'Underwriting',
                    'StatusDescription' => 'In Underwriting Review',
                    'StatusDate' => '2026-04-05'
                },
                'history' => new List<Object>{
                    new Map<String, Object>{ 'Status' => 'Imported', 'StatusDate' => '2026-04-01' },
                    new Map<String, Object>{ 'Status' => 'Submitted', 'StatusDate' => '2026-04-02' },
                    new Map<String, Object>{ 'Status' => 'Underwriting', 'StatusDate' => '2026-04-05' }
                }
            }));
            return res;
        }
    }

    private class StatusMockStringStatus implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(JSON.serialize(new Map<String, Object>{
                'success' => true,
                'correlationId' => 'cid-status-002',
                'loanNumber' => 'LN-99999',
                'count' => 1,
                'currentStatus' => 'Clear To Close'
            }));
            return res;
        }
    }

    private class StatusMockFailure implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(502);
            res.setHeader('Content-Type', 'application/json');
            res.setBody('{"success":false,"message":"OAuth token request failed"}');
            return res;
        }
    }

    // ── Tests ─────────────────────────────────────────────────────────────

    @IsTest
    static void testGetStatus_Success() {
        Opportunity opp = createOppWithLoanNumber('LN-12345');
        Test.setMock(HttpCalloutMock.class, new StatusMockSuccess());

        Test.startTest();
        LoanStatusController.StatusResult r = LoanStatusController.getStatus(opp.Id);
        Test.stopTest();

        System.assertEquals(true, r.success);
        System.assertEquals('cid-status-001', r.correlationId);
        System.assertEquals('LN-12345', r.loanNumber);
        System.assertEquals('Underwriting', r.currentStatus);
        System.assertEquals('Underwriting', r.mappedStatus);
        System.assertEquals(3, r.statusCount);
        System.assertEquals(false, r.synced, 'getStatus should NOT write back');
    }

    @IsTest
    static void testSyncStatus_WritesBack() {
        Opportunity opp = createOppWithLoanNumber('LN-12345');
        Test.setMock(HttpCalloutMock.class, new StatusMockSuccess());

        Test.startTest();
        LoanStatusController.StatusResult r = LoanStatusController.syncStatus(opp.Id);
        Test.stopTest();

        System.assertEquals(true, r.success);
        System.assertEquals(true, r.synced, 'syncStatus should write back');
        System.assertEquals('Underwriting', r.mappedStatus);

        // Verify Opp was updated
        Opportunity updated = [SELECT UWM_Status__c, UWM_Last_Sync__c FROM Opportunity WHERE Id = :opp.Id];
        System.assertEquals('Underwriting', updated.UWM_Status__c);
        System.assertNotEquals(null, updated.UWM_Last_Sync__c);
    }

    @IsTest
    static void testGetStatus_StringCurrentStatus() {
        Opportunity opp = createOppWithLoanNumber('LN-99999');
        Test.setMock(HttpCalloutMock.class, new StatusMockStringStatus());

        Test.startTest();
        LoanStatusController.StatusResult r = LoanStatusController.getStatus(opp.Id);
        Test.stopTest();

        System.assertEquals(true, r.success);
        System.assertEquals('Clear To Close', r.currentStatus);
        System.assertEquals('Clear To Close', r.mappedStatus);
    }

    @IsTest
    static void testGetStatus_NoLoanNumber() {
        Opportunity opp = createOppWithoutLoanNumber();

        Test.startTest();
        LoanStatusController.StatusResult r = LoanStatusController.getStatus(opp.Id);
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('No UWM Loan Number'));
    }

    @IsTest
    static void testGetStatus_LambdaError() {
        Opportunity opp = createOppWithLoanNumber('LN-FAIL');
        Test.setMock(HttpCalloutMock.class, new StatusMockFailure());

        Test.startTest();
        LoanStatusController.StatusResult r = LoanStatusController.getStatus(opp.Id);
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('502'));
    }

    @IsTest
    static void testSyncStatus_NoLoanNumber() {
        Opportunity opp = createOppWithoutLoanNumber();

        Test.startTest();
        LoanStatusController.StatusResult r = LoanStatusController.syncStatus(opp.Id);
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assertEquals(false, r.synced);
    }
}