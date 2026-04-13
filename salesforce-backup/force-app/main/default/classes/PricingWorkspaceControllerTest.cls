/**
 * PricingWorkspaceControllerTest
 *
 * Coverage and behavioral test for PricingWorkspaceController. Created as part
 * of the LO walkthrough remediation pass — before this class existed, the
 * controller had 0% test coverage and any deploy of the corrected Points/FHA
 * logic was blocked by Salesforce's 75% coverage rule.
 *
 * The two regression-critical assertions live in testRequestQuote_FHAOverride_PointsFix:
 *   1. Passing scenarioParams = { loanProgram: 'FHA' } against an Opportunity
 *      whose Loan_Program__c is 'Conventional' must produce an outbound
 *      UWM body with loanTypeIds = ["2"] (FHA's UWM ID), NOT ["0"]
 *      (Conventional). This proves the LWC's program-picklist override
 *      reaches buildUwmScenario before the loanTypeId is computed.
 *   2. A UWM response with discountPoints=0.5 on one price point and
 *      no discountPoints on another (only originationFee.percent=1.0)
 *      must yield Points__c=0.5 on the first and Points__c=null on the
 *      second. This proves the originationFee.percent fallback was
 *      removed and Points stops conflating buy-down points with lender
 *      fees — the bug the LO walkthrough surfaced as "Points isn't adding up."
 */
@isTest
private class PricingWorkspaceControllerTest {

    /**
     * HTTP mock that captures the outbound request body and returns a
     * configurable response. Capturing the body lets us assert that the
     * scenario sent to UWM has the right loanTypeIds — that's the only
     * way to verify the FHA override actually flowed through.
     */
    private class MockUwmHttp implements HttpCalloutMock {
        public String capturedBody;
        public String responseBody = '{}';
        public Integer responseStatus = 200;

        public HttpResponse respond(HttpRequest req) {
            this.capturedBody = req.getBody();
            HttpResponse res = new HttpResponse();
            res.setBody(this.responseBody);
            res.setStatusCode(this.responseStatus);
            return res;
        }
    }

    /**
     * Sample UWM response shaped after the V6 spec (Instant Price Quote
     * Onboarding Guide V6, pages 36-38). Covers:
     *   - validQuoteItems[].quotePricePoints[].finalPrice.percent — the
     *     new Points source (replaces discountPoints which isn't in V6).
     *   - validQuoteItems[].quotePricePoints[].isBestQuotePricePoint —
     *     UWM's own best flag, which takes precedence over our
     *     lowest-payment heuristic.
     *   - invalidQuoteItems[].failures[].reasons[] — where the rejection
     *     reasons actually live in V6 (NOT at the item-level
     *     invalidReasons array, which is typically empty).
     */
    private static final String SAMPLE_RESPONSE =
        '{'
        + '"loanAmount":250000,'
        + '"borrowerName":"Test Borrower",'
        + '"legalDisclaimer":"Disclaimer text",'
        + '"commitmentPeriod":"30 days",'
        + '"obfuscatedScenarioId":12345,'
        + '"validQuoteItems":['
            + '{'
                + '"mortgageProductName":"Conv Elite 30 Year Fixed",'
                + '"targetRate":6.5,'
                + '"quotePricePoints":['
                    // First price point: isBest=true, finalPrice.percent=0.5,
                    // originationFee.percent=1.0. Post-fix, Points__c should
                    // be 0.5 (from finalPrice.percent) and Is_Best__c=true
                    // (from isBestQuotePricePoint).
                    + '{"annualPercentageRate":6.625,"finalPrice":{"percent":0.5},"monthlyPayment":{"value":1600.0},"originationFee":{"percent":1.0},"isBestQuotePricePoint":true},'
                    // Second price point: no finalPrice, no discountPoints,
                    // only originationFee. Post-fix, Points__c should be null
                    // (NOT 1.0 — origination fee must NOT become Points).
                    + '{"annualPercentageRate":6.75,"monthlyPayment":{"value":1620.0},"originationFee":{"percent":1.0},"isBestQuotePricePoint":false}'
                + ']'
            + '},'
            // Second product with NO price points exercises the "product with
            // no quotePricePoints" branch. targetRate 8.0 > 6.75 so this row
            // sorts LAST in ORDER BY Interest_Rate__c ASC — opts[0]/opts[1]
            // stay as the first product's two price points.
            + '{'
                + '"mortgageProductName":"Conv Elite 15 Year Fixed",'
                + '"targetRate":8.0,'
                + '"quotePricePoints":[]'
            + '}'
        + '],'
        // invalidQuoteItems: V6 shape. Note the item-level invalidReasons
        // is EMPTY (spec confirms this is typical). The actual reasons live
        // inside failures[].reasons[] — a nested array-of-objects each with
        // its own reasons list. Our parser flattens all reasons into one
        // newline-joined string for Invalid_Reasons__c.
        + '"invalidQuoteItems":[{'
            + '"mortgageProductName":"FHA 30 Year Fixed",'
            + '"invalidReasons":[],'
            + '"failures":['
                + '{"reasons":["FICO must be >= 640"]},'
                + '{"reasons":["LTV must be <= 96.5%"]}'
            + ']'
        + '}],'
        + '"errorMessages":[]'
        + '}';

