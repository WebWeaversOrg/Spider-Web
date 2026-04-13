@IsTest
private class UwmDateTrackingSyncRestTest {

    private static Opportunity createOpp(String loanNumber) {
        Account acct = new Account(Name = 'Test Account');
        insert acct;
        Opportunity opp = new Opportunity(
            Name               = 'Test Date Tracking',
            AccountId          = acct.Id,
            StageName          = 'Prospecting',
            CloseDate          = Date.today().addDays(30),
            UWM_Loan_Number__c = loanNumber
        );
        insert opp;
        return opp;
    }

    private static void callEndpoint(String body) {
        RestRequest req = new RestRequest();
        req.httpMethod = 'POST';
        req.requestUri = '/services/apexrest/uwm/date-tracking-sync';
        req.requestBody = Blob.valueOf(body);
        RestContext.request = req;
        RestContext.response = new RestResponse();
        UwmDateTrackingSyncRest.syncDate();
    }

    @IsTest
    static void testSyncDate_ClearToClose() {
        Opportunity opp = createOpp('1234567890');

        Test.startTest();
        callEndpoint(JSON.serialize(new Map<String, Object>{
            'loanNumber' => '1234567890',
            'key' => 'ClearToCloseDateTime',
            'value' => '2026-04-10T14:30:00.000-04:00'
        }));
        Test.stopTest();

        System.assertEquals(200, RestContext.response.statusCode);

        Opportunity updated = [
            SELECT UWM_Clear_To_Close_Date__c, UWM_Date_Tracking_Last_Updated__c
            FROM Opportunity WHERE Id = :opp.Id
        ];
        System.assertNotEquals(null, updated.UWM_Clear_To_Close_Date__c);
        System.assertNotEquals(null, updated.UWM_Date_Tracking_Last_Updated__c);
    }

    @IsTest
    static void testSyncDate_DateOnly() {
        Opportunity opp = createOpp('1234567890');

        Test.startTest();
        callEndpoint(JSON.serialize(new Map<String, Object>{
            'loanNumber' => '1234567890',
            'key' => 'InitialLoanEstimateDate',
            'value' => '2026-04-01'
        }));
        Test.stopTest();

        System.assertEquals(200, RestContext.response.statusCode);

        Opportunity updated = [
            SELECT UWM_Initial_LE_Date__c FROM Opportunity WHERE Id = :opp.Id
        ];
        System.assertNotEquals(null, updated.UWM_Initial_LE_Date__c);
    }

    @IsTest
    static void testSyncDate_UnmappedKey() {
        Opportunity opp = createOpp('1234567890');

        Test.startTest();
        callEndpoint(JSON.serialize(new Map<String, Object>{
            'loanNumber' => '1234567890',
            'key' => 'AppraisalDeliveryDate',
            'value' => '2026-04-05'
        }));
        Test.stopTest();

        System.assertEquals(200, RestContext.response.statusCode);

        // Should still update last-updated timestamp
        Opportunity updated = [
            SELECT UWM_Date_Tracking_Last_Updated__c FROM Opportunity WHERE Id = :opp.Id
        ];
        System.assertNotEquals(null, updated.UWM_Date_Tracking_Last_Updated__c);

        // Response should say mapped=false
        String responseBody = RestContext.response.responseBody.toString();
        System.assert(responseBody.contains('"mapped":false') || responseBody.contains('"mapped" : false'));
    }

    @IsTest
    static void testSyncDate_NoOpp() {
        Test.startTest();
        callEndpoint(JSON.serialize(new Map<String, Object>{
            'loanNumber' => '9999999999',
            'key' => 'ClosingDateTime',
            'value' => '2026-05-01T10:00:00.000Z'
        }));
        Test.stopTest();

        System.assertEquals(200, RestContext.response.statusCode);
        String responseBody = RestContext.response.responseBody.toString();
        System.assert(responseBody.contains('No Opportunity'));
    }

    @IsTest
    static void testSyncDate_MissingLoanNumber() {
        Test.startTest();
        callEndpoint('{"key":"ClosingDateTime","value":"2026-05-01"}');
        Test.stopTest();

        System.assertEquals(400, RestContext.response.statusCode);
    }

    @IsTest
    static void testSyncDate_MissingKey() {
        Test.startTest();
        callEndpoint('{"loanNumber":"1234567890","value":"2026-05-01"}');
        Test.stopTest();

        System.assertEquals(400, RestContext.response.statusCode);
    }

    @IsTest
    static void testSyncDate_EmptyBody() {
        Test.startTest();
        callEndpoint('');
        Test.stopTest();

        System.assertEquals(400, RestContext.response.statusCode);
    }
}