@IsTest
private class InsightsControllerTest {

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
                    'errorCount' => 0
                },
                'uwm' => new Map<String, Object>{
                    'raw' => new Map<String, Object>{
                        'data' => new Map<String, Object>{
                            'Loans' => new List<Object>{
                                new Map<String, Object>{
                                    'LoanId' => '1234567890',
                                    'PrimaryBorrowerFirstName' => 'John',
                                    'PrimaryBorrowerLastName' => 'Doe',
                                    'BaseLoanAmount' => 250000,
                                    'LoanRate' => 6.5,
                                    'LoanType' => 'Conventional'
                                }
                            }
                        }
                    }
                }
            }));
            return res;
        }
    }

    private class InsightsMockSuccessWithGraphQLErrors implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(JSON.serialize(new Map<String, Object>{
                'success' => true,
                'correlationId' => 'cid-insights-002',
                'normalized' => new Map<String, Object>{
                    'hasErrors' => true,
                    'errorCount' => 2
                },
                'uwm' => new Map<String, Object>{
                    'raw' => new Map<String, Object>{
                        'errors' => new List<Object>{
                            new Map<String, Object>{ 'message' => 'GraphQL error 1' },
                            new Map<String, Object>{ 'message' => 'GraphQL error 2' }
                        }
                    }
                }
            }));
            return res;
        }
    }

    private class InsightsMockLambdaFailure implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(JSON.serialize(new Map<String, Object>{
                'success' => false,
                'message' => 'Token acquisition failed.'
            }));
            return res;
        }
    }

    private class InsightsMockHttpError implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(500);
            res.setHeader('Content-Type', 'application/json');
            res.setBody('{"success":false,"message":"Internal server error"}');
            return res;
        }
    }

    private static Opportunity createOppWithLoanId(String loanId) {
        Account acct = new Account(Name = 'Insights Test Account');
        insert acct;

        Opportunity opp = new Opportunity(
        Name = 'Insights Test Opp',
        AccountId = acct.Id,
        StageName = 'Prospecting',
        CloseDate = Date.today().addDays(30),
        UWM_Loan_Id__c = loanId
        );
        insert opp;
        return opp;
    }

    private static Opportunity createOppWithoutLoanId() {
        Account acct = new Account(Name = 'Insights No Loan Account');
        insert acct;

        Opportunity opp = new Opportunity(
        Name = 'Insights No Loan Opp',
        AccountId = acct.Id,
        StageName = 'Prospecting',
        CloseDate = Date.today().addDays(30)
        );
        insert opp;
        return opp;
    }

    @IsTest
    static void testGetQueryOptions() {
        Test.startTest();
        List<InsightsController.QueryOption> opts = InsightsController.getQueryOptions();
        Test.stopTest();

        System.assertEquals(3, opts.size());
        System.assertEquals('loan_summary', opts[0].value);
        System.assertEquals('loan_officers', opts[1].value);
        System.assertEquals('custom', opts[2].value);
    }

    @IsTest
    static void testRunQuery_Pipeline() {
        Opportunity opp = createOppWithLoanId('1234567890');
        Test.setMock(HttpCalloutMock.class, new InsightsMockSuccess());

        Test.startTest();
        InsightsController.InsightsResult resp =
        InsightsController.runQuery(opp.Id, 'loan_summary', null);
        Test.stopTest();

        System.assertEquals(true, resp.success);
        System.assertEquals('cid-insights-001', resp.correlationId);
        System.assertEquals(false, resp.hasGraphQLErrors);
        System.assertEquals(0, resp.errorCount);
        System.assert(String.isNotBlank(resp.rawData));
        System.assert(resp.rawData.contains('1234567890'));
        System.assertEquals(null, resp.errorMessage);
    }

    @IsTest
    static void testRunQuery_LoanSummary_NoLoanNumber() {
        Opportunity opp = createOppWithoutLoanId();

        Test.startTest();
        InsightsController.InsightsResult resp =
        InsightsController.runQuery(opp.Id, 'loan_summary', null);
        Test.stopTest();

        System.assertEquals(false, resp.success);
        System.assert(resp.errorMessage.contains('No query to execute'));
    }

    @IsTest
    static void testRunQuery_LoanOfficers_Success() {
        Opportunity opp = createOppWithoutLoanId();
        Test.setMock(HttpCalloutMock.class, new InsightsMockSuccessWithGraphQLErrors());

        Test.startTest();
        InsightsController.InsightsResult resp =
        InsightsController.runQuery(opp.Id, 'loan_officers', null);
        Test.stopTest();

        System.assertEquals(true, resp.success);
        System.assertEquals('cid-insights-002', resp.correlationId);
        System.assertEquals(true, resp.hasGraphQLErrors);
        System.assertEquals(2, resp.errorCount);
        System.assert(String.isNotBlank(resp.rawData));
    }

    @IsTest
    static void testRunQuery_TokenError() {
        Opportunity opp = createOppWithLoanId('1234567890');
        Test.setMock(HttpCalloutMock.class, new InsightsMockLambdaFailure());

        Test.startTest();
        InsightsController.InsightsResult resp =
        InsightsController.runQuery(opp.Id, 'loan_summary', null);
        Test.stopTest();

        System.assertEquals(false, resp.success);
        System.assert(resp.errorMessage.contains('Token acquisition failed'));
    }

    @IsTest
    static void testRunQuery_HttpError() {
        Opportunity opp = createOppWithLoanId('1234567890');
        Test.setMock(HttpCalloutMock.class, new InsightsMockHttpError());

        Test.startTest();
        InsightsController.InsightsResult resp =
        InsightsController.runQuery(opp.Id, 'loan_summary', null);
        Test.stopTest();

        System.assertEquals(false, resp.success);
        System.assert(resp.errorMessage.contains('Lambda returned HTTP 500'));
    }

    @IsTest
    static void testRunQuery_CustomQuery_Success() {
        Opportunity opp = createOppWithoutLoanId();
        Test.setMock(HttpCalloutMock.class, new InsightsMockSuccess());

        String customQuery = '{ LoanOfficers { FirstName LastName NMLS Email ActiveFlag } }';

        Test.startTest();
        InsightsController.InsightsResult resp =
        InsightsController.runQuery(opp.Id, 'custom', customQuery);
        Test.stopTest();

        System.assertEquals(true, resp.success);
        System.assert(String.isNotBlank(resp.rawData));
    }

    @IsTest
    static void testRunQuery_CustomQuery_Blank() {
        Opportunity opp = createOppWithoutLoanId();

        Test.startTest();
        InsightsController.InsightsResult resp =
        InsightsController.runQuery(opp.Id, 'custom', null);
        Test.stopTest();

        System.assertEquals(false, resp.success);
        System.assert(resp.errorMessage.contains('No query to execute'));
    }

    @IsTest
    static void testRunQuery_CustomQuery_InvalidRootThrows() {
        Opportunity opp = createOppWithoutLoanId();

        Test.startTest();
        InsightsController.InsightsResult resp =
        InsightsController.runQuery(opp.Id, 'custom', '{ Users { Id Name } }');
        Test.stopTest();

        System.assertEquals(false, resp.success);
        System.assert(String.isNotBlank(resp.errorMessage));
    }

}