    private static Opportunity makeOpp() {
        Opportunity o = new Opportunity(
            Name = 'PWC Test Opp',
            CloseDate = Date.today().addDays(30),
            StageName = 'Prospecting',
            Loan_Amount__c = 250000,
            Loan_Program__c = 'Conventional',
            Property_Type__c = 'Single Family',
            FICO_Score__c = 720,
            LTV__c = 80,
            Occupancy__c = 'Primary'
        );
        insert o;
        return o;
    }

    @isTest
    static void testGetWorkspace_Empty() {
        Opportunity o = makeOpp();   // created with Loan_Program__c='Conventional'
        Test.startTest();
        PricingWorkspaceController.PricingWorkspaceDTO dto =
            PricingWorkspaceController.getWorkspace(o.Id);
        Test.stopTest();
        System.assertNotEquals(null, dto);
        System.assertEquals(0, dto.options.size(),
            'Empty Opp should have no pricing options');
        // effectiveLoanProgram should read Opp.Loan_Program__c when set.
        System.assertEquals('Conventional', dto.effectiveLoanProgram,
            'effectiveLoanProgram should come from Opp.Loan_Program__c when populated');
    }

    @isTest
    static void testGetWorkspace_EffectiveLoanProgram_OppBlank() {
        // Opp with a blank Loan_Program__c — effectiveLoanProgram should
        // fall back to null (since this test has no converted Lead) rather
        // than throwing. Verifies the try/catch guard on the lookup.
        Opportunity o = new Opportunity(
            Name = 'Blank LP Opp',
            CloseDate = Date.today().addDays(30),
            StageName = 'Prospecting'
        );
        insert o;

        Test.startTest();
        PricingWorkspaceController.PricingWorkspaceDTO dto =
            PricingWorkspaceController.getWorkspace(o.Id);
        Test.stopTest();

        System.assertNotEquals(null, dto);
        System.assertEquals(null, dto.effectiveLoanProgram,
            'No Opp.Loan_Program__c and no converted Lead → null fallback');
    }

    @isTest
    static void testGetWorkspace_WithData() {
        Opportunity o = makeOpp();
        Pricing_Run__c r = new Pricing_Run__c(
            Opportunity__c = o.Id,
            Status__c = 'Received',
            Quote_Timestamp__c = System.now()
        );
        insert r;

        Pricing_Option__c po = new Pricing_Option__c(
            Pricing_Run__c = r.Id,
            Program_Name__c = 'Conv 30',
            Interest_Rate__c = 6.5,
            Points__c = 0.5,
            Monthly_Payment__c = 1600,
            Is_Best__c = true
        );
        insert po;
        r.Selected_Option__c = po.Id;
        update r;

        Test.startTest();
        PricingWorkspaceController.PricingWorkspaceDTO dto =
            PricingWorkspaceController.getWorkspace(o.Id);
        Test.stopTest();

        System.assertEquals(1, dto.options.size());
        System.assertNotEquals(null, dto.bestOption);
        System.assertEquals(po.Id, dto.bestOption.Id);
    }

