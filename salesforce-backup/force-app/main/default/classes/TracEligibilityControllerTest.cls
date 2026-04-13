@IsTest
private class TracEligibilityControllerTest {

    // ── Test data factory ─────────────────────────────────────────────────

    /**
     * Create a Lead with loan-related fields populated.
     * The controller falls back to Lead fields when Opp fields are null.
     */
    private static Lead createTestLead(String propType, Decimal loanAmt, String streetAddr) {
        Lead l = new Lead(
            FirstName = 'Test',
            LastName  = 'Borrower',
            Company   = 'Test Co',
            Status    = 'Open',
            Property_Type__c = propType,
            New_Loan_Amount__c = loanAmt,
            Subject_Street_Address__c = streetAddr
        );
        insert l;
        return l;
    }

    private static Lead createTestLeadWithZip() {
        Lead l = new Lead(
            FirstName = 'Test',
            LastName  = 'ZipBorrower',
            Company   = 'Test Co',
            Status    = 'Open',
            Property_Type__c = 'Single Family',
            New_Loan_Amount__c = 250000,
            Subject_Street_Address__c = '123 Main St, Troy, MI 48084',
            Subject_Property_Address__Street__s     = '123 Main St',
            Subject_Property_Address__City__s        = 'Troy',
            Subject_Property_Address__StateCode__s   = 'MI',
            Subject_Property_Address__PostalCode__s  = '48084',
            Subject_Property_Address__CountryCode__s = 'US'
        );
        insert l;
        return l;
    }

    private static Opportunity convertLead(Lead l) {
        Database.LeadConvert lc = new Database.LeadConvert();
        lc.setLeadId(l.Id);
        lc.setDoNotCreateOpportunity(false);
        lc.setConvertedStatus([
            SELECT MasterLabel FROM LeadStatus WHERE IsConverted = true LIMIT 1
        ].MasterLabel);

        Database.LeadConvertResult lcr = Database.convertLead(lc);
        System.assert(lcr.isSuccess(), 'Lead conversion failed: ' + lcr.getErrors());

        return [SELECT Id FROM Opportunity WHERE Id = :lcr.getOpportunityId()];
    }

    private static Opportunity convertAndSetOpp(Lead l, String loanProgram, String propertyType, Decimal loanAmount) {
        Opportunity opp = convertLead(l);
        opp.Loan_Program__c  = loanProgram;
        opp.Property_Type__c = propertyType;
        opp.Loan_Amount__c   = loanAmount;
        opp.StageName        = 'Prospecting';
        opp.CloseDate        = Date.today().addDays(30);
        update opp;
        return opp;
    }

    // ── Mock for UWMApiService callout ─────────────────────────────────────

