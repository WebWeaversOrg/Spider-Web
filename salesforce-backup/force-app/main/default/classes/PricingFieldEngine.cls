/**
 * PricingFieldEngine
 *
 * Data-driven pricing form engine. Reads three Custom Metadata Types:
 *   - Pricing_Field_Definition__mdt — what fields exist in the pricer
 *   - Pricing_Field_Rule__mdt — visibility/requiredness rules
 *   - Pricing_Picklist_Value__mdt — picklist options per field
 *
 * and returns a per-field decision DTO that the LWC uses to render the
 * scenario form. This is Phase 1 of the UWM EASE Hub engine replica
 * (see the user briefing dated 2026-04-08 for full architecture).
 *
 * Design principles:
 *   - Rules are expressed as simple text expressions like
 *     "ltv > 80" or "transactionType == 'refinance'". A mini parser in
 *     this class evaluates them against a Map<String, Object> scenario
 *     state passed in from the LWC. Supported operators: ==, !=, >, >=,
 *     <, <=, &&, ||, "is blank", "is not blank". No operator precedence —
 *     && and || are evaluated left-to-right, so complex expressions must
 *     be phrased to avoid ambiguity or split into multiple rules.
 *   - A field with NO rules is treated as "always visible, not required."
 *     A field with multiple rules has all of them evaluated, and the
 *     individual rule outcomes compose (see the matching logic in
 *     evaluateFields).
 *   - Unknown fields referenced in an expression evaluate as null, which
 *     makes the expression fail safely (not throw).
 *   - The engine is cacheable (the CMDT queries are deterministic) so
 *     the LWC can use @wire with cacheable=true for the initial load.
 *     Subsequent re-evaluations are client-side off the already-loaded
 *     rule set so we don't round-trip Apex on every field change.
 */