    @isTest
    static void testSelectBestOption() {
        Opportunity o = makeOpp();
        Pricing_Run__c r = new Pricing_Run__c(
            Opportunity__c = o.Id,
            Status__c = 'Received',
            Quote_Timestamp__c = System.now()
        );
        insert r;

        Pricing_Option__c po1 = new Pricing_Option__c(
            Pricing_Run__c = r.Id, Interest_Rate__c = 6.5, Is_Best__c = true);
        Pricing_Option__c po2 = new Pricing_Option__c(
            Pricing_Run__c = r.Id, Interest_Rate__c = 6.75, Is_Best__c = false);
        insert new List<Pricing_Option__c>{ po1, po2 };

        Test.startTest();
        PricingWorkspaceController.selectBestOption(o.Id, po2.Id);
        Test.stopTest();

        Pricing_Option__c reloaded =
            [SELECT Is_Best__c FROM Pricing_Option__c WHERE Id = :po2.Id];
        System.assertEquals(true, reloaded.Is_Best__c,
            'po2 should be marked best after selectBestOption');
    }

    /**
     * The big regression test: covers requestQuote → buildUwmScenario →
     * the parsed-response → Pricing_Option__c insert path. Asserts both
     * the FHA override fix AND the Points-fallback removal.
     */
    @isTest
    static void testRequestQuote_FHAOverride_PointsFix() {
        Opportunity o = makeOpp();   // saved with Loan_Program__c='Conventional'

        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = SAMPLE_RESPONSE;
        mock.responseStatus = 200;
        Test.setMock(HttpCalloutMock.class, mock);

        Test.startTest();
        Map<String, Object> overrides = new Map<String, Object>{
            'loanProgram' => 'FHA'
        };
        PricingWorkspaceController.QuoteResponse resp =
            PricingWorkspaceController.requestQuote(o.Id, overrides);
        Test.stopTest();

        System.assertEquals(true, resp.ok,
            'Quote should succeed. Message: ' + resp.message);

        // FHA-override regression: outbound body must contain loanTypeIds=["2"]
        // (FHA's UWM ID per LOAN_TYPE_TO_UWM map), NOT ["0"] (Conventional).
        System.assert(
            mock.capturedBody.contains('"loanTypeIds":["2"]'),
            'Outbound body should contain FHA loanTypeId from override, not '
            + 'the Conventional 0 from the saved Opp field. Body was: '
            + mock.capturedBody
        );

        // Points-fix regression: with discountPoints present → Points__c=0.5;
        // with only originationFee.percent → Points__c null (NOT 1.0).
        // Is_Valid__c=true filter excludes the rejected FHA product that
        // invalidQuoteItems parsing now also creates. Also grabbing Is_Best__c
        // to verify UWM's isBestQuotePricePoint flag on the first price point
        // propagated correctly.
        List<Pricing_Option__c> opts = [
            SELECT Id, Points__c, Interest_Rate__c, Monthly_Payment__c, Is_Valid__c, Is_Best__c
            FROM Pricing_Option__c
            WHERE Pricing_Run__c IN (
                SELECT Id FROM Pricing_Run__c WHERE Opportunity__c = :o.Id
            )
              AND Is_Valid__c = true
            ORDER BY Interest_Rate__c ASC
        ];
        // Three valid rows: 2 price points from the first product +
        // 1 placeholder row from the second product (targetRate=8.0,
        // sorts last). opts[0]/opts[1] are the price points we care about.
        System.assertEquals(3, opts.size(),
            'Should have 2 price points + 1 placeholder for product with no price points');
        System.assertEquals(0.5, opts[0].Points__c,
            'First price point: Points__c = finalPrice.percent = 0.5 (V6 primary source)');
        System.assertEquals(null, opts[1].Points__c,
            'Second price point: no finalPrice, no discountPoints → Points__c must be null '
            + '(originationFee.percent fallback was removed in the Points fix)');
        System.assertEquals(null, opts[2].Points__c,
            'Placeholder row for product with no price points should also have null Points');

        // isBestQuotePricePoint regression: UWM flagged the first price point
        // as best, so Is_Best__c should be true on opts[0] and false on
        // opts[1]. This proves uwmBestIdx took precedence over the old
        // lowest-monthly-payment heuristic (which would have picked opts[0]
        // anyway in this sample, but the mechanism is what we're testing).
        System.assertEquals(true, opts[0].Is_Best__c,
            'First price point flagged isBestQuotePricePoint=true → Is_Best__c');
        System.assertEquals(false, opts[1].Is_Best__c,
            'Second price point not flagged → not best');

        // Invalid-items regression: the rejected FHA product from
        // invalidQuoteItems must land as a Pricing_Option__c with
        // Is_Valid__c=false and Invalid_Reasons__c populated as
        // newline-joined reasons.
        List<Pricing_Option__c> invalidOpts = [
            SELECT Id, Program_Name__c, Is_Valid__c, Invalid_Reasons__c
            FROM Pricing_Option__c
            WHERE Pricing_Run__c IN (
                SELECT Id FROM Pricing_Run__c WHERE Opportunity__c = :o.Id
            )
              AND Is_Valid__c = false
        ];
        System.assertEquals(1, invalidOpts.size(), 'Should have 1 rejected product');
        System.assertEquals('FHA 30 Year Fixed', invalidOpts[0].Program_Name__c);
        System.assert(
            invalidOpts[0].Invalid_Reasons__c.contains('FICO must be >= 640'),
            'Invalid reasons should contain FICO reason. Got: ' + invalidOpts[0].Invalid_Reasons__c
        );
        System.assert(
            invalidOpts[0].Invalid_Reasons__c.contains('LTV must be <= 96.5%'),
            'Invalid reasons should contain LTV reason. Got: ' + invalidOpts[0].Invalid_Reasons__c
        );
    }

