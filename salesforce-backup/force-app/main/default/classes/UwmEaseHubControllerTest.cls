@IsTest
private class UwmEaseHubControllerTest {

    private static Opportunity makeOpp() {
        Account acct = new Account(Name = 'EASE Test Account');
        insert acct;

        Opportunity opp = new Opportunity(
        Name = 'EASE Test Opp',
        AccountId = acct.Id,
        StageName = 'Prospecting',
        CloseDate = Date.today().addDays(30)
        );
        insert opp;
        return opp;
    }

    @IsTest
    static void testGetEaseLinks_MissingOpportunityId() {
        Test.startTest();
        UwmEaseHubController.EaseHubResult result =
        UwmEaseHubController.getEaseLinks(null);
        Test.stopTest();

        System.assertEquals(false, result.success);
        System.assertEquals('Missing opportunityId.', result.errorMessage);
        System.assertEquals(null, result.loanNumber);
        System.assertEquals(0, result.links.size());
    }

    @IsTest
    static void testGetEaseLinks_NoUwmLoanYet() {
        Opportunity opp = makeOpp();

        Test.startTest();
        UwmEaseHubController.EaseHubResult result =
        UwmEaseHubController.getEaseLinks(opp.Id);
        Test.stopTest();

        System.assertEquals(true, result.success);
        System.assertEquals(false, result.ready);
        System.assertEquals('No UWM loan yet — click Create in UWM first.', result.errorMessage);
        System.assertEquals(null, result.loanNumber);
        System.assertEquals(0, result.links.size());
    }

    @IsTest
    static void testGetEaseLinks_FallbackToLandingPageWhenObfuscatedIdsMissing() {
        Opportunity opp = makeOpp();
        opp.UWM_Loan_Id__c = '1234567890';
        update opp;

        Test.startTest();
        UwmEaseHubController.EaseHubResult result =
        UwmEaseHubController.getEaseLinks(opp.Id);
        Test.stopTest();

        System.assertEquals(true, result.success);
        System.assertEquals(true, result.ready);
        System.assertEquals('1234567890', result.loanNumber);
        System.assert(result.errorMessage.contains('Open EASE and search for loan #1234567890'));
        System.assertEquals(1, result.links.size());

        UwmEaseHubController.EaseLink link = result.links[0];
        System.assertEquals('Open EASE Portal', link.label);
        System.assertEquals('easeLanding', link.key);
        System.assertEquals('https://ease.uwm.com/', link.url);
    }

    @IsTest
    static void testGetEaseLinks_PrefersLoanNumberOverLoanId() {
        Opportunity opp = makeOpp();
        opp.UWM_Loan_Id__c = 'ID-ONLY-123';
        opp.UWM_Loan_Number__c = 'LN-55555';
        update opp;

        Test.startTest();
        UwmEaseHubController.EaseHubResult result =
        UwmEaseHubController.getEaseLinks(opp.Id);
        Test.stopTest();

        System.assertEquals(true, result.success);
        System.assertEquals(true, result.ready);
        System.assertEquals('LN-55555', result.loanNumber);
        System.assert(result.errorMessage.contains('loan #LN-55555'));
        System.assertEquals(1, result.links.size());
        System.assertEquals('https://ease.uwm.com/', result.links[0].url);
    }

    @IsTest
    static void testGetEaseLinks_FullDeepLinks() {
        Opportunity opp = makeOpp();
        opp.UWM_Loan_Id__c = 'ID-ONLY-123';
        opp.UWM_Loan_Number__c = 'LN-77777';
        opp.Latest_UWM_Lender_Database_Id__c = 'LENDER DB 1';
        opp.Latest_UWM_Loan_Id__c = 'LOAN REC/2';
        update opp;

        Test.startTest();
        UwmEaseHubController.EaseHubResult result =
        UwmEaseHubController.getEaseLinks(opp.Id);
        Test.stopTest();

        System.assertEquals(true, result.success);
        System.assertEquals(true, result.ready);
        System.assertEquals(null, result.errorMessage);
        System.assertEquals('LN-77777', result.loanNumber);
        System.assertEquals(5, result.links.size());

        String expectedBase =
        'https://ease.uwm.com/Lending/Origination/Loan/' +
        EncodingUtil.urlEncode('LENDER DB 1', 'UTF-8') + '/' +
        EncodingUtil.urlEncode('LOAN REC/2', 'UTF-8') +
        '/LoanApplication';

        System.assertEquals('Open Loan in EASE', result.links[0].label);
        System.assertEquals('loanApplication', result.links[0].key);
        System.assertEquals(expectedBase, result.links[0].url);

        System.assertEquals('Loan Information', result.links[1].label);
        System.assertEquals('loanInfo', result.links[1].key);
        System.assertEquals(expectedBase + '#url=LoanInformation', result.links[1].url);

        System.assertEquals('Run AUS in EASE', result.links[2].label);
        System.assertEquals('aus', result.links[2].key);
        System.assertEquals(expectedBase + '#url=AUS', result.links[2].url);

        System.assertEquals('Product Pricing', result.links[3].label);
        System.assertEquals('pricing', result.links[3].key);
        System.assertEquals(expectedBase + '#url=ProductPricing', result.links[3].url);

        System.assertEquals('Conditions', result.links[4].label);
        System.assertEquals('conditions', result.links[4].key);
        System.assertEquals(expectedBase + '#url=Conditions', result.links[4].url);
    }
}
