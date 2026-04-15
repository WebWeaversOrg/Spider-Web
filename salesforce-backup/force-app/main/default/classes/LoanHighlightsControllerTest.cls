@isTest
private class LoanHighlightsControllerTest {

    /**
    * Cache the first Loan_Program__c value that can actually be inserted
    * in this org. This avoids brittle test failures caused by restricted
    * picklists or record-type-specific value restrictions.
    */
    private static String cachedInsertableLoanProgram;

    /**
    * Returns a preferred list of candidate loan-program values, followed by
    * any additional active picklist values exposed by describe metadata.
    */
    private static List<String> getLoanProgramCandidates() {
        List<String> candidates = new List<String>{
            'Conventional',
            'ConvARM',
            'FHA',
            'FHA_ARM',
            'VA',
            'VA_ARM',
            'USDA',
            'HELOC'
        };

        Set<String> seen = new Set<String>(candidates);

        for (Schema.PicklistEntry pe : Opportunity.Loan_Program__c.getDescribe().getPicklistValues()) {
            if (pe.isActive() && !seen.contains(pe.getValue())) {
                candidates.add(pe.getValue());
                seen.add(pe.getValue());
            }
        }

        return candidates;
    }

    /**
    * Builds the common baseline Opportunity payload used for probe inserts
    * and normal test data creation. Loan_Program__c is intentionally omitted
    * here so we can test candidate values safely.
    */
    private static Opportunity newBaseOpp() {
        return new Opportunity(
        Name = 'Loan Highlights Test Opp',
        CloseDate = Date.today().addDays(30),
        StageName = 'Prospecting',
        Loan_Amount__c = 250000,
        Property_Type__c = 'Single Family',
        FICO_Score__c = 720,
        LTV__c = 80,
        Occupancy__c = 'Primary'
        );
    }

    /**
    * Finds a Loan_Program__c value that actually INSERTS in the target org.
    * Describe metadata alone is not always sufficient when restricted
    * picklists and record-type restrictions are involved, so this method
    * probes with a savepoint-backed insert and rolls it back.
    */
    private static String getInsertableLoanProgramValue() {
        if (cachedInsertableLoanProgram != null) {
            return cachedInsertableLoanProgram;
        }

        for (String candidate : getLoanProgramCandidates()) {
            Savepoint sp = Database.setSavepoint();

            try {
                Opportunity probe = newBaseOpp();
                probe.Loan_Program__c = candidate;
                insert probe;

                // Candidate works in this org.
                Database.rollback(sp);
                cachedInsertableLoanProgram = candidate;
                return cachedInsertableLoanProgram;
            } catch (DmlException e) {
                Database.rollback(sp);
            }
        }

        System.assert(false,
        'No insertable Loan_Program__c value was found in the target org.');
        return null;
    }

    /**
    * Creates and inserts a baseline Opportunity that is valid in the current org.
    */
    private static Opportunity makeOpp() {
        Opportunity o = newBaseOpp();
        o.Loan_Program__c = getInsertableLoanProgramValue();
        insert o;
        return o;
    }

    /**
    * Returns a converted Lead status value required by Database.convertLead.
    */
    private static String getConvertedLeadStatus() {
        return [
        SELECT MasterLabel
        FROM LeadStatus
        WHERE IsConverted = true
        LIMIT 1
        ].MasterLabel;
    }

    /**
    * Creates a Lead with the supplied borrower/address values, converts it,
    * and returns the newly created Opportunity Id.
    */
    private static Id createConvertedLeadAndGetOpportunityId(
    Decimal appCreditScore,
    Decimal appraisedValue,
    Decimal propertyValue,
    String street,
    String city,
    String stateCode,
    String postalCode
    ) {
        Lead l = new Lead(
        LastName = 'Borrower',
        Company = 'Test Company',
        App_Credit_Score__c = appCreditScore,
        Appraised_Value__c = appraisedValue,
        Property_Value__c = propertyValue,
        Primary_Address__Street__s = street,
        Primary_Address__City__s = city,
        Primary_Address__StateCode__s = stateCode,
        Primary_Address__PostalCode__s = postalCode
        );
        insert l;

        Database.LeadConvert lc = new Database.LeadConvert();
        lc.setLeadId(l.Id);
        lc.setConvertedStatus(getConvertedLeadStatus());
        lc.setDoNotCreateOpportunity(false);
        lc.setOpportunityName('Converted Opportunity For Highlights');

        Database.LeadConvertResult lcr = Database.convertLead(lc);
        System.assertEquals(true, lcr.isSuccess(), 'Lead conversion should succeed.');

        return lcr.getOpportunityId();
    }

