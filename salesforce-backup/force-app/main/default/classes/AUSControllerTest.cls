@isTest
private class AUSControllerTest {

    @TestSetup
    static void setup() {
        Account a = new Account(Name = 'Test Account');
        insert a;

        Opportunity opp = new Opportunity(
        Name = 'Test Opp',
        AccountId = a.Id,
        StageName = 'Prospecting',
        CloseDate = Date.today().addDays(30),
        UWM_Loan_Id__c = '1234567890'
        );
        insert opp;
    }

    static Opportunity getOpp() {
        return [SELECT Id, UWM_Loan_Id__c FROM Opportunity LIMIT 1];
    }

    // ─── attestFreeHardCredit ───────────────────────────────────────────

    @isTest
    static void testAttestFreeHardCredit_Success() {
        String mockBody = '{"success":true}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', mockBody));

        Test.startTest();
        AUSController.AUSResponse resp = AUSController.attestFreeHardCredit('1234567890', 456, 654321, '12345');
        Test.stopTest();

        System.assertEquals(true, resp.ok);
        System.assertEquals('Attestation confirmed.', resp.message);
    }

    @isTest
    static void testAttestFreeHardCredit_InvalidProperties() {
        String mockBody = 'One or more required properties were invalid.';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(400, 'Bad Request', mockBody));

        Test.startTest();
        AUSController.AUSResponse resp = AUSController.attestFreeHardCredit('1234567890', 456, 654321, '12345');
        Test.stopTest();

        System.assertEquals(false, resp.ok);
    }

    // ─── orderAUSWithFreeHardCredit ─────────────────────────────────────

    @isTest
    static void testOrderAUSWithFreeHardCredit_Success() {
        Opportunity opp = getOpp();

        // UWM response — build result string properly to avoid escaping issues
        Map<String, Object> resultInner = new Map<String, Object>{ 'message' => 'AUS ordered.', 'requestId' => 12345678 };
        Map<String, Object> envelope = new Map<String, Object>{
            'result' => JSON.serialize(resultInner),
            'success' => true,
            'errorMessage' => null,
            'errorMessages' => new List<String>()
        };
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', JSON.serialize(envelope)));

        Test.startTest();
        AUSController.AUSResponse resp = AUSController.orderAUSWithFreeHardCredit(opp.Id, 456, 654321, '12345');
        Test.stopTest();

        System.assertEquals(true, resp.ok);
        System.assertEquals('12345678', resp.requestId);
        System.assertEquals('Processing', resp.ausRecord.AUS_Status__c);
    }

    @isTest
    static void testOrderAUSWithFreeHardCredit_AttestationIncomplete() {
        Opportunity opp = getOpp();

        String mockBody = '{"message":"Unable to run free hard credit report since attestation for hard credit is not complete.","requestId":0}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(400, 'Bad Request', mockBody));

        Test.startTest();
        AUSController.AUSResponse resp = AUSController.orderAUSWithFreeHardCredit(opp.Id, 456, 654321, '12345');
        Test.stopTest();

        System.assertEquals(false, resp.ok);
        System.assertEquals('Failed', resp.ausRecord.AUS_Status__c);
    }

    // ─── checkCredentialsStatus ─────────────────────────────────────────

    @isTest
    static void testCheckCredentialsStatus_HasBoth() {
        String mockBody = '{"hasAccountCredentials":true,"hasIndividualCredentials":true,"success":true,"errorMessage":null,"errorMessages":[]}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', mockBody));

        Test.startTest();
        AUSController.CredentialsStatusResponse resp =
        AUSController.checkCredentialsStatus('456', '1234567890');
        Test.stopTest();

        System.assertEquals(true, resp.ok);
        System.assertEquals(true, resp.hasAccountCredentials);
        System.assertEquals(true, resp.hasIndividualCredentials);
    }

    @isTest
    static void testCheckCredentialsStatus_NoneFound() {
        String mockBody = '{"hasAccountCredentials":false,"hasIndividualCredentials":false,"success":true,"errorMessage":null,"errorMessages":[]}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', mockBody));

        Test.startTest();
        AUSController.CredentialsStatusResponse resp =
        AUSController.checkCredentialsStatus('456', '1234567890');
        Test.stopTest();

        System.assertEquals(true, resp.ok);
        System.assertEquals(false, resp.hasAccountCredentials);
        System.assert(resp.message.contains('No AUS credentials'));
    }

    @isTest
    static void testCheckCredentialsStatus_MissingParams() {
        AUSController.CredentialsStatusResponse resp =
        AUSController.checkCredentialsStatus('', '');

        System.assertEquals(false, resp.ok);
        System.assert(resp.message.contains('required'));
    }

    // ─── orderAUS ───────────────────────────────────────────────────────

    @isTest
    static void testOrderAUS_Success() {
        Opportunity opp = getOpp();

        Map<String, Object> resultInner = new Map<String, Object>{ 'message' => 'AUS ordered.', 'requestId' => 123456 };
        Map<String, Object> envelope = new Map<String, Object>{
            'result' => JSON.serialize(resultInner),
            'success' => true,
            'errorMessage' => null,
            'errorMessages' => new List<String>()
        };
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', JSON.serialize(envelope)));

        Map<String, Object> orderParams = new Map<String, Object>{
            'ausCreditType' => 'NoSafeCheck',
            'reissue' => true,
            'customers' => new List<Map<String, Object>>{
                new Map<String, Object>{
                    'socialSecurityNumber' => '123-45-6789',
                    'customerRecordId' => 1234567,
                    'firstName' => 'John',
                    'lastName' => 'Doe',
                    'creditReferenceNumber' => '999999999999999'
                }
            }
        };

        Test.startTest();
        AUSController.AUSResponse resp = AUSController.orderAUS(opp.Id, 'DU', orderParams);
        Test.stopTest();

        System.assertEquals(true, resp.ok, 'order should succeed');
        System.assertEquals('123456', resp.requestId);
    }

    @isTest
    static void testOrderAUS_NoLoanNumber() {
        Account a = new Account(Name = 'No Loan Acct');
        insert a;
        Opportunity opp = new Opportunity(Name = 'No Loan', AccountId = a.Id, StageName = 'Prospecting', CloseDate = Date.today().addDays(30));
        insert opp;

        try {
            AUSController.orderAUS(opp.Id, 'DU', null);
            System.assert(false, 'Should have thrown');
        } catch (AuraHandledException e) {
            System.assert(e.getMessage().length() > 0);
        }
    }

    // ─── saveCredentials ────────────────────────────────────────────────

    @isTest
    static void testSaveCredentials_Success() {
        String mockBody = '{"success":true,"errorMessage":null,"errorMessages":[]}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', mockBody));

        Test.startTest();
        AUSController.AUSResponse resp = AUSController.saveCredentials(123, 'Username', 'Password', 'Individual', 456);
        Test.stopTest();

        System.assertEquals(true, resp.ok);
    }

    @isTest
    static void testSaveCredentials_AlreadyExist() {
        String mockBody = '{"success":false,"errorMessage":null,"errorMessages":["Credentials already exist and cannot be updated."]}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(400, 'Bad Request', mockBody));

        Test.startTest();
        AUSController.AUSResponse resp = AUSController.saveCredentials(123, 'Username', 'Password', 'Account', 456);
        Test.stopTest();

        System.assertEquals(false, resp.ok);
        System.assert(resp.message.contains('already exist'));
    }

    // ─── getOrderStatus ─────────────────────────────────────────────────

    @isTest
    static void testGetOrderStatus_InProgress() {
        Opportunity opp = getOpp();
        AUS_Result__c aus = new AUS_Result__c(Opportunity__c = opp.Id, AUS_Type__c = 'DU', AUS_Status__c = 'Processing', Request_Id__c = 'REQ-001', UWM_Loan_Id__c = '1234567890');
        insert aus;

        String mockBody = '{"result":"{\\"message\\":\\"InProgress\\"}","success":true,"errorMessage":null,"errorMessages":[]}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', mockBody));

        Test.startTest();
        AUSController.AUSResponse resp = AUSController.getOrderStatus(aus.Id);
        Test.stopTest();

        System.assertEquals(true, resp.ok);
        System.assertEquals('InProgress', resp.orderStatus);
    }

    @isTest
    static void testGetOrderStatus_Completed() {
        Opportunity opp = getOpp();
        AUS_Result__c aus = new AUS_Result__c(Opportunity__c = opp.Id, AUS_Type__c = 'DU', AUS_Status__c = 'Processing', Request_Id__c = 'REQ-002', UWM_Loan_Id__c = '1234567890');
        insert aus;

        String mockBody = '{"result":"{\\"message\\":\\"Completed\\"}","success":true,"errorMessage":null,"errorMessages":[]}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', mockBody));

        Test.startTest();
        AUSController.AUSResponse resp = AUSController.getOrderStatus(aus.Id);
        Test.stopTest();

        System.assertEquals(true, resp.ok);
        System.assertEquals('Completed', resp.orderStatus);

        AUS_Result__c updated = [SELECT AUS_Status__c FROM AUS_Result__c WHERE Id = :aus.Id];
        System.assertEquals('Completed', updated.AUS_Status__c);
    }

    // ─── getAUSResults ──────────────────────────────────────────────────

    @isTest
    static void testGetAUSResults_Success() {
        Opportunity opp = getOpp();
        AUS_Result__c aus = new AUS_Result__c(Opportunity__c = opp.Id, AUS_Type__c = 'DU', AUS_Status__c = 'Completed', Request_Id__c = 'REQ-003', UWM_Loan_Id__c = '1234567890');
        insert aus;

        // Simplified version of the massive UWM response
        String resultPayload = '{"RequestId":123456,"Output":[{"AusType":"DESKTOP UNDERWRITER","Response":{"Id":"3","DisplayValue":"ApproveEligible"},"LoanComRequestId":"123456789012345"}],"BorrowersNames":"John Doe"}';
        String mockBody = '{"result":' + JSON.serialize(resultPayload) + ',"success":true,"errorMessage":null,"errorMessages":[]}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', mockBody));

        Test.startTest();
        AUSController.AUSResultsResponse resp = AUSController.getAUSResults(aus.Id);
        Test.stopTest();

        System.assertEquals(true, resp.ok);
        System.assertEquals('John Doe', resp.borrowersNames);
    }

    // ─── selectUnderwritingMethod ───────────────────────────────────────

    @isTest
    static void testSelectUnderwritingMethod_DU() {
        String mockBody = '{"saved":true,"message":"DU Selection has been saved.","success":true,"errorMessage":null,"errorMessages":[]}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', mockBody));

        Test.startTest();
        AUSController.AUSResponse resp = AUSController.selectUnderwritingMethod('1234567890', 'DU');
        Test.stopTest();

        System.assertEquals(true, resp.ok);
        System.assert(resp.message.contains('DU'));
    }

    // ─── getAUSFindings ─────────────────────────────────────────────────

    @isTest
    static void testGetAUSFindings_DU() {
        Opportunity opp = getOpp();
        AUS_Result__c aus = new AUS_Result__c(Opportunity__c = opp.Id, AUS_Type__c = 'DU', AUS_Status__c = 'Completed', Request_Id__c = 'REQ-004', UWM_Loan_Id__c = '1234567890');
        insert aus;

        String mockBody = '{"findingsUrl":"https://ease.uwm.com/Lending/Origination/Loan/1234567890/AUS/DUFindings?tasklistRequestId=1","success":true,"errorMessage":null,"errorMessages":[]}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', mockBody));

        Test.startTest();
        AUSController.FindingsResponse resp = AUSController.getAUSFindings(aus.Id);
        Test.stopTest();

        System.assertEquals(true, resp.ok);
        System.assert(resp.findingsUrl.contains('DUFindings'));
    }

    // ─── getEZFindings ──────────────────────────────────────────────────

    @isTest
    static void testGetEZFindings_WithPdf() {
        Opportunity opp = getOpp();
        AUS_Result__c aus = new AUS_Result__c(Opportunity__c = opp.Id, AUS_Type__c = 'DU', AUS_Status__c = 'Completed', Request_Id__c = 'REQ-005', UWM_Loan_Id__c = '1234567890');
        insert aus;

        String mockBody = '{"findingsDetailedPdfUrl":"https://ease.uwm.com/Lending/AUS/RenderEZFindingsRequirementsToPdf","success":true,"errorMessage":null,"errorMessages":[]}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', mockBody));

        Test.startTest();
        AUSController.EZFindingsResponse resp = AUSController.getEZFindings(aus.Id);
        Test.stopTest();

        System.assertEquals(true, resp.ok);
        System.assert(resp.findingsDetailedPdfUrl.contains('RenderEZFindings'));

        AUS_Result__c updated = [SELECT EZ_Findings_URL__c FROM AUS_Result__c WHERE Id = :aus.Id];
        System.assertNotEquals(null, updated.EZ_Findings_URL__c);
    }

    @isTest
    static void testGetEZFindings_Unavailable() {
        Opportunity opp = getOpp();
        AUS_Result__c aus = new AUS_Result__c(Opportunity__c = opp.Id, AUS_Type__c = 'DU', AUS_Status__c = 'Completed', Request_Id__c = 'REQ-006', UWM_Loan_Id__c = '1234567890');
        insert aus;

        String mockBody = '{"findingsDetailedPdfUrl":null,"success":true,"errorMessage":"DU EzFindings are unavailable for loan number: 1234567890","errorMessages":[]}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', mockBody));

        Test.startTest();
        AUSController.EZFindingsResponse resp = AUSController.getEZFindings(aus.Id);
        Test.stopTest();

        System.assertEquals(true, resp.ok);
        System.assert(resp.message.contains('not yet available'));
    }

    // ─── getCreditReport ────────────────────────────────────────────────

    @isTest
    static void testGetCreditReport_WithLinks() {
        Opportunity opp = getOpp();
        AUS_Result__c aus = new AUS_Result__c(Opportunity__c = opp.Id, AUS_Type__c = 'DU', AUS_Status__c = 'Completed', Request_Id__c = 'REQ-007', UWM_Loan_Id__c = '1234567890');
        insert aus;

        String mockBody = '{"creditReportLinks":["https://ease.uwm.com/AUS/IndividualCreditReport?id=1","https://ease.uwm.com/AUS/IndividualCreditReport?id=2"],"success":true,"errorMessage":null,"errorMessages":[]}';
        Test.setMock(HttpCalloutMock.class, new HttpMockFactory(200, 'OK', mockBody));

        Test.startTest();
        AUSController.CreditReportResponse resp = AUSController.getCreditReport(aus.Id);
        Test.stopTest();

        System.assertEquals(true, resp.ok);
        System.assertEquals(2, resp.creditReportLinks.size());
    }

    // ─── getAUSHistory ──────────────────────────────────────────────────

    @isTest
    static void testGetAUSHistory() {
        Opportunity opp = getOpp();
        insert new AUS_Result__c(Opportunity__c = opp.Id, AUS_Type__c = 'DU', AUS_Status__c = 'Completed', Decision__c = 'ApproveEligible');

        List<AUS_Result__c> history = AUSController.getAUSHistory(opp.Id);
        System.assertEquals(1, history.size());
    }
}