    @isTest
    static void testRequestQuote_V6FieldOverrides() {
        // The V6 API additions (controlYourPrice, mortgageInsuranceType,
        // refinancePurposeId) flow through Apex's generic override merge
        // at the bottom of buildUwmScenario without needing per-field
        // handling. This test verifies they actually land in the
        // outbound HTTP body sent to UWM.
        Opportunity o = makeOpp();

        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = SAMPLE_RESPONSE;
        mock.responseStatus = 200;
        Test.setMock(HttpCalloutMock.class, mock);

        Test.startTest();
        Map<String, Object> overrides = new Map<String, Object>{
            'controlYourPrice' => 25,
            'mortgageInsuranceType' => '1',
            // UWM confirmed 2026-04-09: correct value is "Cash Out / Other".
            // The old compat layer that translated to RefinancePurpose:"CashOut"
            // was removed — V6 format passes through unchanged.
            'refinancePurposeId' => 'Cash Out / Other',
            // Phase 3 additions: transactionType + value basis inputs that
            // override the Lead-based derivation in buildUwmScenario.
            'transactionType' => 'refinance',
            'purchasePrice' => 500000,
            'appraisedValue' => 520000
        };
        PricingWorkspaceController.requestQuote(o.Id, overrides);
        Test.stopTest();

        System.assert(mock.capturedBody.contains('"controlYourPrice":25'),
            'CYP override should land in outbound body. Got: ' + mock.capturedBody);
        System.assert(mock.capturedBody.contains('"mortgageInsuranceType":"1"'),
            'MI override should land in outbound body. Got: ' + mock.capturedBody);
        // V6 values pass through directly — no translation layer.
        System.assert(mock.capturedBody.contains('"Cash Out / Other"'),
            'refinancePurposeId should contain the V6 value verbatim. Got: ' + mock.capturedBody);
        System.assert(!mock.capturedBody.contains('"RefinancePurpose"'),
            'Legacy RefinancePurpose compat key should NOT appear (layer removed). Got: ' + mock.capturedBody);

        // Phase 3 regression: transactionType='refinance' should set
        // purposeTypeId='3' regardless of the Lead's Loan_Req_Type__c.
        System.assert(mock.capturedBody.contains('"purposeTypeId":"3"'),
            'transactionType=refinance should yield purposeTypeId=3. Body: ' + mock.capturedBody);

        // V6 spec alignment: salesPrice should be OMITTED on refinance
        // scenarios (purposeTypeId 3) per spec page 31 "only applicable
        // if purposeTypeId is 1 or 6". This fix resolves the Cash Out
        // walkthrough bug where UWM returned "Refinance Purpose is
        // required" even with a valid refinancePurposeId set.
        System.assert(!mock.capturedBody.contains('"salesPrice":'),
            'salesPrice should be omitted on refinance. Body: ' + mock.capturedBody);

        // Cash Out walkthrough bug root cause: the generic override merge
        // was dumping LWC-only alias keys (transactionType, loanProgram,
        // purchasePrice, margin) into the outbound scenario map alongside
        // the derived real UWM fields. UWM's validator would reject the
        // whole scenario with a misleading "Refinance Purpose is required"
        // error. The fix strips these internal aliases from the override
        // merge. These assertions lock the fix in place.
        System.assert(!mock.capturedBody.contains('"transactionType":'),
            'transactionType is an LWC-only alias; should NOT appear in outbound body. Body: ' + mock.capturedBody);
        System.assert(!mock.capturedBody.contains('"loanProgram":'),
            'loanProgram is an LWC-only alias; should NOT appear in outbound body. Body: ' + mock.capturedBody);
        System.assert(!mock.capturedBody.contains('"purchasePrice":'),
            'purchasePrice is an LWC-only alias; should NOT appear in outbound body. Body: ' + mock.capturedBody);

        // Phase 3 regression: appraisedValue override lands directly.
        System.assert(mock.capturedBody.contains('"appraisedValue":520000'),
            'appraisedValue override should land in outbound body. Body: ' + mock.capturedBody);

        // Also verify Origination_Fee_Percent__c was populated from
        // SAMPLE_RESPONSE's first price point (originationFee.percent=1.0).
        List<Pricing_Option__c> opts = [
            SELECT Id, Origination_Fee_Percent__c
            FROM Pricing_Option__c
            WHERE Pricing_Run__c IN (
                SELECT Id FROM Pricing_Run__c WHERE Opportunity__c = :o.Id
            )
              AND Is_Valid__c = true
            ORDER BY Interest_Rate__c ASC
            LIMIT 1
        ];
        System.assertEquals(1, opts.size());
        System.assertEquals(1.0, opts[0].Origination_Fee_Percent__c,
            'Origination fee % should be captured from V6 originationFee.percent');
    }

