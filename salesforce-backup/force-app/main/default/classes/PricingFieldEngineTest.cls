/**
 * PricingFieldEngineTest
 *
 * Covers:
 *   1. Field catalog query returns the seeded Pricing_Field_Definition__mdt
 *      records (loanProgram, loanAmount, ltv, mortgageInsuranceType, etc.).
 *   2. Picklist values are attached to the right field (loanProgram has
 *      the 5 seeded options).
 *   3. Rule evaluation: the "MI required when LTV > 80" rule correctly
 *      flips isRequired based on scenario state.
 *   4. Rule evaluation: the "refinancePurposeId visible only on refi"
 *      rule correctly flips isVisible based on transactionType.
 *   5. Condition parser edge cases (numeric comparison, string equality,
 *      is blank / is not blank, && and ||, bare field, unknown field).
 *
 * Note: CMDT records are deployed metadata, not insertable test data.
 * That means these tests depend on the seed records being present in
 * the org. That's OK because the seed records ARE deployed alongside
 * the test class — they're part of the same package.
 */
@isTest
private class PricingFieldEngineTest {

    @isTest
    static void testGetFieldCatalog_ReturnsSeededFields() {
        Test.startTest();
        PricingFieldEngine.FieldEngineResultDTO result =
            PricingFieldEngine.getFieldCatalog();
        Test.stopTest();

        System.assertNotEquals(null, result);
        System.assertNotEquals(null, result.fields);
        System.assert(result.fields.size() >= 10,
            'Expected at least 10 seeded fields, got ' + result.fields.size());

        // Gather field keys for convenient assertions
        Set<String> fieldKeys = new Set<String>();
        for (PricingFieldEngine.FieldDefinitionDTO f : result.fields) fieldKeys.add(f.fieldKey);

        System.assert(fieldKeys.contains('loanProgram'), 'loanProgram should be seeded');
        System.assert(fieldKeys.contains('loanAmount'), 'loanAmount should be seeded');
        System.assert(fieldKeys.contains('ltv'), 'ltv should be seeded');
        System.assert(fieldKeys.contains('mortgageInsuranceType'), 'mortgageInsuranceType should be seeded');
        System.assert(fieldKeys.contains('refinancePurposeId'), 'refinancePurposeId should be seeded');
    }

    @isTest
    static void testGetFieldCatalog_LoanProgramHasPicklistValues() {
        PricingFieldEngine.FieldEngineResultDTO result =
            PricingFieldEngine.getFieldCatalog();

        PricingFieldEngine.FieldDefinitionDTO loanProgram = null;
        for (PricingFieldEngine.FieldDefinitionDTO f : result.fields) {
            if (f.fieldKey == 'loanProgram') { loanProgram = f; break; }
        }

        System.assertNotEquals(null, loanProgram, 'loanProgram field must exist');
        System.assert(loanProgram.picklistValues.size() >= 5,
            'Expected at least 5 picklist values for loanProgram (Conv/FHA/VA/USDA/HELOC + ARM variants). Got: '
            + loanProgram.picklistValues.size());

        Set<String> pvLabels = new Set<String>();
        for (PricingFieldEngine.PicklistOptionDTO p : loanProgram.picklistValues) {
            pvLabels.add(p.label);
        }
        System.assert(pvLabels.contains('Conventional'));
        System.assert(pvLabels.contains('FHA'));
        System.assert(pvLabels.contains('VA'));
        System.assert(pvLabels.contains('USDA'));
        System.assert(pvLabels.contains('HELOC'));
    }

    @isTest
    static void testEvaluateFields_MIRuleLowLTV() {
        // LTV = 75 → MI should NOT be required AND should NOT be visible
        // (because the visibility rule "ltv > 80" fires false).
        Map<String, Object> state = new Map<String, Object>{ 'ltv' => 75 };

        Test.startTest();
        PricingFieldEngine.FieldEngineResultDTO result =
            PricingFieldEngine.evaluateFields(state);
        Test.stopTest();

        PricingFieldEngine.FieldDefinitionDTO mi = null;
        for (PricingFieldEngine.FieldDefinitionDTO f : result.fields) {
            if (f.fieldKey == 'mortgageInsuranceType') { mi = f; break; }
        }
        System.assertNotEquals(null, mi);
        System.assertEquals(false, mi.isRequired, 'MI should not be required at LTV 75');
        System.assertEquals(false, mi.isVisible, 'MI should be hidden at LTV 75');
    }

