public with sharing class LoanHighlightsController {

    public class HighlightsDTO {
        // Loan / UWM fields
        @AuraEnabled public String  loanNumber;
        @AuraEnabled public String  easeHubUrl;
        @AuraEnabled public Decimal loanAmount;
        @AuraEnabled public Decimal appraisedValue;
        @AuraEnabled public Decimal ltv;
        @AuraEnabled public Integer fico;
        @AuraEnabled public Decimal interestRate;
        // DTI comes from AUS (blocked) — always null until AUS is live
        @AuraEnabled public String  address;
        @AuraEnabled public String  frontendDti;
        @AuraEnabled public String  backendDti;
    }

    @AuraEnabled(cacheable=true)
    public static HighlightsDTO getHighlights(Id opportunityId) {
        HighlightsDTO dto = new HighlightsDTO();

        // ── Opportunity ───────────────────────────────────────────────────
        Opportunity opp = [
            SELECT Loan_Amount__c, LTV__c, FICO_Score__c,
                   UWM_Loan_Number__c, UWM_Loan_ID__c,
                   Latest_UWM_Loan_Id__c, Latest_UWM_Lender_Database_Id__c
            FROM Opportunity
            WHERE Id = :opportunityId
            LIMIT 1
        ];

        dto.loanAmount  = opp.Loan_Amount__c;
        dto.ltv         = opp.LTV__c;
        dto.fico        = opp.FICO_Score__c != null ? opp.FICO_Score__c.intValue() : null;

        // Display the human-readable loan number; fall back to the ID field.
        dto.loanNumber = String.isNotBlank(opp.UWM_Loan_Number__c)
            ? opp.UWM_Loan_Number__c
            : opp.UWM_Loan_ID__c;

        // EASE Hub deep link — only constructable when both obfuscated IDs are present.
        if (String.isNotBlank(opp.Latest_UWM_Lender_Database_Id__c)
                && String.isNotBlank(opp.Latest_UWM_Loan_Id__c)) {
            dto.easeHubUrl = 'https://ease.uwm.com/Lending/Origination/Loan/'
                + opp.Latest_UWM_Lender_Database_Id__c + '/'
                + opp.Latest_UWM_Loan_Id__c + '/LoanApplication';
        }

        // ── Converted Lead (Borrower Info fallbacks) ──────────────────────
        List<Lead> leads = [
            SELECT App_Credit_Score__c, Appraised_Value__c, Property_Value__c,
                   Primary_Address__Street__s, Primary_Address__City__s,
                   Primary_Address__StateCode__s, Primary_Address__PostalCode__s
            FROM Lead
            WHERE ConvertedOpportunityId = :opportunityId
              AND IsConverted = true
            LIMIT 1
        ];
        if (!leads.isEmpty()) {
            Lead l = leads[0];
            // FICO fallback: App_Credit_Score__c from Borrower Info section
            if (dto.fico == null && l.App_Credit_Score__c != null) {
                dto.fico = l.App_Credit_Score__c.intValue();
            }
            // Primary address from Borrower Info
            List<String> addrParts = new List<String>();
            if (String.isNotBlank(l.Primary_Address__Street__s))   addrParts.add(l.Primary_Address__Street__s);
            if (String.isNotBlank(l.Primary_Address__City__s))     addrParts.add(l.Primary_Address__City__s);
            if (String.isNotBlank(l.Primary_Address__StateCode__s)) addrParts.add(l.Primary_Address__StateCode__s);
            if (String.isNotBlank(l.Primary_Address__PostalCode__s)) addrParts.add(l.Primary_Address__PostalCode__s);
            if (!addrParts.isEmpty()) dto.address = String.join(addrParts, ', ');

            // Appraised value from Lead
            Decimal av = l.Appraised_Value__c != null
                ? l.Appraised_Value__c
                : l.Property_Value__c;
            if (av != null && av > 0) dto.appraisedValue = av;
        }

        // ── Interest Rate from most recent selected Pricing Option ─────────
        List<Pricing_Run__c> runs = [
            SELECT Id, Selected_Option__r.Interest_Rate__c
            FROM Pricing_Run__c
            WHERE Opportunity__c = :opportunityId
              AND Selected_Option__c != null
            ORDER BY Quote_Timestamp__c DESC NULLS LAST
            LIMIT 1
        ];
        if (!runs.isEmpty() && runs[0].Selected_Option__r != null) {
            dto.interestRate = runs[0].Selected_Option__r.Interest_Rate__c;
        }

        // DTI: AUS pending — null until AUS integration is live
        dto.frontendDti = null;
        dto.backendDti  = null;

        return dto;
    }
}