    @isTest
    static void testRequestQuote_MultiSelectLoanTypes() {
        // Phase 4B regression: when the LWC sends a loanPrograms array
        // (e.g. ['Conventional','FHA','VA']), the outbound body should
        // contain loanTypeIds with all three mapped IDs (0, 2, 4).
        Opportunity o = makeOpp();

        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = SAMPLE_RESPONSE;
        mock.responseStatus = 200;
        Test.setMock(HttpCalloutMock.class, mock);

        Test.startTest();
        // Cast to List<Object> to match the Apex Map<String,Object> signature
        Map<String, Object> overrides = new Map<String, Object>{
            'transactionType' => 'purchase',
            'loanPrograms' => (List<Object>) new List<Object>{ 'Conventional', 'FHA', 'VA' }
        };
        PricingWorkspaceController.requestQuote(o.Id, overrides);
        Test.stopTest();

        System.assert(mock.capturedBody.contains('"loanTypeIds":["0","2","4"]')
            || mock.capturedBody.contains('"loanTypeIds":["0", "2", "4"]'),
            'Purchase with multi-select should send all 3 loanTypeIds. Body: ' + mock.capturedBody);
    }

    @isTest
    static void testRequestQuote_MultiSelectRefiCapsToOne() {
        // Phase 4B constraint: V6 spec says loanTypeIds can only have ONE
        // value when purposeTypeId is 3 (refinance). Even if the LWC sends
        // ['Conventional','FHA'], the Apex must cap to just ['0'].
        Opportunity o = makeOpp();

        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = SAMPLE_RESPONSE;
        mock.responseStatus = 200;
        Test.setMock(HttpCalloutMock.class, mock);

        Test.startTest();
        Map<String, Object> overrides = new Map<String, Object>{
            'transactionType' => 'refinance',
            'loanPrograms' => (List<Object>) new List<Object>{ 'Conventional', 'FHA' }
        };
        PricingWorkspaceController.requestQuote(o.Id, overrides);
        Test.stopTest();

        // Only the first loanTypeId should appear — V6 refi constraint
        System.assert(mock.capturedBody.contains('"loanTypeIds":["0"]'),
            'Refi should cap to 1 loanTypeId. Body: ' + mock.capturedBody);
        System.assert(!mock.capturedBody.contains('"loanTypeIds":["0","2"]'),
            'Refi should NOT have multiple loanTypeIds. Body: ' + mock.capturedBody);
    }

    @isTest
    static void testRequestQuote_FirstTimeHomeBuyer() {
        // Phase 4A: firstTimeHomeBuyer override flows through to the
        // outbound body instead of the hardcoded false default.
        Opportunity o = makeOpp();

        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = SAMPLE_RESPONSE;
        mock.responseStatus = 200;
        Test.setMock(HttpCalloutMock.class, mock);

        Test.startTest();
        Map<String, Object> overrides = new Map<String, Object>{
            'firstTimeHomeBuyer' => true
        };
        PricingWorkspaceController.requestQuote(o.Id, overrides);
        Test.stopTest();

        System.assert(mock.capturedBody.contains('"firstTimeHomeBuyer":true'),
            'firstTimeHomeBuyer:true should land in outbound body. Body: ' + mock.capturedBody);
    }

