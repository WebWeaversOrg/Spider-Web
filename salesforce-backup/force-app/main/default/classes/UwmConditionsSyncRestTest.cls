@IsTest
private class UwmConditionsSyncRestTest {

    private static Opportunity createOpp(String loanNumber) {
        Account acct = new Account(Name = 'Test Account');
        insert acct;
        Opportunity opp = new Opportunity(
            Name               = 'Test Conditions Opp',
            AccountId          = acct.Id,
            StageName          = 'Prospecting',
            CloseDate          = Date.today().addDays(30),
            UWM_Loan_Number__c = loanNumber
        );
        insert opp;
        return opp;
    }

    @IsTest
    static void testSyncCondition_NewOpen() {
        Opportunity opp = createOpp('1234567890');

        RestRequest req = new RestRequest();
        req.httpMethod = 'POST';
        req.requestUri = '/services/apexrest/uwm/conditions-sync';
        req.requestBody = Blob.valueOf(JSON.serialize(new Map<String, Object>{
            'id' => '1234567890_29_44',
            'category' => 'Invoice',
            'bucketKey' => 'Non-Bucketed',
            'conditionDescription' => 'Provide copy of invoice for credit report.',
            'conditionSatisfactionDate' => null,
            'loanNumber' => '1234567890',
            'loanStatus' => 'Approved With Conditions'
        }));

        RestContext.request = req;
        RestContext.response = new RestResponse();

        Test.startTest();
        UwmConditionsSyncRest.syncCondition();
        Test.stopTest();

        System.assertEquals(200, RestContext.response.statusCode);

        UWM_Condition__c cond = [
            SELECT UWM_Condition_Id__c, Category__c, Description__c, Satisfaction_Date__c, Opportunity__c
            FROM UWM_Condition__c
            WHERE UWM_Condition_Id__c = '1234567890_29_44'
            LIMIT 1
        ];
        System.assertEquals('Invoice', cond.Category__c);
        System.assertEquals(null, cond.Satisfaction_Date__c);
        System.assertEquals(opp.Id, cond.Opportunity__c);
    }

    @IsTest
    static void testSyncCondition_Cleared() {
        Opportunity opp = createOpp('1234567890');

        RestRequest req = new RestRequest();
        req.httpMethod = 'POST';
        req.requestUri = '/services/apexrest/uwm/conditions-sync';
        req.requestBody = Blob.valueOf(JSON.serialize(new Map<String, Object>{
            'id' => '1234567890_29_44',
            'category' => 'Invoice',
            'bucketKey' => 'Non-Bucketed',
            'conditionDescription' => 'Provide copy of invoice.',
            'conditionSatisfactionDate' => '2026-04-05',
            'loanNumber' => '1234567890',
            'loanStatus' => 'Approved'
        }));

        RestContext.request = req;
        RestContext.response = new RestResponse();

        Test.startTest();
        UwmConditionsSyncRest.syncCondition();
        Test.stopTest();

        System.assertEquals(200, RestContext.response.statusCode);

        UWM_Condition__c cond = [
            SELECT Satisfaction_Date__c FROM UWM_Condition__c
            WHERE UWM_Condition_Id__c = '1234567890_29_44' LIMIT 1
        ];
        System.assertEquals(Date.valueOf('2026-04-05'), cond.Satisfaction_Date__c);
    }

    @IsTest
    static void testSyncCondition_UpsertExisting() {
        Opportunity opp = createOpp('1234567890');

        // Insert initial condition
        UWM_Condition__c existing = new UWM_Condition__c(
            UWM_Condition_Id__c = '1234567890_29_44',
            Category__c = 'Invoice',
            Loan_Number__c = '1234567890',
            Opportunity__c = opp.Id,
            Received_At__c = Datetime.now().addDays(-1)
        );
        insert existing;

        // Upsert with updated data
        RestRequest req = new RestRequest();
        req.httpMethod = 'POST';
        req.requestUri = '/services/apexrest/uwm/conditions-sync';
        req.requestBody = Blob.valueOf(JSON.serialize(new Map<String, Object>{
            'id' => '1234567890_29_44',
            'category' => 'Invoice',
            'bucketKey' => 'Updated-Bucket',
            'conditionDescription' => 'Updated description.',
            'conditionSatisfactionDate' => '2026-04-06',
            'loanNumber' => '1234567890',
            'loanStatus' => 'Clear To Close'
        }));

        RestContext.request = req;
        RestContext.response = new RestResponse();

        Test.startTest();
        UwmConditionsSyncRest.syncCondition();
        Test.stopTest();

        System.assertEquals(200, RestContext.response.statusCode);

        List<UWM_Condition__c> conditions = [
            SELECT Id, Bucket_Key__c FROM UWM_Condition__c
            WHERE UWM_Condition_Id__c = '1234567890_29_44'
        ];
        System.assertEquals(1, conditions.size(), 'Should upsert, not duplicate');
        System.assertEquals('Updated-Bucket', conditions[0].Bucket_Key__c);
    }

    @IsTest
    static void testSyncCondition_NoOppFound() {
        // No opportunity with this loan number
        RestRequest req = new RestRequest();
        req.httpMethod = 'POST';
        req.requestUri = '/services/apexrest/uwm/conditions-sync';
        req.requestBody = Blob.valueOf(JSON.serialize(new Map<String, Object>{
            'id' => '9999999999_1_1',
            'category' => 'Master',
            'loanNumber' => '9999999999',
            'loanStatus' => 'Processing'
        }));

        RestContext.request = req;
        RestContext.response = new RestResponse();

        Test.startTest();
        UwmConditionsSyncRest.syncCondition();
        Test.stopTest();

        // Should still create the condition record (without Opp link)
        System.assertEquals(200, RestContext.response.statusCode);
        UWM_Condition__c cond = [
            SELECT Opportunity__c FROM UWM_Condition__c
            WHERE UWM_Condition_Id__c = '9999999999_1_1' LIMIT 1
        ];
        System.assertEquals(null, cond.Opportunity__c);
    }

    @IsTest
    static void testSyncCondition_MissingId() {
        RestRequest req = new RestRequest();
        req.httpMethod = 'POST';
        req.requestUri = '/services/apexrest/uwm/conditions-sync';
        req.requestBody = Blob.valueOf('{"loanNumber":"1234567890"}');

        RestContext.request = req;
        RestContext.response = new RestResponse();

        Test.startTest();
        UwmConditionsSyncRest.syncCondition();
        Test.stopTest();

        System.assertEquals(400, RestContext.response.statusCode);
    }

    @IsTest
    static void testSyncCondition_EmptyBody() {
        RestRequest req = new RestRequest();
        req.httpMethod = 'POST';
        req.requestUri = '/services/apexrest/uwm/conditions-sync';
        req.requestBody = Blob.valueOf('');

        RestContext.request = req;
        RestContext.response = new RestResponse();

        Test.startTest();
        UwmConditionsSyncRest.syncCondition();
        Test.stopTest();

        System.assertEquals(400, RestContext.response.statusCode);
    }
}