    private class TracMockSuccess implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody(JSON.serialize(new Map<String, Object>{
                'success' => true,
                'correlationId' => 'cid-test-001',
                'env' => 'stage',
                'data' => new Map<String, Object>{
                    'tracEligibility'         => true,
                    'tracIneligibleReason'    => '',
                    'tracFeeAmount'           => 1600.00,
                    'tracPlusEligibility'     => true,
                    'tracPlusIneligibleReason' => '',
                    'tracPlusFeeAmount'       => 1995.00,
                    'tracPlusCreditAmount'    => 500.00,
                    'tracPlusExpectedSavings'  => 615.32,
                    'county'                  => 'Oakland',
                    'loIncentive'             => '9,500 Loan Officer Partner Points',
                    'estTitleDocTurnTime'      => '1 business day or less'
                }
            }));
            return res;
        }
    }

    private class TracMockFailure implements HttpCalloutMock {
        public HTTPResponse respond(HTTPRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(400);
            res.setHeader('Content-Type', 'application/json');
            res.setBody('{"success":false,"code":"VALIDATION_FAILED","message":"Request validation failed."}');
            return res;
        }
    }

    // ── Tests ─────────────────────────────────────────────────────────────

    @IsTest
    static void testReadiness_OppFieldsFilled() {
        Lead l = createTestLeadWithZip();
        Opportunity opp = convertAndSetOpp(l, 'Conventional', 'Single Family', 250000);

        Test.startTest();
        TracEligibilityController.ReadinessResult r =
            TracEligibilityController.checkReadiness(opp.Id);
        Test.stopTest();

        System.assertEquals(true, r.ready, 'Should be ready: ' + r.missingFields);
        System.assertEquals('Conventional', r.loanProgram);
        System.assertEquals('Single Family', r.propertyType);
        System.assertEquals(250000, r.loanAmount);
        System.assertEquals('48084', r.zipCode);
    }

    @IsTest
    static void testReadiness_FallbackToLeadFields() {
        // Lead has property type and amount, Opp fields left null
        Lead l = createTestLead('Town Home', 300000, '456 Oak Ave, Detroit, MI 48201');
        Opportunity opp = convertLead(l);
        opp.Loan_Program__c = 'FHA';  // Only set loan program on Opp
        opp.StageName = 'Prospecting';
        opp.CloseDate = Date.today().addDays(30);
        update opp;

        Test.startTest();
        TracEligibilityController.ReadinessResult r =
            TracEligibilityController.checkReadiness(opp.Id);
        Test.stopTest();

        System.assertEquals(true, r.ready, 'Should fall back to Lead fields: ' + r.missingFields);
        System.assertEquals('FHA', r.loanProgram);
        System.assertEquals('Town Home', r.propertyType);  // from Lead
        System.assertEquals(300000, r.loanAmount);          // from Lead.New_Loan_Amount__c
        System.assertEquals('48201', r.zipCode);            // extracted from address
    }

    @IsTest
    static void testReadiness_ZipExtractedFromAddress() {
        Lead l = createTestLead('Single Family', 200000, '789 Elm St, Livonia, MI 48150');
        Opportunity opp = convertAndSetOpp(l, 'VA', null, null);

        Test.startTest();
        TracEligibilityController.ReadinessResult r =
            TracEligibilityController.checkReadiness(opp.Id);
        Test.stopTest();

        System.assertEquals('48150', r.zipCode, 'ZIP should be extracted from street address');
        System.assertEquals('Single Family', r.propertyType, 'Should fall back to Lead Property Type');
        System.assertEquals(200000, r.loanAmount, 'Should fall back to Lead loan amount');
    }

    @IsTest
    static void testReadiness_MissingLoanProgram() {
        Lead l = createTestLead(null, null, null);
        Opportunity opp = convertLead(l);
        opp.StageName = 'Prospecting';
        opp.CloseDate = Date.today().addDays(30);
        update opp;

        Test.startTest();
        TracEligibilityController.ReadinessResult r =
            TracEligibilityController.checkReadiness(opp.Id);
        Test.stopTest();

        System.assertEquals(false, r.ready);
        System.assert(r.missingFields.contains('Loan Program'), 'Should flag missing Loan Program');
    }

    @IsTest
    static void testReadiness_NoAddressNoZip() {
        Lead l = createTestLead('Condo', 150000, null);
        Opportunity opp = convertAndSetOpp(l, 'Conventional', null, null);

        Test.startTest();
        TracEligibilityController.ReadinessResult r =
            TracEligibilityController.checkReadiness(opp.Id);
        Test.stopTest();

        System.assertEquals(false, r.ready);
        System.assert(r.missingFields.contains('Address'), 'Should flag missing address/ZIP');
    }

    @IsTest
    static void testEligibility_SuccessWithLeadFallback() {
        Lead l = createTestLead('Single Family', 250000, '123 Main St, Troy, MI 48084');
        Opportunity opp = convertLead(l);
        opp.Loan_Program__c = 'Conventional';
        opp.StageName = 'Prospecting';
        opp.CloseDate = Date.today().addDays(30);
        update opp;

        Test.setMock(HttpCalloutMock.class, new TracMockSuccess());

        Test.startTest();
        TracEligibilityController.EligibilityResult result =
            TracEligibilityController.checkEligibility(opp.Id);
        Test.stopTest();

        System.assertEquals(true, result.success);
        System.assertEquals('cid-test-001', result.correlationId);
        System.assertEquals(true, result.tracEligibility);
        System.assertEquals(true, result.tracPlusEligibility);
        System.assertEquals(1995.00, result.tracPlusFeeAmount);
        System.assertEquals('Oakland', result.county);
    }

    @IsTest
    static void testEligibility_MissingFields() {
        Lead l = createTestLead(null, null, null);
        Opportunity opp = convertLead(l);
        opp.StageName = 'Prospecting';
        opp.CloseDate = Date.today().addDays(30);
        update opp;

        Test.startTest();
        TracEligibilityController.EligibilityResult result =
            TracEligibilityController.checkEligibility(opp.Id);
        Test.stopTest();

        System.assertEquals(false, result.success);
        System.assert(result.errorMessage.contains('Missing required fields'));
    }

    @IsTest
    static void testEligibility_LambdaHttpError() {
        Lead l = createTestLeadWithZip();
        Opportunity opp = convertAndSetOpp(l, 'VA', 'Townhome', 320000);

        Test.setMock(HttpCalloutMock.class, new TracMockFailure());

        Test.startTest();
        TracEligibilityController.EligibilityResult result =
            TracEligibilityController.checkEligibility(opp.Id);
        Test.stopTest();

        System.assertEquals(false, result.success);
        System.assert(result.errorMessage.contains('400'));
    }
}