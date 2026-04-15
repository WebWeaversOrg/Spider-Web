public with sharing class PricingController {

    @AuraEnabled
    public static Id createTestQuote(Id opportunityId) {

        Pricing_Snapshot__c snap = new Pricing_Snapshot__c();
        snap.Opportunity__c = opportunityId;
        snap.Loan_Program__c = '30 Year Fixed';
        snap.Interest_Rate__c = 6.625;
        snap.Points__c = 0.250;
        snap.Monthly_Payment__c = 2878;
        snap.Quote_Timestamp__c = System.now();
        snap.Quote_Status__c = 'Saved';

        insert snap;

        return snap.Id;
    }
}