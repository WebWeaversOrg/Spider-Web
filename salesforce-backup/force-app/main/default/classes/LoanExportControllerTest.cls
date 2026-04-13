@IsTest
private class LoanExportControllerTest {

    private static Opportunity createOppWithLoanNumber(String loanNumber) {
        Account acct = new Account(Name = 'Test Account');
        insert acct;
        Opportunity opp = new Opportunity(
            Name               = 'Test Loan Export',
            AccountId          = acct.Id,
            StageName          = 'Prospecting',
            CloseDate          = Date.today().addDays(30),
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

    /**
     * Mocks the loan-export-download Lambda which now returns a presigned S3 URL
     * instead of inline content. Shape:
     *   { success, loanNumber, format, filename, sizeBytes, contentType,
     *     downloadUrl, expiresInSeconds, metadata }
     */
    private class ExportMockSuccess implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(JSON.serialize(new Map<String, Object>{
                'success'          => true,
                'loanNumber'       => '1234567890',
                'format'           => 'xml',
                'filename'         => 'ulad_1234567890.xml',
                'sizeBytes'        => 45328,
                'contentType'      => 'application/xml',
                'downloadUrl'      => 'https://nexa-uwm-loan-exports.s3.us-east-2.amazonaws.com/exports/1234567890/latest.xml?X-Amz-Signature=fake',
                'expiresInSeconds' => 300,
                'metadata'         => new Map<String, Object>()
            }));
            return res;
        }
    }

    private class ExportMockNotFound implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(404);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(JSON.serialize(new Map<String, Object>{
                'success'    => false,
                'message'    => 'No export found for loan 9999999999. UWM has not pushed an export yet.',
                'loanNumber' => '9999999999'
            }));
            return res;
        }
    }

    private class ExportMockHttpError implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(502);
            res.setHeader('Content-Type', 'application/json');
            res.setBody('{"success":false,"message":"Gateway timeout"}');
            return res;
        }
    }

    private class ExportMockMissingUrl implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            // Lambda returned 200 + success=true but no downloadUrl — defensive case
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody('{"success":true,"loanNumber":"1234567890","format":"xml"}');
            return res;
        }
    }

    @IsTest
    static void testExportLoan_Success() {
        Opportunity opp = createOppWithLoanNumber('1234567890');
        Test.setMock(HttpCalloutMock.class, new ExportMockSuccess());

        Test.startTest();
        LoanExportController.ExportResult r = LoanExportController.exportLoan(opp.Id);
        Test.stopTest();

        System.assertEquals(true, r.success, 'Should succeed when Lambda returns a presigned URL');
        System.assertEquals('1234567890', r.loanNumber);
        System.assertEquals('xml', r.format);
        System.assertEquals('ulad_1234567890.xml', r.filename);
        System.assertEquals(45328, r.sizeBytes);
        System.assertEquals(300, r.expiresInSeconds);
        System.assert(String.isNotBlank(r.downloadUrl), 'downloadUrl must be populated');
        System.assert(r.downloadUrl.startsWith('https://'), 'downloadUrl must be HTTPS');
    }

    @IsTest
    static void testExportLoan_NoLoanNumber() {
        Opportunity opp = createOppWithoutLoanNumber();

        Test.startTest();
        LoanExportController.ExportResult r = LoanExportController.exportLoan(opp.Id);
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('No UWM Loan Number'));
    }

    @IsTest
    static void testExportLoan_NotFound() {
        Opportunity opp = createOppWithLoanNumber('9999999999');
        Test.setMock(HttpCalloutMock.class, new ExportMockNotFound());

        Test.startTest();
        LoanExportController.ExportResult r = LoanExportController.exportLoan(opp.Id);
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('No export available'));
    }

    @IsTest
    static void testExportLoan_HttpError() {
        Opportunity opp = createOppWithLoanNumber('1234567890');
        Test.setMock(HttpCalloutMock.class, new ExportMockHttpError());

        Test.startTest();
        LoanExportController.ExportResult r = LoanExportController.exportLoan(opp.Id);
        Test.stopTest();

        System.assertEquals(false, r.success);
        System.assert(r.errorMessage.contains('502'));
    }

    @IsTest
    static void testExportLoan_MissingDownloadUrl() {
        Opportunity opp = createOppWithLoanNumber('1234567890');
        Test.setMock(HttpCalloutMock.class, new ExportMockMissingUrl());

        Test.startTest();
        LoanExportController.ExportResult r = LoanExportController.exportLoan(opp.Id);
        Test.stopTest();

        System.assertEquals(false, r.success, 'Must reject responses with no downloadUrl');
        System.assert(r.errorMessage.contains('downloadUrl'));
    }
}