public with sharing class PricingFieldEngine {

    // ─── Result DTOs ────────────────────────────────────────────────────

    public class FieldDefinitionDTO {
        @AuraEnabled public String fieldKey;
        @AuraEnabled public String label;
        @AuraEnabled public String dataType;
        @AuraEnabled public String inputType;
        @AuraEnabled public String section;
        @AuraEnabled public Decimal sortOrder;
        @AuraEnabled public String helpText;
        @AuraEnabled public Boolean isVisible;
        @AuraEnabled public Boolean isRequired;
        @AuraEnabled public List<PicklistOptionDTO> picklistValues;
        // Rules attached to this field, surfaced for the audit trace UI
        // so the LO can see WHY a field became visible/required.
        @AuraEnabled public List<RuleDTO> rules;
    }

    public class PicklistOptionDTO {
        @AuraEnabled public String label;
        @AuraEnabled public String value;
        @AuraEnabled public Decimal sortOrder;
    }

    public class RuleDTO {
        @AuraEnabled public String ruleType;      // Visibility, Required, Locked
        @AuraEnabled public String expression;
        @AuraEnabled public String description;
        @AuraEnabled public Decimal priority;
        @AuraEnabled public Boolean fired;        // true when this rule's condition matched in the last eval
    }

    public class FieldEngineResultDTO {
        @AuraEnabled public List<FieldDefinitionDTO> fields;
        // Echo back the scenario state so the LWC can audit what was evaluated.
        @AuraEnabled public Map<String, Object> scenarioState;
    }

    // ─── Public entry points ────────────────────────────────────────────

    /**
     * Returns the full field catalog with picklist values but NO rule
     * evaluation. Used on initial LWC mount so the form can render
     * quickly with default visibility. The LWC then calls evaluateFields
     * (client-side, using the same metadata) or requests a fresh server
     * evaluation as driver-field state changes.
     */
    @AuraEnabled(cacheable=true)
    public static FieldEngineResultDTO getFieldCatalog() {
        return evaluate(new Map<String, Object>());
    }

    /**
     * Returns the field catalog with visibility/requiredness evaluated
     * against the provided scenario state. Called by the LWC whenever
     * a driver-field change should re-run the rules.
     */
    @AuraEnabled
    public static FieldEngineResultDTO evaluateFields(Map<String, Object> scenarioState) {
        return evaluate(scenarioState == null ? new Map<String, Object>() : scenarioState);
    }

    // ─── Core evaluation ────────────────────────────────────────────────

    private static FieldEngineResultDTO evaluate(Map<String, Object> scenarioState) {
        FieldEngineResultDTO result = new FieldEngineResultDTO();
        result.scenarioState = scenarioState;
        result.fields = new List<FieldDefinitionDTO>();

        // Load field definitions
        List<Pricing_Field_Definition__mdt> defs = [
            SELECT Id, MasterLabel, Field_Key__c, Data_Type__c, Input_Type__c,
                   Section__c, Sort_Order__c, Help_Text__c
            FROM Pricing_Field_Definition__mdt
            ORDER BY Section__c, Sort_Order__c NULLS LAST, MasterLabel
        ];

        // Load all rules once and bucket them by field key
        Map<String, List<Pricing_Field_Rule__mdt>> rulesByField =
            new Map<String, List<Pricing_Field_Rule__mdt>>();
        for (Pricing_Field_Rule__mdt r : [
            SELECT Id, MasterLabel, Field_Key__c, Rule_Type__c,
                   Condition_Expression__c, Priority__c, Description__c
            FROM Pricing_Field_Rule__mdt
            ORDER BY Field_Key__c, Priority__c NULLS LAST
        ]) {
            if (!rulesByField.containsKey(r.Field_Key__c)) {
                rulesByField.put(r.Field_Key__c, new List<Pricing_Field_Rule__mdt>());
            }
            rulesByField.get(r.Field_Key__c).add(r);
        }

        // Load all picklist values once and bucket them by field key
        Map<String, List<PicklistOptionDTO>> picklistsByField =
            new Map<String, List<PicklistOptionDTO>>();
        for (Pricing_Picklist_Value__mdt p : [
            SELECT Id, Field_Key__c, Value__c, Label__c, Sort_Order__c
            FROM Pricing_Picklist_Value__mdt
            ORDER BY Field_Key__c, Sort_Order__c NULLS LAST, Label__c
        ]) {
            if (!picklistsByField.containsKey(p.Field_Key__c)) {
                picklistsByField.put(p.Field_Key__c, new List<PicklistOptionDTO>());
            }
            PicklistOptionDTO opt = new PicklistOptionDTO();
            opt.label = p.Label__c;
            opt.value = p.Value__c;
            opt.sortOrder = p.Sort_Order__c;
            picklistsByField.get(p.Field_Key__c).add(opt);
        }

        // Build per-field DTOs, applying rule evaluation
        for (Pricing_Field_Definition__mdt def : defs) {
            FieldDefinitionDTO dto = new FieldDefinitionDTO();
            dto.fieldKey = def.Field_Key__c;
            dto.label = def.MasterLabel;
            dto.dataType = def.Data_Type__c;
            dto.inputType = def.Input_Type__c;
            dto.section = def.Section__c;
            dto.sortOrder = def.Sort_Order__c;
            dto.helpText = def.Help_Text__c;
            dto.picklistValues = picklistsByField.containsKey(def.Field_Key__c)
                ? picklistsByField.get(def.Field_Key__c)
                : new List<PicklistOptionDTO>();
            dto.rules = new List<RuleDTO>();

            // Default posture: visible, not required. Rules shift these.
            Boolean hasAnyVisibilityRule = false;
            Boolean anyVisibilityRuleFired = false;
            Boolean hasAnyRequiredRule = false;
            Boolean anyRequiredRuleFired = false;

            if (rulesByField.containsKey(def.Field_Key__c)) {
                for (Pricing_Field_Rule__mdt r : rulesByField.get(def.Field_Key__c)) {
                    Boolean fired = evaluateCondition(r.Condition_Expression__c, scenarioState);

                    RuleDTO ruleDto = new RuleDTO();
                    ruleDto.ruleType = r.Rule_Type__c;
                    ruleDto.expression = r.Condition_Expression__c;
                    ruleDto.description = r.Description__c;
                    ruleDto.priority = r.Priority__c;
                    ruleDto.fired = fired;
                    dto.rules.add(ruleDto);

                    if ('Visibility'.equalsIgnoreCase(r.Rule_Type__c)) {
                        hasAnyVisibilityRule = true;
                        if (fired) anyVisibilityRuleFired = true;
                    } else if ('Required'.equalsIgnoreCase(r.Rule_Type__c)) {
                        hasAnyRequiredRule = true;
                        if (fired) anyRequiredRuleFired = true;
                    }
                }
            }

            // Composition logic:
            //   - If NO visibility rules exist, the field is visible by default.
            //   - If visibility rules exist, the field is visible only if at
            //     least one fired. (OR semantics across rules of the same type.)
            //   - Same for required.
            dto.isVisible = !hasAnyVisibilityRule || anyVisibilityRuleFired;
            dto.isRequired = hasAnyRequiredRule && anyRequiredRuleFired;

            result.fields.add(dto);
        }

        return result;
    }

    // ─── Condition expression evaluator ─────────────────────────────────
    //
    // Grammar (simple, no precedence):
    //   expression := clause (('&&' | '||') clause)*
    //   clause     := FIELD OP VALUE | FIELD 'is blank' | FIELD 'is not blank'
    //   OP         := '==' | '!=' | '>=' | '<=' | '>' | '<'
    //   VALUE      := NUMBER | STRING | BOOLEAN
    //   STRING     := ' ... ' (single-quoted)
    //   NUMBER     := digits with optional decimal point and sign
    //   BOOLEAN    := 'true' | 'false'
    //
    // Left-to-right evaluation, NO precedence — authors must split complex
    // rules into multiple metadata records if they need explicit grouping.
    // This is a Phase 1 limitation; replaced by a proper parser if we ever
    // need nested parenthesization.

    @TestVisible
    private static Boolean evaluateCondition(String expression, Map<String, Object> state) {
        if (String.isBlank(expression)) return true;
        String expr = expression.trim();

        // Handle && first (all clauses must be true)
        if (expr.contains('&&')) {
            for (String part : expr.split('&&')) {
                if (!evaluateCondition(part.trim(), state)) return false;
            }
            return true;
        }

        // Handle || (any clause true)
        if (expr.contains('||')) {
            for (String part : expr.split('\\|\\|')) {
                if (evaluateCondition(part.trim(), state)) return true;
            }
            return false;
        }

        // Single clause — try "is blank" / "is not blank" first (no operator
        // symbol so they can't be confused with the others).
        String lower = expr.toLowerCase();
        if (lower.endsWith(' is not blank')) {
            String fieldKey = expr.substring(0, lower.lastIndexOf(' is not blank')).trim();
            Object v = state.get(fieldKey);
            return v != null && String.isNotBlank(String.valueOf(v));
        }
        if (lower.endsWith(' is blank')) {
            String fieldKey = expr.substring(0, lower.lastIndexOf(' is blank')).trim();
            Object v = state.get(fieldKey);
            return v == null || String.isBlank(String.valueOf(v));
        }

        // Try operators in order from longest to shortest so '>=' doesn't
        // get swallowed by '>'.
        List<String> operators = new List<String>{'>=', '<=', '==', '!=', '>', '<'};
        for (String op : operators) {
            Integer idx = expr.indexOf(op);
            if (idx > 0) {
                // Make sure we're not matching the wrong operator by checking
                // that the character before and after (if any) aren't other
                // operator chars — e.g. '>=' shouldn't match the '>' branch.
                if (op == '>' || op == '<') {
                    // Peek next char: if it's '=' we'd have matched '>=' first.
                    // Since we iterate longest-first, we won't reach here for '>='.
                    // Similarly check if char BEFORE is '>' or '<' (unlikely).
                }
                String left = expr.substring(0, idx).trim();
                String right = expr.substring(idx + op.length()).trim();
                return compareValues(state.get(left), right, op);
            }
        }

        // No operator matched — treat as a bare field name checking for truthy
        // (useful for boolean fields like "isPurchase").
        Object bareValue = state.get(expr);
        if (bareValue == null) return false;
        if (bareValue instanceof Boolean) return (Boolean) bareValue;
        String bareStr = String.valueOf(bareValue);
        return String.isNotBlank(bareStr) && !bareStr.equalsIgnoreCase('false') && !bareStr.equals('0');
    }

    private static Boolean compareValues(Object leftValue, String rightLiteral, String op) {
        // Strip surrounding single quotes from the right literal if present.
        String rightStr = rightLiteral;
        if (rightStr.startsWith('\'') && rightStr.endsWith('\'') && rightStr.length() >= 2) {
            rightStr = rightStr.substring(1, rightStr.length() - 1);
        }

        // Null left handling.
        if (leftValue == null) {
            // null == '' / null == null should be true; null != anything-else true.
            if (op == '==') return String.isBlank(rightStr);
            if (op == '!=') return String.isNotBlank(rightStr);
            // Numeric comparisons with null left → false (can't compare).
            return false;
        }

        // Try numeric comparison first if both sides parse as numbers.
        Decimal leftNum = null, rightNum = null;
        try { leftNum = Decimal.valueOf(String.valueOf(leftValue)); } catch (Exception e) {}
        try { rightNum = Decimal.valueOf(rightStr); } catch (Exception e) {}

        if (leftNum != null && rightNum != null) {
            if (op == '==') return leftNum == rightNum;
            if (op == '!=') return leftNum != rightNum;
            if (op == '>')  return leftNum >  rightNum;
            if (op == '<')  return leftNum <  rightNum;
            if (op == '>=') return leftNum >= rightNum;
            if (op == '<=') return leftNum <= rightNum;
        }

        // String comparison fallback for == and !=
        String leftStr = String.valueOf(leftValue);
        if (op == '==') return leftStr == rightStr;
        if (op == '!=') return leftStr != rightStr;

        // > < >= <= on strings is not meaningful for our use case — return false.
        return false;
    }
}