    @isTest
    static void testRequestQuote_PurchaseIncludesSalesPrice() {
        // Mirror test for the purchase path — on purchase (purposeTypeId=1),
        // salesPrice should be present in the outbound body using the
        // purchasePrice override value. This is the counterpart to the
        // refinance-omits-salesPrice assertion in testRequestQuote_V6FieldOverrides.
        Opportunity o = makeOpp();

        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = SAMPLE_RESPONSE;
        mock.responseStatus = 200;
        Test.setMock(HttpCalloutMock.class, mock);

        Test.startTest();
        Map<String, Object> overrides = new Map<String, Object>{
            'transactionType' => 'purchase',
            'purchasePrice' => 400000
        };
        PricingWorkspaceController.requestQuote(o.Id, overrides);
        Test.stopTest();

        System.assert(mock.capturedBody.contains('"purposeTypeId":"1"'),
            'Purchase should set purposeTypeId=1. Body: ' + mock.capturedBody);
        System.assert(mock.capturedBody.contains('"salesPrice":400000'),
            'purchasePrice override should land as salesPrice on purchase. Body: ' + mock.capturedBody);
    }

    @isTest
    static void testRequestQuote_AllInvalid() {
        // Edge case: UWM response with ONLY invalidQuoteItems (no valid
        // products match the scenario). The best-index logic must NOT
        // mark the first invalid row as "best" — that would have been a
        // bug in the refactor without the validCount guard.
        Opportunity o = makeOpp();

        String allInvalidResponse =
            '{'
            + '"loanAmount":250000,'
            + '"validQuoteItems":[],'
            + '"invalidQuoteItems":[{'
                + '"mortgageProductName":"Conv 30Y",'
                + '"invalidReasons":[],'
                + '"failures":[{"reasons":["Loan amount exceeds conforming limit"]}]'
            + '},{'
                + '"mortgageProductName":"FHA 30Y",'
                + '"invalidReasons":[],'
                + '"failures":[{"reasons":["FICO below minimum"]},{"reasons":["Debt ratio too high"]}]'
            + '}],'
            + '"errorMessages":[]'
            + '}';

        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = allInvalidResponse;
        mock.responseStatus = 200;
        Test.setMock(HttpCalloutMock.class, mock);

        Test.startTest();
        PricingWorkspaceController.QuoteResponse resp =
            PricingWorkspaceController.requestQuote(o.Id, new Map<String, Object>());
        Test.stopTest();

        System.assertEquals(true, resp.ok, 'All-invalid response is still ok=true');

        List<Pricing_Option__c> all = [
            SELECT Id, Is_Valid__c, Is_Best__c, Program_Name__c
            FROM Pricing_Option__c
            WHERE Pricing_Run__c IN (
                SELECT Id FROM Pricing_Run__c WHERE Opportunity__c = :o.Id
            )
        ];
        System.assertEquals(2, all.size(), 'Both invalid products persisted');
        for (Pricing_Option__c p : all) {
            System.assertEquals(false, p.Is_Valid__c, 'All rows must be invalid');
            System.assertEquals(false, p.Is_Best__c,
                'No row should be marked best in an all-invalid run');
        }
    }

    @isTest
    static void testRequestQuote_HttpError() {
        Opportunity o = makeOpp();
        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = 'Server Error';
        mock.responseStatus = 500;
        Test.setMock(HttpCalloutMock.class, mock);

        Test.startTest();
        PricingWorkspaceController.QuoteResponse resp =
            PricingWorkspaceController.requestQuote(o.Id, new Map<String, Object>());
        Test.stopTest();

        System.assertEquals(false, resp.ok);
        System.assertNotEquals(null, resp.run,
            'Should still create a Pricing_Run__c marked Failed');
    }

