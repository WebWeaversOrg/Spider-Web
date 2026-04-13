public with sharing class PricingWorkspaceController {

    // ─── Constants ──────────────────────────────────────────────────────
    // These match the values used by the loan-import flow in
    // UwmLoanCreateController so Pricing identifies as the same broker shop
    // that UWM already knows. Out of scope for today's ship: moving these to
    // Custom Metadata so multi-LO support is possible without redeploy.
    private static final String NEXA_BROKER_ALIAS = 'NEXA Mortgage, LLC';
    private static final String NEXA_LO_USERNAME  = 'mromaya@nexamortgage.com';

    // Salesforce picklist value → UWM Pricing API integer ID. Updated for
    // UWM Public API Instant Price Quote V8 (IDs 5/6 swapped vs V6):
    //   V6: 5=VA ARM, 6=USDA
    //   V8: 5=USDA,   6=VA ARM
    private static final Map<String, String> LOAN_TYPE_TO_UWM = new Map<String, String>{
        'Conventional'  => '0',
        'FHA'           => '2',
        'VA'            => '4',
        'USDA'          => '5',
        'VA ARM'        => '6'
        // HELOC is NOT a loanTypeId — it uses dedicated V8 endpoints
        // (heloc-price-quotes). Routing handled in requestQuote → buildHelocScenario.
    };
    private static final Map<String, String> PROPERTY_TYPE_TO_UWM = new Map<String, String>{
        'Single Family'           => '22',
        'Single Family Residence' => '22',
        '2-4 Unit'                => '25',
        'Multi-Unit'              => '25',
        'Multi Family'            => '25',
        'Cooperative'             => '30',
        'Co-Op'                   => '30',
        'PUD'                     => '32',
        'Condo'                   => '34',
        'Condominium'             => '34',
        'Modular'                 => '38',
        'Townhome'                => '34',
        'Town Home'               => '34'
    };
    private static final Map<String, String> OCCUPANCY_TO_UWM = new Map<String, String>{
        'Primary'           => '1',
        'Primary Residence' => '1',
        'Investment'        => '2',
        'Second Home'       => '3'
    };

    // ─── DTOs ───────────────────────────────────────────────────────────

    public class PricingWorkspaceDTO {
        @AuraEnabled public Pricing_Run__c run;
        @AuraEnabled public Pricing_Option__c bestOption;
        @AuraEnabled public List<Pricing_Option__c> options;
        // Invalid options: products UWM rejected for structural/eligibility
        // reasons (e.g. "LTV > 80%", "RefiType must be Rate/Term"). UWM's
        // EASE Hub shows both valid and invalid products with reasons, and
        // the LO walkthrough surfaced that surfacing the rejection reasons
        // is as useful as showing the accepted options — it tells the LO
        // which levers to pull to unlock more products. Always non-null.
        @AuraEnabled public List<Pricing_Option__c> invalidOptions;
        // Effective Loan Program: Opp.Loan_Program__c if set, otherwise the
        // converted Lead's Loan_Type__c. The LWC reads the Opp field
        // directly via @wire(getRecord), which shows blank when the Opp
        // predates a converted Lead or when Lead conversion mapping wasn't
        // set up on an old org. This field lets the LWC pre-populate the
        // Loan Program picklist from Lead data on those older Opps, which
        // was the LO walkthrough ask on 2026-04-08.
        @AuraEnabled public String effectiveLoanProgram;
        // Same pattern for Occupancy / Property Type / Appraised Value —
        // the LO asked for these to auto-populate from the converted Lead
        // on form mount (walkthrough 2026-04-08 iteration). Falls back to
        // null if no converted Lead exists.
        @AuraEnabled public String effectiveOccupancy;
        @AuraEnabled public String effectivePropertyType;
        @AuraEnabled public Decimal effectiveAppraisedValue;
    }

    public class QuoteResponse {
        @AuraEnabled public Boolean ok;
        @AuraEnabled public String message;
        @AuraEnabled public String rawResponse;
        @AuraEnabled public Integer scenarioId;
        @AuraEnabled public Decimal loanAmount;
        @AuraEnabled public String borrowerName;
        @AuraEnabled public String legalDisclaimer;
        @AuraEnabled public String commitmentPeriod;
        @AuraEnabled public List<String> errorMessages;
        @AuraEnabled public Pricing_Run__c run;
    }

    // ─── Get existing workspace (unchanged) ─────────────────────────────

    @AuraEnabled(cacheable=true)
    public static PricingWorkspaceDTO getWorkspace(Id opportunityId) {
        PricingWorkspaceDTO dto = new PricingWorkspaceDTO();
        dto.options = new List<Pricing_Option__c>();
        dto.invalidOptions = new List<Pricing_Option__c>();

        // Derive the effective scenario defaults once — Opp first, Lead
        // fallback. The LWC uses these to pre-populate its form fields on
        // mount, so the LO sees the values they're already tracking on the
        // Lead without having to re-type them.
        try {
            Opportunity oppForDefaults = [
                SELECT Id, Loan_Program__c, Occupancy__c, Property_Type__c
                FROM Opportunity
                WHERE Id = :opportunityId
                LIMIT 1
            ];

            // Always fetch the converted Lead once for downstream derivation.
            Lead convertedLead = getConvertedLead(opportunityId);

            // Loan Program: Opp → Lead.Loan_Type__c
            if (String.isNotBlank(oppForDefaults.Loan_Program__c)) {
                dto.effectiveLoanProgram = oppForDefaults.Loan_Program__c;
            } else if (convertedLead != null && String.isNotBlank(convertedLead.Loan_Type__c)) {
                dto.effectiveLoanProgram = convertedLead.Loan_Type__c;
            }

            // Occupancy: Opp → (Lead doesn't have a direct field; fall back
            // to null unless we pull from Opp). Opp.Occupancy__c is the
            // source of truth for converted Leads because the Lead →
            // Opportunity conversion mapping typically copies occupancy.
            if (String.isNotBlank(oppForDefaults.Occupancy__c)) {
                dto.effectiveOccupancy = oppForDefaults.Occupancy__c;
            }

            // Property Type: Opp → Lead.Property_Type__c. The Lead field
            // is already queried in getConvertedLead for buildUwmScenario,
            // so we just reference it here.
            if (String.isNotBlank(oppForDefaults.Property_Type__c)) {
                dto.effectivePropertyType = oppForDefaults.Property_Type__c;
            } else if (convertedLead != null && String.isNotBlank(convertedLead.Property_Type__c)) {
                dto.effectivePropertyType = convertedLead.Property_Type__c;
            }

            // Appraised Value: Lead.Appraised_Value__c, falling back to
            // Lead.Property_Value__c. No Opp-level field exists for this
            // today, so the Lead is the only source.
            if (convertedLead != null) {
                if (convertedLead.Appraised_Value__c != null) {
                    dto.effectiveAppraisedValue = convertedLead.Appraised_Value__c;
                } else if (convertedLead.Property_Value__c != null) {
                    dto.effectiveAppraisedValue = convertedLead.Property_Value__c;
                }
            }
        } catch (Exception e) {
            // Non-fatal — if the Opp lookup or Lead query fails we just
            // leave effective* null and the LWC falls back to its normal
            // @wire(getRecord) binding.
            dto.effectiveLoanProgram = null;
            dto.effectiveOccupancy = null;
            dto.effectivePropertyType = null;
            dto.effectiveAppraisedValue = null;
        }

        List<Pricing_Run__c> runs = [
            SELECT Id, Opportunity__c, Quote_Timestamp__c, Status__c, Selected_Option__c, UWM_Quote_Id__c
            FROM Pricing_Run__c
            WHERE Opportunity__c = :opportunityId
            ORDER BY Quote_Timestamp__c DESC NULLS LAST, CreatedDate DESC
            LIMIT 1
        ];
        if (runs.isEmpty()) return dto;

        dto.run = runs[0];

        // Pull every option for this run in one SOQL — valid AND invalid —
        // then split locally. This keeps us at 1 SOQL instead of 2 even
        // though the two lists are rendered in separate LWC sections.
        List<Pricing_Option__c> all = [
            SELECT Id, Pricing_Run__c, Program_Name__c, Interest_Rate__c, Points__c,
                   Monthly_Payment__c, APR__c, Is_Best__c, Is_Valid__c, Invalid_Reasons__c,
                   Origination_Fee_Percent__c, Product_Highlights__c, Adjustments_JSON__c
            FROM Pricing_Option__c
            WHERE Pricing_Run__c = :dto.run.Id
            ORDER BY Is_Valid__c DESC NULLS LAST, Interest_Rate__c ASC NULLS LAST, Points__c ASC NULLS LAST
        ];

        for (Pricing_Option__c o : all) {
            // Treat missing Is_Valid__c as true so historical rows from
            // before this field existed don't silently vanish from the UI.
            if (o.Is_Valid__c == false) {
                dto.invalidOptions.add(o);
            } else {
                dto.options.add(o);
            }
        }

        if (dto.run.Selected_Option__c != null) {
            for (Pricing_Option__c o : dto.options) {
                if (o.Id == dto.run.Selected_Option__c) {
                    dto.bestOption = o;
                    break;
                }
            }
        }
        if (dto.bestOption == null && !dto.options.isEmpty()) dto.bestOption = dto.options[0];

        return dto;
    }

    // ─── Create pricing scenario via UWM API ────────────────────────────
    // POST /pricing/quotes  (proxied from: POST /instantpricequote/v1/pricequote)
    // Request: {brokerAlias, loanOfficer, loanAmount, loanTypeIds[], salesPrice, appraisedValue,
    //           purposeTypeId, firstTimeHomeBuyer, propertyTypeId, occupancyTypeId,
    //           propertyZipCode, creditScore, monthlyIncome, borrowerName, ...}
    // Response: {loanAmount, validQuoteItems[], invalidQuoteItems[], errorMessages[],
    //            borrowerName, legalDisclaimer, obfuscatedScenarioId, brokerage{}, loanOfficer{},
    //            quotedDate, effectiveDate, commitmentPeriod}

    @AuraEnabled
    public static QuoteResponse requestQuote(Id opportunityId, Map<String, Object> scenarioParams) {
        QuoteResponse resp = new QuoteResponse();
        resp.errorMessages = new List<String>();

        if (opportunityId == null) {
            throw new AuraHandledException('Missing opportunityId');
        }

        // Build the full UWM scenario from Opp + converted Lead. Any LWC form
        // overrides in scenarioParams take precedence over what we look up.
        // CRITICAL: all SOQL/data assembly must happen BEFORE the callout AND
        // BEFORE any DML — Salesforce rejects callouts after DML in the same
        // transaction. The Pricing_Run__c insert is deferred until after the
        // UWM response returns (see below).
        Boolean isHeloc = isHelocScenario(scenarioParams);
        Map<String, Object> scenario;
        String action;
        try {
            if (isHeloc) {
                scenario = buildHelocScenario(opportunityId, scenarioParams);
                action = 'heloc-pricequote';
            } else {
                scenario = buildUwmScenario(opportunityId, scenarioParams);
                action = 'pricequote';
            }
        } catch (Exception e) {
            resp.ok = false;
            resp.message = 'Failed to build pricing scenario: ' + e.getMessage();
            return resp;
        }

        // The pricing-orchestrator Lambda dispatches on body.action and expects
        // the UWM scenario body inside body.scenario.
        String wrappedBody = JSON.serialize(new Map<String, Object>{
            'action'   => action,
            'scenario' => scenario
        });

        // POST to Lambda/API Gateway. NOTHING above this line may DML.
        UWMApiService.ApiResult api = UWMApiService.postJson('/pricing/quotes', wrappedBody);
        resp.rawResponse = api.body;

        // From here on, the callout is done — DML is allowed.
        Pricing_Run__c run = new Pricing_Run__c();
        run.Opportunity__c     = opportunityId;
        run.Quote_Timestamp__c = System.now();
        run.Scenario_JSON__c   = JSON.serialize(scenario);

        if (api.statusCode == null || api.statusCode < 200 || api.statusCode >= 300) {
            run.Status__c = 'Failed';
            insert run;
            resp.ok = false;
            resp.run = run;
            resp.message = api.error != null
                ? api.error
                : 'Pricing request failed (HTTP ' + api.statusCode + ')';
            return resp;
        }

        Map<String, Object> body = parseBody(api.body);

        // UWM may return HTTP 200 with errorMessages — treat as a failed quote.
        List<Object> errMsgs = body.containsKey('errorMessages') && body.get('errorMessages') instanceof List<Object>
            ? (List<Object>) body.get('errorMessages')
            : new List<Object>();

        if (!errMsgs.isEmpty() && errMsgs[0] != null) {
            for (Object msg : errMsgs) {
                if (msg != null) resp.errorMessages.add(String.valueOf(msg));
            }
            run.Status__c = 'Failed';
            insert run;
            resp.ok = false;
            resp.message = String.join(resp.errorMessages, '; ');
            resp.run = run;
            return resp;
        }

        resp.ok = true;
        resp.loanAmount      = getDecimal(body, 'loanAmount');
        resp.borrowerName    = getStr(body, 'borrowerName');
        resp.legalDisclaimer = getStr(body, 'legalDisclaimer');
        resp.commitmentPeriod = getStr(body, 'commitmentPeriod');

        Integer scenarioId = getInt(body, 'obfuscatedScenarioId');
        resp.scenarioId = scenarioId;
        run.UWM_Quote_Id__c = scenarioId != null ? String.valueOf(scenarioId) : null;
        run.Status__c = 'Received';
        insert run;

        // Parse validQuoteItems into Pricing_Option__c records.
        //
        // UWM returns one validQuoteItem per PRODUCT (e.g. "Conv Elite 30yr"),
        // and each product carries MULTIPLE quotePricePoints — each price
        // point is a different rate/points tradeoff (5.99% @ 1pt, 6.25% @ 0.5pt,
        // 6.5% @ 0pt, etc.). The LO wants to see every combo, so we flatten:
        // one Pricing_Option__c per (product, pricePoint).
        List<Object> validItems = body.containsKey('validQuoteItems') && body.get('validQuoteItems') instanceof List<Object>
            ? (List<Object>) body.get('validQuoteItems')
            : new List<Object>();

        List<Pricing_Option__c> opts = new List<Pricing_Option__c>();
        Decimal bestPayment = null;
        Integer bestIdx = 0;
        // UWM-flagged best takes precedence over our lowest-payment heuristic
        // because UWM's isBestQuotePricePoint is computed with context we
        // don't have (points, fees, rate tradeoffs). If no price point sets
        // the flag we fall back to lowest payment.
        Integer uwmBestIdx = -1;

        for (Integer i = 0; i < validItems.size(); i++) {
            Map<String, Object> item = (Map<String, Object>) validItems[i];
            // Pricing_Option__c.Program_Name__c is Text(30); UWM product names
            // can exceed that (e.g. "Conventional Elite 30 Year Fixed" = 33).
            String programName = getStr(item, 'mortgageProductName');
            if (programName != null && programName.length() > 30) {
                programName = programName.substring(0, 30);
            }
            Decimal productTargetRate = getTargetRate(item);

            // Extract productHighlights (product-level badges UWM shows in
            // EASE Hub, e.g. "Virtual Close Eligible", "TRAC+ Available").
            // Stored as a pipe-separated string on Product_Highlights__c so
            // the LWC can split and render them without a child object.
            String highlightsStr = '';
            if (item.containsKey('productHighlights') && item.get('productHighlights') instanceof List<Object>) {
                List<String> hParts = new List<String>();
                for (Object h : (List<Object>) item.get('productHighlights')) {
                    if (h instanceof Map<String, Object>) {
                        String txt = getStr((Map<String, Object>) h, 'highlight');
                        if (String.isNotBlank(txt)) hParts.add(txt);
                    }
                }
                if (!hParts.isEmpty()) highlightsStr = String.join(hParts, '|');
            }

            List<Object> pricePoints = item.containsKey('quotePricePoints')
                && item.get('quotePricePoints') instanceof List<Object>
                ? (List<Object>) item.get('quotePricePoints')
                : new List<Object>();

            if (pricePoints.isEmpty()) {
                // Product with no price points — still emit a row so the LO
                // sees it in the table.
                Pricing_Option__c opt = new Pricing_Option__c();
                opt.Pricing_Run__c = run.Id;
                opt.Program_Name__c = programName;
                opt.Interest_Rate__c = productTargetRate;
                opt.Is_Best__c = false;
                opt.Product_Highlights__c = highlightsStr;
                opts.add(opt);
                continue;
            }

            for (Object ppRaw : pricePoints) {
                if (!(ppRaw instanceof Map<String, Object>)) continue;
                Map<String, Object> pp = (Map<String, Object>) ppRaw;

                Pricing_Option__c opt = new Pricing_Option__c();
                opt.Pricing_Run__c = run.Id;
                opt.Program_Name__c = programName;
                // UWM's per-quotePricePoint field semantics (confirmed via
                // live response inspection):
                //   annualPercentageRate → the actual NOTE rate at this price
                //                          point (despite the misleading name).
                //                          varies from ~4.75 to ~7% in 0.125 steps.
                //   rate (sometimes)     → same as above on newer response shapes.
                //   The product-level targetRate is a constant input, NOT the
                //   note rate of any individual price point.
                Decimal noteRate = decimalOrNull(pp.get('annualPercentageRate'));
                if (noteRate == null) noteRate = decimalOrNull(pp.get('rate'));
                if (noteRate == null) noteRate = decimalOrNull(pp.get('targetRate'));
                opt.Interest_Rate__c = noteRate != null ? noteRate : productTargetRate;
                // APR is not directly returned per price point — leave blank
                // rather than displaying a misleading duplicate of the note rate.
                opt.APR__c = decimalOrNull(pp.get('apr'));

                Object mpObj = pp.get('monthlyPayment');
                if (mpObj instanceof Map<String, Object>) {
                    opt.Monthly_Payment__c = decimalOrNull(((Map<String, Object>) mpObj).get('value'));
                }
                // Points = finalPrice.percent per the UWM Public API Instant
                // Price Quote V6 spec (page 37). That's the "final price" in
                // UWM's pricing response — expressed as a percent of the loan
                // amount, which is the points-equivalent the LO reads off the
                // table. The spec response does NOT have a top-level
                // `discountPoints` field despite what older response-inspection
                // notes suggested. We still fall back to `discountPoints` /
                // `points` for legacy response shapes before giving up and
                // showing null, but the V6 primary is finalPrice.percent.
                Decimal pointsVal = null;
                Object fpObj = pp.get('finalPrice');
                if (fpObj instanceof Map<String, Object>) {
                    pointsVal = decimalOrNull(((Map<String, Object>) fpObj).get('percent'));
                }
                if (pointsVal == null) pointsVal = decimalOrNull(pp.get('discountPoints'));
                if (pointsVal == null) pointsVal = decimalOrNull(pp.get('points'));
                opt.Points__c = pointsVal;

                // Phase 8: serialize the adjustments[] array (LLPA breakdown)
                // to JSON so the LWC can render a per-row sub-table. Only
                // items with display:true are stored — UWM sets display:false
                // on internal computation rows that aren't meant for the LO.
                // Stored as a JSON string rather than a child object to keep
                // the data model simple (these are display-only, never filtered
                // or aggregated outside the LWC).
                if (pp.containsKey('adjustments') && pp.get('adjustments') instanceof List<Object>) {
                    List<Object> adjRaw = (List<Object>) pp.get('adjustments');
                    List<Map<String, Object>> adjFiltered = new List<Map<String, Object>>();
                    for (Object adjItem : adjRaw) {
                        if (!(adjItem instanceof Map<String, Object>)) continue;
                        Map<String, Object> adj = (Map<String, Object>) adjItem;
                        // Skip rows UWM flagged as hidden.
                        if (adj.get('display') == false) continue;
                        Map<String, Object> row = new Map<String, Object>();
                        row.put('label',   adj.containsKey('label')   ? adj.get('label')   : '');
                        row.put('percent', adj.containsKey('percent')  ? adj.get('percent') : null);
                        row.put('amount',  adj.containsKey('amount')   ? adj.get('amount')  : null);
                        adjFiltered.add(row);
                    }
                    if (!adjFiltered.isEmpty()) {
                        opt.Adjustments_JSON__c = JSON.serialize(adjFiltered);
                    }
                }

                // Origination fee as its own column — matches UWM EASE
                // Hub which renders Base Price / Points / Origination Fee
                // as separate columns rather than conflating them.
                Object ofObj = pp.get('originationFee');
                if (ofObj instanceof Map<String, Object>) {
                    opt.Origination_Fee_Percent__c = decimalOrNull(((Map<String, Object>) ofObj).get('percent'));
                }

                // Track UWM's own best-pricepoint flag so we can use it
                // instead of the old lowest-monthly-payment heuristic.
                // UWM's isBestQuotePricePoint is computed from their internal
                // rate/cost tradeoff logic which takes into account points,
                // fees, and rate differentials the LO can't see.
                Boolean isUwmBest = pp.get('isBestQuotePricePoint') == true;
                opt.Is_Best__c = false;
                opt.Product_Highlights__c = highlightsStr;
                opts.add(opt);

                // Prefer UWM's own best flag when set.
                if (isUwmBest && uwmBestIdx == -1) {
                    uwmBestIdx = opts.size() - 1;
                }
                // Fallback heuristic: lowest monthly payment.
                if (opt.Monthly_Payment__c != null
                    && (bestPayment == null || opt.Monthly_Payment__c < bestPayment)) {
                    bestPayment = opt.Monthly_Payment__c;
                    bestIdx = opts.size() - 1;
                }
            }
        }

        // If UWM flagged a best price point, use its index; otherwise keep
        // the fallback (lowest monthly payment) bestIdx.
        if (uwmBestIdx != -1) {
            bestIdx = uwmBestIdx;
        }

        // ── Parse invalidQuoteItems ────────────────────────────────────
        // UWM returns a separate array of products it rejected for this
        // scenario along with the reasons why. The LO walkthrough flagged
        // that we weren't surfacing these at all — we were dropping half
        // the data UWM sends us. Capture them as Pricing_Option__c rows
        // with Is_Valid__c=false so the LWC can render a "rejected
        // products" section showing program name + reasons. This is the
        // same pattern EASE Hub uses (the "Hide Invalid Products" toggle).
        List<Object> invalidItems = body.containsKey('invalidQuoteItems') && body.get('invalidQuoteItems') instanceof List<Object>
            ? (List<Object>) body.get('invalidQuoteItems')
            : new List<Object>();

        Integer invalidCount = 0;
        for (Object invRaw : invalidItems) {
            if (!(invRaw instanceof Map<String, Object>)) continue;
            Map<String, Object> invItem = (Map<String, Object>) invRaw;

            String programName = getStr(invItem, 'mortgageProductName');
            if (programName != null && programName.length() > 30) {
                programName = programName.substring(0, 30);
            }

            // UWM V6 spec (page 38): the item-level `invalidReasons` array is
            // typically EMPTY. The actual rejection reasons live under
            // `failures[].reasons[]` — a nested array-of-objects where each
            // object has its own reasons list. We flatten everything into
            // one list for display. We also still read the top-level
            // `invalidReasons` / `reasons` / `ineligibilityReasons` as
            // fallbacks in case UWM ever changes the shape.
            List<String> parts = new List<String>();

            // Primary V6 path: failures[].reasons[]
            if (invItem.containsKey('failures') && invItem.get('failures') instanceof List<Object>) {
                for (Object fRaw : (List<Object>) invItem.get('failures')) {
                    if (!(fRaw instanceof Map<String, Object>)) continue;
                    Map<String, Object> f = (Map<String, Object>) fRaw;
                    if (f.containsKey('reasons') && f.get('reasons') instanceof List<Object>) {
                        for (Object r : (List<Object>) f.get('reasons')) {
                            if (r != null) parts.add(String.valueOf(r));
                        }
                    }
                }
            }

            // Fallback: top-level `invalidReasons` (often empty in V6 but
            // historically this was where the reasons lived).
            if (parts.isEmpty() && invItem.containsKey('invalidReasons') && invItem.get('invalidReasons') instanceof List<Object>) {
                for (Object r : (List<Object>) invItem.get('invalidReasons')) {
                    if (r != null) parts.add(String.valueOf(r));
                }
            }
            // Other fallbacks for adjacent/legacy shapes.
            if (parts.isEmpty() && invItem.containsKey('reasons') && invItem.get('reasons') instanceof List<Object>) {
                for (Object r : (List<Object>) invItem.get('reasons')) {
                    if (r != null) parts.add(String.valueOf(r));
                }
            }
            if (parts.isEmpty() && invItem.containsKey('ineligibilityReasons') && invItem.get('ineligibilityReasons') instanceof List<Object>) {
                for (Object r : (List<Object>) invItem.get('ineligibilityReasons')) {
                    if (r != null) parts.add(String.valueOf(r));
                }
            }

            String reasonText = String.join(parts, '\n');
            // Long Text Area on Pricing_Option__c.Invalid_Reasons__c is 32K
            // max — truncate defensively to avoid the rare "reasons list
            // too long" edge case on products with many stacked rejections.
            if (reasonText.length() > 32000) {
                reasonText = reasonText.substring(0, 32000);
            }

            Pricing_Option__c inv = new Pricing_Option__c();
            inv.Pricing_Run__c = run.Id;
            inv.Program_Name__c = programName;
            inv.Is_Valid__c = false;
            inv.Invalid_Reasons__c = reasonText;
            inv.Is_Best__c = false;
            opts.add(inv);
            invalidCount++;
        }

        if (!opts.isEmpty()) {
            // Only mark a best row if there were any VALID options — an
            // all-invalid run has no "best." bestIdx defaulted to 0 which
            // would otherwise incorrectly mark the first invalid row.
            Integer validCount = opts.size() - invalidCount;
            if (validCount > 0) {
                opts[bestIdx].Is_Best__c = true;
            }
            insert opts;
            if (validCount > 0) {
                run.Selected_Option__c = opts[bestIdx].Id;
                update run;
            }
        }

        resp.run = run;
        resp.message = invalidCount > 0
            ? 'Pricing quote received with ' + (opts.size() - invalidCount) + ' valid and ' + invalidCount + ' rejected options.'
            : 'Pricing quote received with ' + opts.size() + ' rate options.';
        return resp;
    }

    /** Null-safe Decimal coercion for response Map values. */
    private static Decimal decimalOrNull(Object val) {
        if (val == null) return null;
        try { return Decimal.valueOf(String.valueOf(val)); } catch (Exception e) { return null; }
    }

    /**
     * Build the full UWM Instant Price Quote scenario payload from Opportunity
     * and converted Lead data. Per-lead overrides on the LWC form (passed in
     * `overrides`) take precedence over field-derived values, so a user can
     * tweak the loan amount or FICO before clicking without losing the rest
     * of the data the system already knows.
     */
    private static Map<String, Object> buildUwmScenario(Id opportunityId, Map<String, Object> overrides) {
        Opportunity opp = [
            SELECT Id, AccountId, Account.Name, Loan_Amount__c, Loan_Program__c,
                   Property_Type__c, FICO_Score__c, LTV__c, Occupancy__c
            FROM Opportunity
            WHERE Id = :opportunityId
            LIMIT 1
        ];

        Lead convertedLead = getConvertedLead(opportunityId);

        // ── brokerAlias / loanOfficer (broker shop identity) ──────────────
        // Matches the loan-import flow which already authenticates as this
        // shop with UWM. Uses the running user's email so multi-LO orgs
        // attribute the quote to the right LO automatically.
        String brokerAlias = NEXA_BROKER_ALIAS;
        String loanOfficerEmail = UserInfo.getUserEmail();
        if (String.isBlank(loanOfficerEmail)) {
            loanOfficerEmail = NEXA_LO_USERNAME;
        }

        // ── loanAmount: Opp first, then Lead.New_Loan_Amount__c, then Loan_Amount__c
        Decimal loanAmount = opp.Loan_Amount__c;
        if ((loanAmount == null || loanAmount <= 0) && convertedLead != null) {
            loanAmount = convertedLead.New_Loan_Amount__c;
            if (loanAmount == null || loanAmount <= 0) loanAmount = convertedLead.Loan_Amount__c;
        }

        // ── loanTypeIds: Phase 4B multi-select — the LWC now sends a
        // `loanPrograms` array (e.g. ['Conventional','FHA','VA']).
        // Build loanTypeIds from the array when present; fall back to
        // the single loanProgram override → Opp field → Lead chain.
        // Constraint per V6 spec: when purposeTypeId is 3 (Refi), only
        // one loanTypeId is allowed — Apex enforces this here.
        List<String> loanTypeIds = new List<String>();

        if (overrides != null && overrides.containsKey('loanPrograms')
            && overrides.get('loanPrograms') instanceof List<Object>) {
            List<Object> programsRaw = (List<Object>) overrides.get('loanPrograms');
            for (Object p : programsRaw) {
                if (p == null) continue;
                String programName = String.valueOf(p);
                String tid = LOAN_TYPE_TO_UWM.containsKey(programName)
                    ? LOAN_TYPE_TO_UWM.get(programName)
                    : '0';
                if (!loanTypeIds.contains(tid)) loanTypeIds.add(tid);
            }
            // Refi constraint per V6 spec: max 1 loanTypeId when
            // transactionType is refinance. Check override directly since
            // purposeTypeId is derived later in this method.
            Boolean isRefi = overrides != null
                && overrides.containsKey('transactionType')
                && 'refinance'.equalsIgnoreCase(String.valueOf(overrides.get('transactionType')));
            if (isRefi && loanTypeIds.size() > 1) {
                loanTypeIds = new List<String>{ loanTypeIds[0] };
            }
        }

        // Fallback: single loanProgram override or Opp / Lead field
        if (loanTypeIds.isEmpty()) {
            String loanProgram = null;
            if (overrides != null && overrides.containsKey('loanProgram') && overrides.get('loanProgram') != null) {
                loanProgram = String.valueOf(overrides.get('loanProgram'));
            }
            if (String.isBlank(loanProgram)) loanProgram = opp.Loan_Program__c;
            if (String.isBlank(loanProgram) && convertedLead != null) {
                loanProgram = convertedLead.Loan_Type__c;
            }
            String loanTypeId = LOAN_TYPE_TO_UWM.containsKey(loanProgram)
                ? LOAN_TYPE_TO_UWM.get(loanProgram)
                : '0';
            loanTypeIds.add(loanTypeId);
        }

        // Keep a single loanTypeId reference for downstream defaulting logic
        // (refinancePurposeId defaults, mortgageInsuranceType, etc.).
        String loanTypeId = loanTypeIds[0];

        // ── propertyTypeId: Opp first, then Lead
        String propertyType = opp.Property_Type__c;
        if (String.isBlank(propertyType) && convertedLead != null) {
            propertyType = convertedLead.Property_Type__c;
        }
        String propertyTypeId = PROPERTY_TYPE_TO_UWM.containsKey(propertyType)
            ? PROPERTY_TYPE_TO_UWM.get(propertyType)
            : '22';

        // ── occupancyTypeId: Opp first, then Lead.Property_Use__c
        String occupancy = opp.Occupancy__c;
        if (String.isBlank(occupancy) && convertedLead != null
                && String.isNotBlank(convertedLead.Property_Use__c)) {
            occupancy = convertedLead.Property_Use__c;
        }
        String occupancyTypeId = OCCUPANCY_TO_UWM.containsKey(occupancy)
            ? OCCUPANCY_TO_UWM.get(occupancy)
            : '1';

        // ── purposeTypeId: LWC override (transactionType) wins, then
        // Lead.Loan_Req_Type__c string-match derivation as fallback.
        // UWM IDs: 1=Purchase, 3=Refinance 1st Mortgage, 6=Construction
        // Purchase, 12=Construction Refinance.
        //
        // Phase 3 addition: the LWC now has an explicit transactionType
        // picklist (Purchase / Refinance) that the LO sets directly. That
        // takes precedence over the Lead string match, which was a best-
        // effort heuristic that can misclassify when the Lead's Loan_Req
        // field is stale, blank, or has unusual phrasing.
        String purposeTypeId = '1';
        if (overrides != null && overrides.containsKey('transactionType') && overrides.get('transactionType') != null) {
            String txType = String.valueOf(overrides.get('transactionType')).toLowerCase();
            if (txType == 'refinance') {
                purposeTypeId = '3';
            } else if (txType == 'purchase') {
                purposeTypeId = '1';
            }
            // (Construction variants will be added when the LWC surfaces
            // them as explicit transactionType values in Phase 4.)
        } else if (convertedLead != null && String.isNotBlank(convertedLead.Loan_Req_Type__c)) {
            String lrt = convertedLead.Loan_Req_Type__c.toLowerCase();
            if (lrt.contains('refi') || lrt.contains('rate') || lrt.contains('cash')) {
                purposeTypeId = '3';
            } else if (lrt.contains('construction')) {
                purposeTypeId = '6';
            }
        }

        // ── propertyZipCode: Subject Property compound address first,
        // then standard Lead PostalCode as fallback (covers Leads created
        // via the standard New Lead form where only std address is filled).
        String propertyZipCode = '';
        if (convertedLead != null) {
            if (String.isNotBlank(convertedLead.Subject_Property_Address__PostalCode__s)) {
                propertyZipCode = convertedLead.Subject_Property_Address__PostalCode__s;
            } else if (String.isNotBlank(convertedLead.PostalCode)) {
                propertyZipCode = convertedLead.PostalCode;
            }
        }

        // ── creditScore: Opp first, then Lead.Credit_Score__c, with a sane
        // fallback so quotes still return when no FICO is on file. UWM rejects
        // creditScore < 300 or > 850; we anchor missing data to 700 which is
        // the median qualifying score (won't skew product eligibility either way).
        Integer creditScore = null;
        if (opp.FICO_Score__c != null && opp.FICO_Score__c > 0) creditScore = opp.FICO_Score__c.intValue();
        if (creditScore == null && convertedLead != null && convertedLead.Credit_Score__c != null && convertedLead.Credit_Score__c > 0) {
            creditScore = convertedLead.Credit_Score__c.intValue();
        }
        if (creditScore == null || creditScore < 300 || creditScore > 850) creditScore = 700;

        // ── monthlyIncome: Lead.Employment_Income__c is annual (no "Monthly"
        // suffix unlike Other_Income_Monthly__c), so we divide by 12 then add
        // any explicitly monthly add-ons. UWM requires ≥1; when nothing is on
        // file we estimate as loanAmount/50 (borrowers typically earn ~1/50th
        // of their loan amount monthly — gives a defensible non-zero income
        // that produces realistic pricing for test loans).
        Decimal monthlyIncome = 0;
        if (convertedLead != null) {
            if (convertedLead.Employment_Income__c != null) {
                monthlyIncome = convertedLead.Employment_Income__c / 12;
            }
            if (convertedLead.Other_Income_Monthly__c != null) {
                monthlyIncome += convertedLead.Other_Income_Monthly__c;
            }
        }
        if (monthlyIncome <= 0 && loanAmount != null && loanAmount > 0) {
            monthlyIncome = (loanAmount / 50).setScale(0);
        }
        if (monthlyIncome < 1) monthlyIncome = 1;

        // ── borrowerName: prefer Lead.FirstName + LastName (the actual person)
        // over Account.Name (which the loan-import flow sets to the Nexa branch
        // code "AZ554L" — that's a company-shop identifier, not a person name).
        // Falls back to an opportunity-derived placeholder if both are missing.
        String borrowerName = '';
        if (convertedLead != null) {
            String fn = convertedLead.FirstName != null ? convertedLead.FirstName : '';
            String ln = convertedLead.LastName  != null ? convertedLead.LastName  : '';
            borrowerName = (fn + ' ' + ln).trim();
        }
        if (String.isBlank(borrowerName)
            && opp.AccountId != null && opp.Account != null
            && String.isNotBlank(opp.Account.Name)) {
            borrowerName = opp.Account.Name;
        }
        if (String.isBlank(borrowerName)) {
            borrowerName = 'Borrower ' + String.valueOf(opportunityId).substring(0, 6);
        }

        // ── salesPrice / appraisedValue: prefer real Lead fields, fall back
        // to LTV math, then sanity-check that the values make sense relative
        // to the loan amount. If appraisedValue is less than loanAmount the
        // LTV would exceed 100% and UWM will reject the quote — most often
        // that means the Lead has stale data, so we discard it and recompute.
        Decimal salesPrice = null;
        Decimal appraisedValue = null;
        if (convertedLead != null) {
            // Lead.Purchase_Price__c is a string in this org (legacy field type).
            if (String.isNotBlank(convertedLead.Purchase_Price__c)) {
                try {
                    salesPrice = Decimal.valueOf(convertedLead.Purchase_Price__c.replaceAll('[^0-9.]', ''));
                } catch (Exception ignore) {}
            }
            if (convertedLead.Appraised_Value__c != null) {
                appraisedValue = convertedLead.Appraised_Value__c;
            } else if (convertedLead.Property_Value__c != null) {
                appraisedValue = convertedLead.Property_Value__c;
            }
        }
        // Compute the LTV-derived target so we have a sensible baseline.
        Decimal ltvFraction = (opp.LTV__c != null && opp.LTV__c > 0) ? (opp.LTV__c / 100) : 0.8;
        Decimal ltvDerivedPrice = (loanAmount != null && loanAmount > 0)
            ? (loanAmount / ltvFraction).setScale(0)
            : null;
        // Replace stale Lead data with the LTV-derived value when it would
        // produce an impossible LTV.
        if (salesPrice == null || salesPrice <= 0 || (loanAmount != null && salesPrice < loanAmount)) {
            salesPrice = ltvDerivedPrice;
        }
        if (appraisedValue == null || appraisedValue <= 0 || (loanAmount != null && appraisedValue < loanAmount)) {
            appraisedValue = salesPrice;
        }

        // Phase 3: LWC overrides for purchasePrice + appraisedValue take
        // precedence over everything above. The LO just typed these into
        // the form — respect them even if the derivation chain above came
        // up with different values from Lead data. The override-first
        // semantics mirror the loanProgram and loanAmount overrides.
        if (overrides != null && overrides.containsKey('purchasePrice') && overrides.get('purchasePrice') != null) {
            Decimal ppOverride = decimalOrNull(overrides.get('purchasePrice'));
            if (ppOverride != null && ppOverride > 0) {
                salesPrice = ppOverride;
            }
        }
        if (overrides != null && overrides.containsKey('appraisedValue') && overrides.get('appraisedValue') != null) {
            Decimal avOverride = decimalOrNull(overrides.get('appraisedValue'));
            if (avOverride != null && avOverride > 0) {
                appraisedValue = avOverride;
            }
        }
        // Consistency guard: if the overridden salesPrice is below the
        // loan amount (impossible LTV), use appraisedValue as fallback
        // rather than failing. This handles the edge case where the LO
        // typo'd the purchase price.
        if (loanAmount != null && loanAmount > 0) {
            if (salesPrice == null || salesPrice < loanAmount) {
                salesPrice = appraisedValue != null && appraisedValue >= loanAmount ? appraisedValue : loanAmount;
            }
            if (appraisedValue == null || appraisedValue < loanAmount) {
                appraisedValue = salesPrice;
            }
        }

        // ── payoffAmount (V8): required when refinancePurposeId is
        // 'VA Cash Out – Type I' or 'VA Cash Out – Type II'. Minimum ≥ 0.
        // Flows from LWC override; not derived from Lead/Opp fields.
        // Handled explicitly (not via generic merge) to enforce the ≥ 0
        // floor and avoid sending a negative value to UWM.
        Decimal payoffAmount = null;
        if (overrides != null && overrides.containsKey('payoffAmount') && overrides.get('payoffAmount') != null) {
            payoffAmount = decimalOrNull(overrides.get('payoffAmount'));
            if (payoffAmount != null && payoffAmount < 0) payoffAmount = null;
        }

        // ── firstTimeHomeBuyer: LWC override wins, default false.
        Boolean firstTimeHomeBuyer = false;
        if (overrides != null && overrides.containsKey('firstTimeHomeBuyer')) {
            Object ftbVal = overrides.get('firstTimeHomeBuyer');
            if (ftbVal != null) {
                firstTimeHomeBuyer = ftbVal instanceof Boolean
                    ? (Boolean) ftbVal
                    : 'true'.equalsIgnoreCase(String.valueOf(ftbVal));
            }
        }

        // ── Build the scenario map.
        // IMPORTANT: salesPrice is "only applicable if purposeTypeId is 1
        // or 6" per the V6 spec (page 31). Sending it on refinance
        // scenarios caused UWM to reject with a generic "Refinance Purpose
        // is required" error even when refinancePurposeId was explicitly
        // set, because UWM's validator treats the extra field as a
        // protocol mismatch. Omitting salesPrice for refinance aligns
        // with the spec and fixes the Cash Out walkthrough bug.
        Map<String, Object> scenario = new Map<String, Object>{
            'brokerAlias'        => brokerAlias,
            'loanOfficer'        => loanOfficerEmail,
            'loanAmount'         => loanAmount,
            'loanTypeIds'        => loanTypeIds,
            'appraisedValue'     => appraisedValue,
            'purposeTypeId'      => purposeTypeId,
            'firstTimeHomeBuyer' => firstTimeHomeBuyer,
            'propertyTypeId'     => propertyTypeId,
            'occupancyTypeId'    => occupancyTypeId,
            'propertyZipCode'    => propertyZipCode,
            'creditScore'        => creditScore,
            'monthlyIncome'      => monthlyIncome,
            'borrowerName'       => borrowerName
        };
        // Only include salesPrice for purchase (purposeTypeId 1) or
        // construction purchase (6). Refinance transactions omit it.
        if ('1'.equals(purposeTypeId) || '6'.equals(purposeTypeId)) {
            scenario.put('salesPrice', salesPrice);
        }
        // V8: payoffAmount — only include when present (required for
        // VA Cash Out – Type I / Type II refinancePurposeId values).
        if (payoffAmount != null) {
            scenario.put('payoffAmount', payoffAmount);
        }

        // Apply LWC form overrides (non-null only) so the user's tweaks win.
        // IMPORTANT: the generic merge would otherwise dump LWC-only alias
        // keys (transactionType, loanProgram, purchasePrice, margin) into
        // the outbound scenario map alongside the derived real UWM fields
        // (purposeTypeId, loanTypeIds, salesPrice). UWM's validator rejects
        // scenarios with unknown fields and returns a misleading generic
        // error ("Refinance Purpose is required") that points at the wrong
        // place. The skip set filters these internal aliases out — they're
        // already used above for derivation, don't need to be passed through.
        Set<String> lwcOnlyKeys = new Set<String>{
            'transactionType',
            'loanProgram',
            'purchasePrice',
            'margin',
            'payoffAmount'   // handled explicitly above with >= 0 validation
        };
        if (overrides != null) {
            for (String k : overrides.keySet()) {
                if (lwcOnlyKeys.contains(k)) continue;
                Object v = overrides.get(k);
                if (v != null) scenario.put(k, v);
            }
        }

        // Default refinancePurposeId when the loan is a refinance AND the
        // LO didn't pick a value in the LWC.
        if (('3'.equals(purposeTypeId) || '12'.equals(purposeTypeId))
            && !scenario.containsKey('refinancePurposeId')) {
            String defaultRefiPurpose;
            if (loanTypeId == '2' || loanTypeId == '3') {
                defaultRefiPurpose = 'Rate And Term Reduction \u2013 FHA';
            } else if (loanTypeId == '4' || loanTypeId == '5') {
                defaultRefiPurpose = 'VA Interest Rate Reduction';
            } else {
                defaultRefiPurpose = 'Rate And Term Reduction \u2013 CONV';
            }
            scenario.put('refinancePurposeId', defaultRefiPurpose);
        }

        // UWM confirmed 2026-04-09 (via Phil's reply) that refinancePurposeId
        // accepts the V6 values directly. The previous compat layer that mapped
        // to PascalCase `RefinancePurpose` values was incorrect and caused the
        // "Refinance Purpose is required" error for all refi scenarios.
        // Values now pass through unchanged — no translation needed.

        return scenario;
    }

    // ─── HELOC Detection ──────────────────────────────────────────────────

    /**
     * Detect whether the LO selected HELOC as the loan program.
     * HELOC cannot be multi-selected with mortgage types — it's a
     * completely different UWM API endpoint with its own schema.
     */
    private static Boolean isHelocScenario(Map<String, Object> overrides) {
        if (overrides == null) return false;

        // Check loanPrograms array (Phase 4B multi-select)
        if (overrides.containsKey('loanPrograms')
            && overrides.get('loanPrograms') instanceof List<Object>) {
            List<Object> programs = (List<Object>) overrides.get('loanPrograms');
            return programs.size() == 1
                && 'HELOC'.equalsIgnoreCase(String.valueOf(programs[0]));
        }

        // Fallback: single loanProgram override
        if (overrides.containsKey('loanProgram') && overrides.get('loanProgram') != null) {
            return 'HELOC'.equalsIgnoreCase(String.valueOf(overrides.get('loanProgram')));
        }

        return false;
    }

    // ─── HELOC Scenario Builder ─────────────────────────────────────────

    /**
     * Build a HELOC pricing scenario for UWM's /v1/heloc-price-quotes endpoint.
     *
     * HELOC uses a different request schema from mortgage pricing:
     * - No loanTypeIds or purposeTypeId
     * - Uses firstLienAmount, totalLineAmount, initialDrawAmount
     * - Uses refinancePurposeID (string) and loanTermIds (only 30yr/20yr)
     * - initialDrawAmount must be >= 75% of totalLineAmount (UWM constraint)
     */
    private static Map<String, Object> buildHelocScenario(Id opportunityId, Map<String, Object> overrides) {
        Opportunity opp = [
            SELECT Id, AccountId, Account.Name, Loan_Amount__c, Loan_Program__c,
                   Property_Type__c, FICO_Score__c, LTV__c, Occupancy__c
            FROM Opportunity
            WHERE Id = :opportunityId
            LIMIT 1
        ];

        Lead convertedLead = getConvertedLead(opportunityId);

        // ── Broker identity (same as mortgage) ─────────────────────────
        String brokerAlias = NEXA_BROKER_ALIAS;
        String loanOfficerEmail = UserInfo.getUserEmail();
        if (String.isBlank(loanOfficerEmail)) loanOfficerEmail = NEXA_LO_USERNAME;

        // ── Borrower name (same derivation as mortgage) ────────────────
        String borrowerName = '';
        if (convertedLead != null) {
            String fn = convertedLead.FirstName != null ? convertedLead.FirstName : '';
            String ln = convertedLead.LastName  != null ? convertedLead.LastName  : '';
            borrowerName = (fn + ' ' + ln).trim();
        }
        if (String.isBlank(borrowerName)
            && opp.AccountId != null && opp.Account != null
            && String.isNotBlank(opp.Account.Name)) {
            borrowerName = opp.Account.Name;
        }
        if (String.isBlank(borrowerName)) {
            borrowerName = 'Borrower ' + String.valueOf(opportunityId).substring(0, 6);
        }

        // ── Credit score (same derivation as mortgage) ─────────────────
        Integer creditScore = null;
        if (opp.FICO_Score__c != null && opp.FICO_Score__c > 0) creditScore = opp.FICO_Score__c.intValue();
        if (creditScore == null && convertedLead != null && convertedLead.Credit_Score__c != null && convertedLead.Credit_Score__c > 0) {
            creditScore = convertedLead.Credit_Score__c.intValue();
        }
        if (creditScore == null || creditScore < 300 || creditScore > 850) creditScore = 700;

        // ── Property zip (same derivation as mortgage) ─────────────────
        String propertyZipCode = '';
        if (convertedLead != null) {
            if (String.isNotBlank(convertedLead.Subject_Property_Address__PostalCode__s)) {
                propertyZipCode = convertedLead.Subject_Property_Address__PostalCode__s;
            } else if (String.isNotBlank(convertedLead.PostalCode)) {
                propertyZipCode = convertedLead.PostalCode;
            }
        }

        // ── Property / Occupancy type (same mappings as mortgage) ──────
        String propertyType = opp.Property_Type__c;
        if (String.isBlank(propertyType) && convertedLead != null) {
            propertyType = convertedLead.Property_Type__c;
        }
        String propertyTypeId = PROPERTY_TYPE_TO_UWM.containsKey(propertyType)
            ? PROPERTY_TYPE_TO_UWM.get(propertyType)
            : '22';

        String occupancy = opp.Occupancy__c;
        if (String.isBlank(occupancy) && convertedLead != null
                && String.isNotBlank(convertedLead.Property_Use__c)) {
            occupancy = convertedLead.Property_Use__c;
        }
        String occupancyTypeId = OCCUPANCY_TO_UWM.containsKey(occupancy)
            ? OCCUPANCY_TO_UWM.get(occupancy)
            : '1';

        // ── Appraised value ────────────────────────────────────────────
        Decimal appraisedValue = null;
        if (overrides != null && overrides.containsKey('appraisedValue') && overrides.get('appraisedValue') != null) {
            appraisedValue = decimalOrNull(overrides.get('appraisedValue'));
        }
        if (appraisedValue == null && convertedLead != null) {
            appraisedValue = convertedLead.Appraised_Value__c != null
                ? convertedLead.Appraised_Value__c
                : convertedLead.Property_Value__c;
        }
        if (appraisedValue == null || appraisedValue <= 0) {
            // Fallback: derive from loan amount at 80% LTV
            Decimal la = opp.Loan_Amount__c;
            appraisedValue = (la != null && la > 0) ? (la / 0.8).setScale(0) : 500000;
        }

        // ── HELOC-specific fields (from LWC overrides) ─────────────────
        Decimal firstLienAmount = overrides != null && overrides.containsKey('firstLienAmount')
            ? decimalOrNull(overrides.get('firstLienAmount'))
            : null;
        if (firstLienAmount == null) firstLienAmount = 0;

        Decimal totalLineAmount = overrides != null && overrides.containsKey('totalLineAmount')
            ? decimalOrNull(overrides.get('totalLineAmount'))
            : opp.Loan_Amount__c;
        if (totalLineAmount == null || totalLineAmount <= 0) totalLineAmount = 150000;

        Decimal initialDrawAmount = overrides != null && overrides.containsKey('initialDrawAmount')
            ? decimalOrNull(overrides.get('initialDrawAmount'))
            : null;
        // UWM constraint: initialDrawAmount must be >= 75% of totalLineAmount
        if (initialDrawAmount == null) {
            initialDrawAmount = (totalLineAmount * 0.75).setScale(0);
        }

        // ── Refinance purpose (HELOC-specific string values) ───────────
        String refinancePurposeID = 'Cash Out (Standalone and Piggyback)';
        if (overrides != null && overrides.containsKey('helocRefinancePurpose') && overrides.get('helocRefinancePurpose') != null) {
            refinancePurposeID = String.valueOf(overrides.get('helocRefinancePurpose'));
        }

        // ── Loan terms (HELOC only supports 30yr=4, 20yr=2) ───────────
        List<String> loanTermIds = new List<String>{ '4' };
        if (overrides != null && overrides.containsKey('helocLoanTermIds')
            && overrides.get('helocLoanTermIds') instanceof List<Object>) {
            loanTermIds.clear();
            for (Object t : (List<Object>) overrides.get('helocLoanTermIds')) {
                if (t != null) loanTermIds.add(String.valueOf(t));
            }
        }

        // ── Commitment period ──────────────────────────────────────────
        String commitmentPeriodId = '13'; // default 30-day
        if (overrides != null && overrides.containsKey('commitmentPeriodId') && overrides.get('commitmentPeriodId') != null) {
            commitmentPeriodId = String.valueOf(overrides.get('commitmentPeriodId'));
        }

        // ── Build the HELOC scenario map ───────────────────────────────
        Map<String, Object> scenario = new Map<String, Object>{
            'brokerAlias'        => brokerAlias,
            'loanOfficer'        => loanOfficerEmail,
            'borrowerName'       => borrowerName,
            'creditScore'        => creditScore,
            'propertyZipCode'    => propertyZipCode,
            'propertyTypeID'     => propertyTypeId,
            'occupancyTypeID'    => occupancyTypeId,
            'appraisedValue'     => appraisedValue,
            'firstLienAmount'    => firstLienAmount,
            'totalLineAmount'    => totalLineAmount,
            'initialDrawAmount'  => initialDrawAmount,
            'refinancePurposeID' => refinancePurposeID,
            'loanTermIds'        => loanTermIds,
            'commitmentPeriodId' => commitmentPeriodId,
            'numberOfUnits'      => 2,
            'paPlusTypeId'       => '0',
            'waivableFeeTypeIds' => new List<String>{ '0' },
            '_isHeloc'           => true
        };

        // Apply remaining overrides (skip keys already handled)
        Set<String> helocHandledKeys = new Set<String>{
            'loanProgram', 'loanPrograms', 'transactionType', 'isHeloc',
            'firstLienAmount', 'totalLineAmount', 'initialDrawAmount',
            'helocRefinancePurpose', 'helocLoanTermIds',
            'appraisedValue', 'commitmentPeriodId'
        };
        if (overrides != null) {
            for (String k : overrides.keySet()) {
                if (helocHandledKeys.contains(k)) continue;
                Object v = overrides.get(k);
                if (v != null) scenario.put(k, v);
            }
        }

        return scenario;
    }

    /**
     * Find the Lead that converted into this Opportunity, with all the fields
     * needed for the Pricing scenario build. Returns null if no Lead is linked
     * (e.g. the Opp was created directly without a Lead conversion).
     */
    private static Lead getConvertedLead(Id opportunityId) {
        List<Lead> leads = [
            SELECT Id, FirstName, LastName, PostalCode,
                   Subject_Property_Address__PostalCode__s,
                   Property_Type__c, Property_Use__c,
                   Loan_Type__c, Loan_Req_Type__c,
                   Loan_Amount__c, New_Loan_Amount__c,
                   Credit_Score__c,
                   Employment_Income__c, Other_Income_Monthly__c,
                   Purchase_Price__c, Appraised_Value__c, Property_Value__c
            FROM Lead
            WHERE ConvertedOpportunityId = :opportunityId
              AND IsConverted = true
            LIMIT 1
        ];
        return leads.isEmpty() ? null : leads[0];
    }

    // ─── Get scenario by ID ─────────────────────────────────────────────
    // GET /pricing/quotes/{quoteId}

    @AuraEnabled
    public static QuoteResponse getQuoteById(String quoteId) {
        QuoteResponse resp = new QuoteResponse();
        resp.errorMessages = new List<String>();

        UWMApiService.ApiResult api = UWMApiService.getJson('/pricing/quotes/' + EncodingUtil.urlEncode(quoteId, 'UTF-8'));
        resp.rawResponse = api.body;

        if (api.statusCode != null && api.statusCode >= 200 && api.statusCode < 300) {
            resp.ok = true;
            resp.message = 'Quote retrieved.';
        } else {
            resp.ok = false;
            resp.message = 'Failed to retrieve quote.';
        }

        return resp;
    }

    // ─── Delete scenario ────────────────────────────────────────────────
    // DELETE /pricing/quotes/{quoteId}

    @AuraEnabled
    public static QuoteResponse deleteQuote(Id pricingRunId) {
        QuoteResponse resp = new QuoteResponse();
        resp.errorMessages = new List<String>();

        Pricing_Run__c run = [SELECT Id, UWM_Quote_Id__c FROM Pricing_Run__c WHERE Id = :pricingRunId LIMIT 1];

        if (String.isBlank(run.UWM_Quote_Id__c)) {
            resp.ok = false;
            resp.message = 'No UWM Quote ID on this run.';
            return resp;
        }

        UWMApiService.ApiResult api = UWMApiService.deleteJson('/pricing/quotes/' + EncodingUtil.urlEncode(run.UWM_Quote_Id__c, 'UTF-8'));
        resp.rawResponse = api.body;

        if (api.statusCode != null && api.statusCode >= 200 && api.statusCode < 300) {
            run.Status__c = 'Expired';
            update run;
            resp.ok = true;
            resp.message = 'Quote deleted.';
        } else {
            resp.ok = false;
            resp.message = 'Failed to delete quote.';
        }

        return resp;
    }

    // ─── Phase 9: Float / Lock ───────────────────────────────────────────

    // Lock period IDs per UWM V6 spec (page 35).
    // Used to validate the lockPeriodId sent from the LWC.
    private static final Set<Integer> VALID_LOCK_PERIOD_IDS = new Set<Integer>{
        21, 20, 12, 19, 13, 14, 15, 16, 17, 22, 18, 23, 24
    };

    // Reuse the scenario that was actually sent to UWM for the most recent
    // successful quote. Float/Lock must replay the exact scenario the LO
    // priced — rebuilding from bare Opp fields drops LWC-only overrides
    // (controlYourPrice, mortgageInsuranceType, loanTerms, etc.) that were
    // never persisted to the Opportunity, producing a different scenario that
    // UWM rejects. Scenario_JSON__c is written by requestQuote on every
    // successful quote (line ~248).
    @TestVisible
    private static Map<String, Object> getLastPricedScenario(Id opportunityId) {
        List<Pricing_Run__c> runs = [
            SELECT Scenario_JSON__c FROM Pricing_Run__c
            WHERE Opportunity__c = :opportunityId
            ORDER BY Quote_Timestamp__c DESC NULLS LAST
            LIMIT 1
        ];
        if (runs.isEmpty() || String.isBlank(runs[0].Scenario_JSON__c)) {
            throw new AuraHandledException(
                'No priced scenario found for this opportunity. Run a price quote first.'
            );
        }
        return (Map<String, Object>) JSON.deserializeUntyped(runs[0].Scenario_JSON__c);
    }

    @AuraEnabled
    public static QuoteResponse floatQuote(Id opportunityId) {
        QuoteResponse resp = new QuoteResponse();
        resp.errorMessages = new List<String>();

        try {
            Map<String, Object> scenario = getLastPricedScenario(opportunityId);

            Map<String, Object> requestBody = new Map<String, Object>();
            requestBody.put('action', 'float');
            requestBody.put('scenario', scenario);

            UWMApiService.ApiResult api = UWMApiService.postJson(
                '/pricing/quotes/' + EncodingUtil.urlEncode(String.valueOf(opportunityId), 'UTF-8') + '/float',
                JSON.serialize(requestBody)
            );
            resp.rawResponse = api.body;

            if (api.statusCode != null && api.statusCode >= 200 && api.statusCode < 300) {
                Map<String, Object> parsed = (Map<String, Object>) JSON.deserializeUntyped(api.body);
                String scenarioId = parsed.containsKey('obfuscatedScenarioId')
                    ? String.valueOf(parsed.get('obfuscatedScenarioId'))
                    : null;

                // Update run status and store the UWM scenario reference token.
                Pricing_Run__c run = [
                    SELECT Id FROM Pricing_Run__c
                    WHERE Opportunity__c = :opportunityId
                    ORDER BY Quote_Timestamp__c DESC NULLS LAST LIMIT 1
                ];
                run.Status__c = 'Floated';
                if (String.isNotBlank(scenarioId)) {
                    run.Obfuscated_Scenario_Id__c = scenarioId;
                }
                update run;

                resp.ok = true;
                resp.message = 'Rate floated. UWM Scenario ID: ' + (scenarioId != null ? scenarioId : 'N/A');
            } else {
                resp.ok = false;
                resp.message = 'Float request failed (HTTP ' + api.statusCode + ')';
                if (String.isNotBlank(api.error)) resp.errorMessages.add(api.error);
            }
        } catch (Exception e) {
            resp.ok = false;
            resp.message = e.getMessage();
            resp.errorMessages.add(e.getMessage());
        }
        return resp;
    }

    @AuraEnabled
    public static QuoteResponse lockQuote(Id opportunityId, Integer lockPeriodId) {
        QuoteResponse resp = new QuoteResponse();
        resp.errorMessages = new List<String>();

        if (lockPeriodId == null || !VALID_LOCK_PERIOD_IDS.contains(lockPeriodId)) {
            resp.ok = false;
            resp.message = 'Invalid lock period. Choose a valid lock window.';
            return resp;
        }

        try {
            Map<String, Object> scenario = getLastPricedScenario(opportunityId);

            Map<String, Object> requestBody = new Map<String, Object>();
            requestBody.put('action', 'lock');
            requestBody.put('scenario', scenario);
            requestBody.put('lockPeriodId', lockPeriodId);

            UWMApiService.ApiResult api = UWMApiService.postJson(
                '/pricing/quotes/' + EncodingUtil.urlEncode(String.valueOf(opportunityId), 'UTF-8') + '/lock',
                JSON.serialize(requestBody)
            );
            resp.rawResponse = api.body;

            if (api.statusCode != null && api.statusCode >= 200 && api.statusCode < 300) {
                Map<String, Object> parsed = (Map<String, Object>) JSON.deserializeUntyped(api.body);
                String scenarioId = parsed.containsKey('obfuscatedScenarioId')
                    ? String.valueOf(parsed.get('obfuscatedScenarioId'))
                    : null;
                String commitmentPeriod = parsed.containsKey('commitmentPeriod')
                    ? String.valueOf(parsed.get('commitmentPeriod'))
                    : null;

                Pricing_Run__c run = [
                    SELECT Id FROM Pricing_Run__c
                    WHERE Opportunity__c = :opportunityId
                    ORDER BY Quote_Timestamp__c DESC NULLS LAST LIMIT 1
                ];
                run.Status__c = 'Locked';
                if (String.isNotBlank(scenarioId)) {
                    run.Obfuscated_Scenario_Id__c = scenarioId;
                }
                update run;

                resp.ok = true;
                resp.message = 'Rate locked: '
                    + (commitmentPeriod != null ? commitmentPeriod : lockPeriodId + '-day')
                    + '. UWM Scenario ID: ' + (scenarioId != null ? scenarioId : 'N/A');
            } else {
                resp.ok = false;
                resp.message = 'Lock request failed (HTTP ' + api.statusCode + ')';
                if (String.isNotBlank(api.error)) resp.errorMessages.add(api.error);
            }
        } catch (Exception e) {
            resp.ok = false;
            resp.message = e.getMessage();
            resp.errorMessages.add(e.getMessage());
        }
        return resp;
    }

    // ─── Select best option (unchanged) ─────────────────────────────────

    @AuraEnabled
    public static PricingWorkspaceDTO selectBestOption(Id opportunityId, Id optionId) {
        Pricing_Run__c run = [
            SELECT Id, Selected_Option__c
            FROM Pricing_Run__c
            WHERE Opportunity__c = :opportunityId
            ORDER BY Quote_Timestamp__c DESC NULLS LAST, CreatedDate DESC
            LIMIT 1
        ];

        List<Pricing_Option__c> options = [
            SELECT Id, Is_Best__c
            FROM Pricing_Option__c
            WHERE Pricing_Run__c = :run.Id
        ];

        for (Pricing_Option__c o : options) {
            o.Is_Best__c = (o.Id == optionId);
        }
        update options;

        run.Selected_Option__c = optionId;
        update run;

        return getWorkspace(opportunityId);
    }

    // ─── Helpers — extract pricing fields from UWM response ─────────────

    private static Decimal getTargetRate(Map<String, Object> item) {
        return getDecimal(item, 'targetRate');
    }

    private static Decimal getAPR(Map<String, Object> item) {
        // APR lives inside quotePricePoints[].annualPercentageRate
        List<Object> pricePoints = item.containsKey('quotePricePoints') && item.get('quotePricePoints') instanceof List<Object>
            ? (List<Object>) item.get('quotePricePoints')
            : new List<Object>();
        if (!pricePoints.isEmpty()) {
            Map<String, Object> first = (Map<String, Object>) pricePoints[0];
            return getDecimal(first, 'annualPercentageRate');
        }
        return null;
    }

    private static Decimal getMonthlyPayment(Map<String, Object> item) {
        List<Object> pricePoints = item.containsKey('quotePricePoints') && item.get('quotePricePoints') instanceof List<Object>
            ? (List<Object>) item.get('quotePricePoints')
            : new List<Object>();
        if (!pricePoints.isEmpty()) {
            Map<String, Object> first = (Map<String, Object>) pricePoints[0];
            Object mpObj = first.get('monthlyPayment');
            if (mpObj instanceof Map<String, Object>) {
                return getDecimal((Map<String, Object>) mpObj, 'value');
            }
        }
        return null;
    }

    private static Decimal getOriginationFeePercent(Map<String, Object> item) {
        List<Object> pricePoints = item.containsKey('quotePricePoints') && item.get('quotePricePoints') instanceof List<Object>
            ? (List<Object>) item.get('quotePricePoints')
            : new List<Object>();
        if (!pricePoints.isEmpty()) {
            Map<String, Object> first = (Map<String, Object>) pricePoints[0];
            Object ofObj = first.get('originationFee');
            if (ofObj instanceof Map<String, Object>) {
                return getDecimal((Map<String, Object>) ofObj, 'percent');
            }
        }
        return null;
    }

    private static Map<String, Object> parseBody(String body) {
        if (String.isBlank(body)) return new Map<String, Object>();
        try {
            return (Map<String, Object>) JSON.deserializeUntyped(body);
        } catch (Exception e) {
            return new Map<String, Object>();
        }
    }

    private static String getStr(Map<String, Object> m, String key) {
        Object val = m.get(key);
        return val != null ? String.valueOf(val) : '';
    }

    private static Decimal getDecimal(Map<String, Object> m, String key) {
        Object val = m.get(key);
        if (val == null) return null;
        try { return Decimal.valueOf(String.valueOf(val)); } catch (Exception e) { return null; }
    }

    private static Integer getInt(Map<String, Object> m, String key) {
        Object val = m.get(key);
        if (val == null) return null;
        try { return Integer.valueOf(String.valueOf(val)); } catch (Exception e) { return null; }
    }
}