    @isTest
    static void testEvaluateFields_MIRuleHighLTV() {
        // LTV = 85 → MI should be required AND visible.
        Map<String, Object> state = new Map<String, Object>{ 'ltv' => 85 };

        Test.startTest();
        PricingFieldEngine.FieldEngineResultDTO result =
            PricingFieldEngine.evaluateFields(state);
        Test.stopTest();

        PricingFieldEngine.FieldDefinitionDTO mi = null;
        for (PricingFieldEngine.FieldDefinitionDTO f : result.fields) {
            if (f.fieldKey == 'mortgageInsuranceType') { mi = f; break; }
        }
        System.assertNotEquals(null, mi);
        System.assertEquals(true, mi.isRequired, 'MI should be required at LTV 85');
        System.assertEquals(true, mi.isVisible, 'MI should be visible at LTV 85');
    }

    @isTest
    static void testEvaluateFields_RefiPurposeVisibilityToggle() {
        // Purchase → refinancePurposeId hidden and not required.
        Map<String, Object> purchaseState = new Map<String, Object>{
            'transactionType' => 'purchase'
        };
        PricingFieldEngine.FieldEngineResultDTO pResult =
            PricingFieldEngine.evaluateFields(purchaseState);
        PricingFieldEngine.FieldDefinitionDTO rpPurchase = null;
        for (PricingFieldEngine.FieldDefinitionDTO f : pResult.fields) {
            if (f.fieldKey == 'refinancePurposeId') { rpPurchase = f; break; }
        }
        System.assertEquals(false, rpPurchase.isVisible,
            'refinancePurposeId should be hidden on a purchase loan');
        System.assertEquals(false, rpPurchase.isRequired,
            'refinancePurposeId should not be required on a purchase loan');

        // Refinance → refinancePurposeId visible and required.
        Map<String, Object> refiState = new Map<String, Object>{
            'transactionType' => 'refinance'
        };
        PricingFieldEngine.FieldEngineResultDTO rResult =
            PricingFieldEngine.evaluateFields(refiState);
        PricingFieldEngine.FieldDefinitionDTO rpRefi = null;
        for (PricingFieldEngine.FieldDefinitionDTO f : rResult.fields) {
            if (f.fieldKey == 'refinancePurposeId') { rpRefi = f; break; }
        }
        System.assertEquals(true, rpRefi.isVisible,
            'refinancePurposeId should be visible on a refinance loan');
        System.assertEquals(true, rpRefi.isRequired,
            'refinancePurposeId should be required on a refinance loan');
    }

    @isTest
    static void testEvaluateFields_UnconditionalRulesFire() {
        // loanProgram, loanAmount, creditScore all have unconditional
        // Required rules → should always fire regardless of state.
        PricingFieldEngine.FieldEngineResultDTO result =
            PricingFieldEngine.evaluateFields(new Map<String, Object>());

        Set<String> expectedAlwaysRequired = new Set<String>{
            'loanProgram', 'loanAmount', 'creditScore'
        };
        for (PricingFieldEngine.FieldDefinitionDTO f : result.fields) {
            if (expectedAlwaysRequired.contains(f.fieldKey)) {
                System.assertEquals(true, f.isRequired,
                    f.fieldKey + ' should always be required');
            }
        }
    }

    // ─── Condition parser unit tests ────────────────────────────────────
    // These exercise the private evaluateCondition method via @TestVisible
    // to cover the edge cases of the expression grammar.

    @isTest
    static void testConditionParser_EmptyExpressionAlwaysTrue() {
        System.assertEquals(true,
            PricingFieldEngine.evaluateCondition(null, new Map<String, Object>()));
        System.assertEquals(true,
            PricingFieldEngine.evaluateCondition('', new Map<String, Object>()));
        System.assertEquals(true,
            PricingFieldEngine.evaluateCondition('   ', new Map<String, Object>()));
    }