    @isTest
    static void testRequestQuote_BusinessError() {
        Opportunity o = makeOpp();
        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = '{"errorMessages":["Insufficient FICO","LTV too high"]}';
        mock.responseStatus = 200;
        Test.setMock(HttpCalloutMock.class, mock);

        Test.startTest();
        PricingWorkspaceController.QuoteResponse resp =
            PricingWorkspaceController.requestQuote(o.Id, new Map<String, Object>());
        Test.stopTest();

        System.assertEquals(false, resp.ok);
        System.assertEquals(2, resp.errorMessages.size());
    }

    @isTest
    static void testRequestQuote_NullOpportunityId() {
        Boolean threw = false;
        try {
            PricingWorkspaceController.requestQuote(null, new Map<String, Object>());
        } catch (AuraHandledException e) {
            threw = true;
        }
        System.assertEquals(true, threw,
            'Should throw AuraHandledException on null opportunityId');
    }

    @isTest
    static void testGetQuoteById() {
        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = '{"loanAmount":250000}';
        mock.responseStatus = 200;
        Test.setMock(HttpCalloutMock.class, mock);

        Test.startTest();
        PricingWorkspaceController.QuoteResponse resp =
            PricingWorkspaceController.getQuoteById('q123');
        Test.stopTest();

        System.assertEquals(true, resp.ok);
    }

    @isTest
    static void testDeleteQuote() {
        Opportunity o = makeOpp();
        Pricing_Run__c r = new Pricing_Run__c(
            Opportunity__c = o.Id,
            UWM_Quote_Id__c = 'q123',
            Status__c = 'Received'
        );
        insert r;

        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = '{}';
        mock.responseStatus = 200;
        Test.setMock(HttpCalloutMock.class, mock);

        // deleteQuote now sets Status__c = 'Expired' (fixed from 'Deleted'
        // which was not in the restricted picklist). DML should succeed.
        Test.startTest();
        PricingWorkspaceController.QuoteResponse resp =
            PricingWorkspaceController.deleteQuote(r.Id);
        Test.stopTest();
        System.assertEquals(true, resp.ok, 'deleteQuote should succeed. Message: ' + resp.message);
    }

    // ── getLastPricedScenario ──────────────────────────────────────────

    @isTest
    static void testGetLastPricedScenario_Found() {
        Opportunity o = makeOpp();
        Pricing_Run__c r = new Pricing_Run__c(
            Opportunity__c = o.Id,
            Status__c = 'Received',
            Quote_Timestamp__c = System.now(),
            Scenario_JSON__c = '{"loanAmount":250000,"brokerAlias":"NEXA"}'
        );
        insert r;

        Test.startTest();
        Map<String, Object> scenario =
            PricingWorkspaceController.getLastPricedScenario(o.Id);
        Test.stopTest();

        System.assertNotEquals(null, scenario, 'Should return scenario map');
        System.assertEquals(250000, (Decimal) scenario.get('loanAmount'),
            'loanAmount should deserialize from Scenario_JSON__c');
    }

    @isTest
    static void testGetLastPricedScenario_Empty() {
        Opportunity o = makeOpp(); // no Pricing_Run__c
        Boolean threw = false;
        Test.startTest();
        try {
            PricingWorkspaceController.getLastPricedScenario(o.Id);
        } catch (AuraHandledException e) {
            threw = true;
        }
        Test.stopTest();
        System.assertEquals(true, threw,
            'Should throw AuraHandledException when no priced scenario exists');
    }

    // ── floatQuote ────────────────────────────────────────────────────

    @isTest
    static void testFloatQuote_Success() {
        Opportunity o = makeOpp();
        Pricing_Run__c r = new Pricing_Run__c(
            Opportunity__c = o.Id,
            Status__c = 'Received',
            Quote_Timestamp__c = System.now(),
            Scenario_JSON__c = '{"loanAmount":250000,"brokerAlias":"NEXA Mortgage, LLC",'
                + '"loanTypeIds":["0"],"appraisedValue":312500,"purposeTypeId":"1",'
                + '"firstTimeHomeBuyer":false,"propertyTypeId":"22","occupancyTypeId":"1",'
                + '"propertyZipCode":"48377","creditScore":720,"monthlyIncome":8000,'
                + '"borrowerName":"Test Borrower","loanOfficer":"test@test.com"}'
        );
        insert r;

        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = '{"obfuscatedScenarioId":99999,"action":"float",'
            + '"commitmentPeriod":null,"floated":true,"errorMessages":[],"success":true}';
        mock.responseStatus = 200;
        Test.setMock(HttpCalloutMock.class, mock);

        Test.startTest();
        PricingWorkspaceController.QuoteResponse resp =
            PricingWorkspaceController.floatQuote(o.Id);
        Test.stopTest();

        System.assertEquals(true, resp.ok,
            'floatQuote should succeed. Message: ' + resp.message);
        // Verify the saved scenario (not a rebuilt one) was sent
        System.assert(mock.capturedBody.contains('"action":"float"'),
            'Request should include action=float. Body: ' + mock.capturedBody);
        System.assert(mock.capturedBody.contains('"loanAmount":250000'),
            'Request should replay saved scenario loanAmount. Body: ' + mock.capturedBody);
    }

