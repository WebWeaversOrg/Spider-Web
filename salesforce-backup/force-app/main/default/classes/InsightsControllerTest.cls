@IsTest
private class InsightsControllerTest {

    private static Opportunity createOppWithLoanNumber(String loanNumber) {
        Account acct = new Account(Name = 'Test Account');
        insert acct;
        Opportunity opp = new Opportunity(
            Name            = 'Test Insights Opp',
            AccountId       = acct.Id,
            StageName       = 'Prospecting',
            CloseDate       = Date.today().addDays(30),
            UWM_Loan_Number__c = loanNumber
        );
        insert opp;
        return opp;
    }

    private class InsightsMockSuccess implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(JSON.serialize(new Map<String, Object>{
                'success' => true,
                'correlationId' => 'cid-insights-001',
                'normalized' => new Map<String, Object>{
                    'hasErrors' => false,
                    'errorCount' => 0,
                    'dataFieldExists' => true
                },
                'uwm' => new Map<String, Object>{
                    'httpStatus' => 200,
                    'raw' => new Map<String, Object>{
                        'data' => new Map<String, Object>{
                            'Loans' => new List<Object>{
                                new Map<String, Object>{
                                    'LoanId' => '1234567890',
                                    'PrimaryBorrowerFirstName' => 'John',
                                    'PrimaryBorrowerLastName' => 'Doe',
                                    'BaseLoanAmount' => 250000,
                                    'CurrentMilestone' => 'Underwriting'
                                }
                            }
                        }
                    }
                }
            }));
            return res;
        }
    }

    private class InsightsMockError implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(JSON.serialize(new Map<String, Object>{
                'success' => false,
                'correlationId' => 'cid-insights-err',
                'code' => 'TOKEN_REQUEST_FAILED',
                'message' => 'Failed to obtain Insights access token.'
            }));
            return res;
        }
    }

    private class InsightsMockHttpError implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(500);
            res.setBody('Internal Server Error');
            return res;
        }
    }

    @IsTest
    static void testGetQueryOptions() {
        List<InsightsController.QueryOption> options = InsightsController.getQueryOptions();
        System.assertEquals(4, options.size());
        System.assertEquals('loan_summary', options[0].value);
        System.assertEquals('custom', options[3].value);
    }

    @IsTest
    static void testRunQuery_LoanSummary() {
        Opportunity opp = createOppWithLoanNumber('1234567890');
        Test.setMock(HttpCalloutMock.class, new InsightsMockSuccess());

        Test.startTest();
        InsightsController.InsightsResult r =
            InsightsController.runQuery(opp.Id, 'loan_summary', null);
        Test.stopTest();

        System.assertEquals(true, r.success);
        System.assertEquals('cid-insights-001', r.correlationId);
        System.assertEquals(false, r.hasGraphQLErrors);
        System.assert(r.rawData.contains('John'));
    }

    @IsTest
    static void testRunQuery_Pipeline() {
        Opportunity opp = createOppWithLoanNumber('1234567890');
        Test.setMock(HttpCalloutMock.class, new InsightsMockSuccess());

        Test.startTest();
        InsightsController.InsightsResult r =
            InsightsController.runQuery(opp.Id, 'pipeline', null);
        Test.stopTest();

        System.assertEquals(true, r.success);
    }

    @IsTest
    static void testRunQuery_Custom() {
        Opportunity opp = createOppWithLoanNumber('1234567890');
        Test.setMock(HttpCalloutMock.class, new InsightsMockSuccess());

        Test.startTest();
        InsightsController.InsightsResult r =
            InsightsController.runQuery(opp.Id, 'custom', '{ Loans { LoanId } }');
        Test.stopTest();

        System.assertEquals(true, r.success);
    }

    @IsTest
    static void testRunQuery_EmptyCustom() {
        Opportunity opp = createOppWithLoanNumber('1234567890');

        Test.startTest();
        InsightsController.InsightsResult r =
            InsightsController.runQuery(opp.Id, 'custom', '');
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('No query'));
    }

    @IsTest
    static void testRunQuery_TokenError() {
        Opportunity opp = createOppWithLoanNumber('1234567890');
        Test.setMock(HttpCalloutMock.class, new InsightsMockError());

        Test.startTest();
        InsightsController.InsightsResult r =
            InsightsController.runQuery(opp.Id, 'pipeline', null);
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('access token'));
    }

    @IsTest
    static void testRunQuery_HttpError() {
        Opportunity opp = createOppWithLoanNumber('1234567890');
        Test.setMock(HttpCalloutMock.class, new InsightsMockHttpError());

        Test.startTest();
        InsightsController.InsightsResult r =
            InsightsController.runQuery(opp.Id, 'pipeline', null);
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('500'));
    }
}