    @isTest
    static void testConditionParser_NumericComparisons() {
        Map<String, Object> s = new Map<String, Object>{ 'ltv' => 80.5, 'fico' => 720 };

        System.assertEquals(true,  PricingFieldEngine.evaluateCondition('ltv > 80', s));
        System.assertEquals(false, PricingFieldEngine.evaluateCondition('ltv < 80', s));
        System.assertEquals(true,  PricingFieldEngine.evaluateCondition('ltv >= 80.5', s));
        System.assertEquals(true,  PricingFieldEngine.evaluateCondition('ltv <= 80.5', s));
        System.assertEquals(false, PricingFieldEngine.evaluateCondition('ltv == 80', s));
        System.assertEquals(true,  PricingFieldEngine.evaluateCondition('ltv != 80', s));
        System.assertEquals(true,  PricingFieldEngine.evaluateCondition('fico >= 700', s));
    }

    @isTest
    static void testConditionParser_StringEquality() {
        Map<String, Object> s = new Map<String, Object>{
            'transactionType' => 'refinance',
            'program' => 'Conventional'
        };

        System.assertEquals(true,
            PricingFieldEngine.evaluateCondition('transactionType == \'refinance\'', s));
        System.assertEquals(false,
            PricingFieldEngine.evaluateCondition('transactionType == \'purchase\'', s));
        System.assertEquals(true,
            PricingFieldEngine.evaluateCondition('program != \'FHA\'', s));
    }

    @isTest
    static void testConditionParser_IsBlankIsNotBlank() {
        Map<String, Object> s = new Map<String, Object>{
            'filled' => 'hello',
            'emptyString' => '',
            'nullField' => null
        };

        System.assertEquals(true,  PricingFieldEngine.evaluateCondition('filled is not blank', s));
        System.assertEquals(false, PricingFieldEngine.evaluateCondition('filled is blank', s));
        System.assertEquals(true,  PricingFieldEngine.evaluateCondition('emptyString is blank', s));
        System.assertEquals(true,  PricingFieldEngine.evaluateCondition('nullField is blank', s));
        System.assertEquals(true,  PricingFieldEngine.evaluateCondition('missingField is blank', s));
    }

    @isTest
    static void testConditionParser_AndOr() {
        Map<String, Object> s = new Map<String, Object>{
            'ltv' => 85,
            'program' => 'Conventional'
        };

        System.assertEquals(true,
            PricingFieldEngine.evaluateCondition('ltv > 80 && program == \'Conventional\'', s));
        System.assertEquals(false,
            PricingFieldEngine.evaluateCondition('ltv > 80 && program == \'FHA\'', s));
        System.assertEquals(true,
            PricingFieldEngine.evaluateCondition('ltv > 80 || program == \'FHA\'', s));
        System.assertEquals(false,
            PricingFieldEngine.evaluateCondition('ltv > 90 || program == \'FHA\'', s));
    }

    @isTest
    static void testConditionParser_UnknownFieldEvaluatesSafely() {
        // Unknown field should not throw, should evaluate to sensible default.
        System.assertEquals(false,
            PricingFieldEngine.evaluateCondition('unknownField > 10', new Map<String, Object>()));
        System.assertEquals(true,
            PricingFieldEngine.evaluateCondition('unknownField is blank', new Map<String, Object>()));
    }

    @isTest
    static void testConditionParser_BareFieldBooleanTruthy() {
        // Bare field name → truthy check
        Map<String, Object> s = new Map<String, Object>{
            'boolTrue' => true,
            'boolFalse' => false,
            'strNonEmpty' => 'yes',
            'strEmpty' => ''
        };
        System.assertEquals(true,  PricingFieldEngine.evaluateCondition('boolTrue', s));
        System.assertEquals(false, PricingFieldEngine.evaluateCondition('boolFalse', s));
        System.assertEquals(true,  PricingFieldEngine.evaluateCondition('strNonEmpty', s));
        System.assertEquals(false, PricingFieldEngine.evaluateCondition('strEmpty', s));
    }
}