    /**
    * Inserts a Pricing_Run__c with a selected Pricing_Option__c so the
    * controller can pull the most recent selected interest rate.
    */
    private static void createSelectedPricingRun(Id opportunityId, Decimal interestRate) {
        Pricing_Run__c run = new Pricing_Run__c(
        Opportunity__c = opportunityId,
        Status__c = 'Received',
        Quote_Timestamp__c = System.now()
        );
        insert run;

        Pricing_Option__c opt = new Pricing_Option__c(
        Pricing_Run__c = run.Id,
        Program_Name__c = 'Test Program',
        Interest_Rate__c = interestRate,
        Is_Best__c = true
        );
        insert opt;

        run.Selected_Option__c = opt.Id;
        update run;
    }

    @isTest
    static void testGetHighlights_OpportunityOnly_UsesOpportunityValuesAndBuildsEaseUrl() {
        Opportunity o = makeOpp();

        // Update the fields specifically used by LoanHighlightsController.
        o.Loan_Amount__c = 325000;
        o.LTV__c = 79.5;
        o.FICO_Score__c = 742;
        o.UWM_Loan_Number__c = 'UWMLN-12345';
        o.UWM_Loan_ID__c = 'UWMID-FALLBACK';
        o.Latest_UWM_Lender_Database_Id__c = 'LDB123';
        o.Latest_UWM_Loan_Id__c = 'LOAN456';
        update o;

        Test.startTest();
        LoanHighlightsController.HighlightsDTO dto =
        LoanHighlightsController.getHighlights(o.Id);
        Test.stopTest();

        System.assertNotEquals(null, dto, 'DTO should be returned.');
        System.assertEquals(325000, dto.loanAmount, 'Loan amount should come from Opportunity.');
        System.assertEquals(79.5, dto.ltv, 'LTV should come from Opportunity.');
        System.assertEquals(742, dto.fico, 'FICO should come from Opportunity when present.');
        System.assertEquals('UWMLN-12345', dto.loanNumber,
        'Human-readable UWM loan number should be preferred over fallback ID.');
        System.assertEquals(
        'https://ease.uwm.com/Lending/Origination/Loan/LDB123/LOAN456/LoanApplication',
        dto.easeHubUrl,
        'EASE Hub URL should be constructed when both obfuscated IDs are present.'
        );

        // No converted lead and no pricing run in this scenario.
        System.assertEquals(null, dto.appraisedValue, 'Appraised value should be null without a converted Lead.');
        System.assertEquals(null, dto.address, 'Address should be null without a converted Lead.');
        System.assertEquals(null, dto.interestRate, 'Interest rate should be null without a selected pricing option.');
        System.assertEquals(null, dto.frontendDti, 'Frontend DTI should remain null until AUS is live.');
        System.assertEquals(null, dto.backendDti, 'Backend DTI should remain null until AUS is live.');
    }

