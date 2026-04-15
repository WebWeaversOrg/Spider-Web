@IsTest
private class PricingControllerTest {

    private static Opportunity makeOpp() {
        Account acct = new Account(Name = 'Pricing Test Account');
        insert acct;

        Opportunity opp = new Opportunity(
        Name = 'Pricing Test Opp',
        AccountId = acct.Id,
        StageName = 'Prospecting',
        CloseDate = Date.today().addDays(30)
        );
        insert opp;
        return opp;
    }

    @IsTest
    static void testCreateTestQuote() {
        Opportunity opp = makeOpp();

        Test.startTest();
        Id snapId = PricingController.createTestQuote(opp.Id);
        Test.stopTest();

        System.assertNotEquals(null, snapId);

        Pricing_Snapshot__c snap = [
        SELECT Id,
        Opportunity__c,
        Loan_Program__c,
        Interest_Rate__c,
        Points__c,
        Monthly_Payment__c,
        Quote_Status__c
        FROM Pricing_Snapshot__c
        WHERE Id = :snapId
        LIMIT 1
        ];

        System.assertEquals(opp.Id, snap.Opportunity__c);
        System.assertEquals('30 Year Fixed', snap.Loan_Program__c);
        System.assertEquals(6.625, snap.Interest_Rate__c);
        System.assertEquals(0.250, snap.Points__c);
        System.assertEquals(2878, snap.Monthly_Payment__c);
        System.assertEquals('Saved', snap.Quote_Status__c);
    }
}