    // ── lockQuote ─────────────────────────────────────────────────────

    @isTest
    static void testLockQuote_InvalidPeriod() {
        Opportunity o = makeOpp();
        Test.startTest();
        PricingWorkspaceController.QuoteResponse resp =
            PricingWorkspaceController.lockQuote(o.Id, 999); // not a valid lock period
        Test.stopTest();
        System.assertEquals(false, resp.ok,
            'lockQuote should fail fast on invalid lock period');
        System.assert(resp.message.contains('Invalid lock period'),
            'Message should mention invalid lock period. Got: ' + resp.message);
    }

    @isTest
    static void testLockQuote_Success() {
        Opportunity o = makeOpp();
        Pricing_Run__c r = new Pricing_Run__c(
            Opportunity__c = o.Id,
            Status__c = 'Received',
            Quote_Timestamp__c = System.now(),
            Scenario_JSON__c = '{"loanAmount":250000,"brokerAlias":"NEXA Mortgage, LLC",'
                + '"loanTypeIds":["0"],"appraisedValue":312500,"purposeTypeId":"1",'
                + '"firstTimeHomeBuyer":false,"propertyTypeId":"22","occupancyTypeId":"1",'
                + '"propertyZipCode":"48377","creditScore":720,"monthlyIncome":8000,'
                + '"borrowerName":"Test Borrower","loanOfficer":"test@test.com"}'
        );
        insert r;

        MockUwmHttp mock = new MockUwmHttp();
        mock.responseBody = '{"obfuscatedScenarioId":88888,"action":"lock",'
            + '"commitmentPeriod":"21-day lock","locked":true,"errorMessages":[],"success":true}';
        mock.responseStatus = 200;
        Test.setMock(HttpCalloutMock.class, mock);

        Test.startTest();
        // 21 is a valid lock period ID per VALID_LOCK_PERIOD_IDS
        PricingWorkspaceController.QuoteResponse resp =
            PricingWorkspaceController.lockQuote(o.Id, 21);
        Test.stopTest();

        System.assertEquals(true, resp.ok,
            'lockQuote should succeed. Message: ' + resp.message);
        // Verify saved scenario (not rebuilt) was sent and lock period included
        System.assert(mock.capturedBody.contains('"action":"lock"'),
            'Request should include action=lock. Body: ' + mock.capturedBody);
        System.assert(mock.capturedBody.contains('"lockPeriodId":21'),
            'Request should include lockPeriodId. Body: ' + mock.capturedBody);
    }

    @isTest
    static void testFloatQuote_NoScenario() {
        // floatQuote on an Opp with no Pricing_Run__c should return ok=false
        // (getLastPricedScenario throws AuraHandledException → outer catch).
        Opportunity o = makeOpp();
        Test.startTest();
        PricingWorkspaceController.QuoteResponse resp =
            PricingWorkspaceController.floatQuote(o.Id);
        Test.stopTest();
        System.assertEquals(false, resp.ok,
            'floatQuote with no prior run should return ok=false');
    }

    @isTest
    static void testDeleteQuote_BlankUwmId() {
        Opportunity o = makeOpp();
        // Pricing_Run__c without UWM_Quote_Id__c — should hit the early
        // "No UWM Quote ID on this run" branch and return ok=false WITHOUT
        // making the callout. Covers the early-exit path of deleteQuote.
        Pricing_Run__c r = new Pricing_Run__c(
            Opportunity__c = o.Id,
            Status__c = 'Received'
        );
        insert r;

        Test.startTest();
        PricingWorkspaceController.QuoteResponse resp =
            PricingWorkspaceController.deleteQuote(r.Id);
        Test.stopTest();

        System.assertEquals(false, resp.ok);
    }
}