    @isTest
    static void testGetHighlights_LeadFallbacksAndPricingSelectedOption() {
        // Create a converted Lead first so the controller can find it by ConvertedOpportunityId.
        Id oppId = createConvertedLeadAndGetOpportunityId(
        685,              // App_Credit_Score__c
        null,             // Appraised_Value__c
        375000,           // Property_Value__c fallback
        '123 Main St',    // Street
        'Detroit',        // City
        'MI',             // State
        '48201' // Postal
        );

        Opportunity o = [
        SELECT Id, Name
        FROM Opportunity
        WHERE Id = :oppId
        LIMIT 1
        ];

        // Make the converted Opportunity valid for this org and populate the fields
        // the controller reads from Opportunity.
        o.Loan_Program__c = getInsertableLoanProgramValue();
        o.Property_Type__c = 'Single Family';
        o.Occupancy__c = 'Primary';
        o.Loan_Amount__c = 250000;
        o.LTV__c = 80;
        o.FICO_Score__c = null; // Force fallback to Lead.App_Credit_Score__c
        o.UWM_Loan_Number__c = null;
        o.UWM_Loan_ID__c = 'UWM-ID-ONLY';
        o.Latest_UWM_Loan_Id__c = null;
        o.Latest_UWM_Lender_Database_Id__c = null;
        update o;

        // Add the most recent selected pricing option so interestRate is populated.
        createSelectedPricingRun(o.Id, 6.125);

        Test.startTest();
        LoanHighlightsController.HighlightsDTO dto =
        LoanHighlightsController.getHighlights(o.Id);
        Test.stopTest();

        System.assertNotEquals(null, dto, 'DTO should be returned.');
        System.assertEquals(250000, dto.loanAmount, 'Loan amount should come from Opportunity.');
        System.assertEquals(80, dto.ltv, 'LTV should come from Opportunity.');
        System.assertEquals(685, dto.fico,
        'When Opportunity FICO is null, FICO should fall back to Lead.App_Credit_Score__c.');
        System.assertEquals('UWM-ID-ONLY', dto.loanNumber,
        'Loan number should fall back to UWM_Loan_ID__c when UWM_Loan_Number__c is blank.');
        System.assertEquals(null, dto.easeHubUrl,
        'EASE Hub URL should remain null when the obfuscated IDs are not both present.');
        System.assertEquals(
        '123 Main St, Detroit, MI, 48201',
        dto.address,
        'Address should be assembled from converted Lead address components.'
        );
        System.assertEquals(375000, dto.appraisedValue,
        'Appraised value should fall back to Lead.Property_Value__c when Lead.Appraised_Value__c is null.');
        System.assertEquals(6.125, dto.interestRate,
        'Interest rate should come from the most recent selected pricing option.');
        System.assertEquals(null, dto.frontendDti, 'Frontend DTI should remain null.');
        System.assertEquals(null, dto.backendDti, 'Backend DTI should remain null.');
    }

    @isTest
    static void testGetHighlights_OpportunityFicoWins_LeadAppraisedValuePreferred() {
        // This test covers the opposite branch from the prior fallback test:
        // - Opportunity FICO is present, so Lead App_Credit_Score__c must NOT overwrite it.
        // - Lead Appraised_Value__c is present, so it must be preferred over Property_Value__c.
        Id oppId = createConvertedLeadAndGetOpportunityId(
        680,               // Lead App_Credit_Score__c
        410000,            // Lead Appraised_Value__c (preferred)
        390000,            // Lead Property_Value__c (fallback only)
        '500 Elm St',
        'Lansing',
        'MI',
        '48933'
        );

        Opportunity o = [
        SELECT Id, Name
        FROM Opportunity
        WHERE Id = :oppId
        LIMIT 1
        ];

        o.Loan_Program__c = getInsertableLoanProgramValue();
        o.Property_Type__c = 'Single Family';
        o.Occupancy__c = 'Primary';
        o.Loan_Amount__c = 410000;
        o.LTV__c = 70;
        o.FICO_Score__c = 755; // Should win over Lead.App_Credit_Score__c
        o.UWM_Loan_Number__c = 'UWMLN-777';
        o.UWM_Loan_ID__c = 'UWMID-777';
        o.Latest_UWM_Loan_Id__c = null;
        o.Latest_UWM_Lender_Database_Id__c = null;
        update o;

        Test.startTest();
        LoanHighlightsController.HighlightsDTO dto =
        LoanHighlightsController.getHighlights(o.Id);
        Test.stopTest();

        System.assertNotEquals(null, dto, 'DTO should be returned.');
        System.assertEquals(755, dto.fico,
        'Opportunity FICO should not be overwritten by Lead.App_Credit_Score__c.');
        System.assertEquals(410000, dto.appraisedValue,
        'Lead.Appraised_Value__c should be preferred over Lead.Property_Value__c.');
        System.assertEquals('UWMLN-777', dto.loanNumber,
        'Loan number should still prefer the human-readable UWM loan number.');
        System.assertEquals('500 Elm St, Lansing, MI, 48933', dto.address,
        'Address should still be composed from Lead address fields.');
        System.assertEquals(null, dto.interestRate,
        'No selected pricing option exists in this scenario, so interest rate should remain null.');
        System.assertEquals(null, dto.easeHubUrl,
        'EASE Hub URL should remain null without both obfuscated IDs.');
    }
}