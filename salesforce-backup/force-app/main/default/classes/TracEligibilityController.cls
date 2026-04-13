/**
 * TracEligibilityController
 *
 * Apex controller for the TRAC+ Eligibility LWC on Opportunity record pages.
 * Calls the trac-eligibility Lambda via UWMApiService to check whether a loan
 * qualifies for UWM TRAC / TRAC+ title services.
 *
 * Sources data from Opportunity first, falls back to converted Lead:
 *   loanAmount   -> Opp.Loan_Amount__c || Lead.New_Loan_Amount__c || Lead.Loan_Amount__c
 *   loanProgram  -> Opp.Loan_Program__c || Lead.Loan_Type__c
 *   propertyType -> Opp.Property_Type__c || Lead.Property_Type__c
 *   address/ZIP  -> Lead.Subject_Property_Address__PostalCode__s || extracted from Lead.Subject_Street_Address__c
 */
public with sharing class TracEligibilityController {

    // ── UWM Loan Type ID mapping ──────────────────────────────────────────
    // UWM TRAC+ allowed: 1,2,3,4,5,11
    private static final Map<String, Integer> LOAN_TYPE_MAP = new Map<String, Integer>{
        'Conventional'   => 1,
        'FHA'            => 2,
        'VA'             => 3,
        'USDA'           => 4,
        'HELOC'          => 5,
        // Loan purpose values (from Lead.Loan_Req_Type__c) — default to Conventional for purchase/refi
        'Purchase'       => 1,
        'Rate & Term Refi' => 1,
        'Cash Out Refi'  => 1
    };

    // ── UWM Property Type ID mapping ──────────────────────────────────────
    // UWM TRAC+ allowed: 22,25,30,32,34,38,48,52,53,54,55,56,57
    private static final Map<String, Integer> PROPERTY_TYPE_MAP = new Map<String, Integer>{
        'Single Family'     => 22,
        'Multi-Unit'        => 25,
        'Condo'             => 30,
        'Condominium'       => 30,
        'Townhome'          => 53,
        'Town Home'         => 53,
        'Co-Op'             => 38,
        'Mobile Home'       => 48,
        'Manufactured Home' => 48,
        'Multi Family'      => 25
    };

    // ── DTOs ──────────────────────────────────────────────────────────────

    public class EligibilityResult {
        @AuraEnabled public Boolean success;
        @AuraEnabled public String  correlationId;
        @AuraEnabled public String  errorMessage;

        // TRAC fields
        @AuraEnabled public Boolean tracEligibility;
        @AuraEnabled public String  tracIneligibleReason;
        @AuraEnabled public Decimal tracFeeAmount;

        // TRAC+ fields
        @AuraEnabled public Boolean tracPlusEligibility;
        @AuraEnabled public String  tracPlusIneligibleReason;
        @AuraEnabled public Decimal tracPlusFeeAmount;
        @AuraEnabled public Decimal tracPlusCreditAmount;
        @AuraEnabled public Decimal tracPlusExpectedSavings;

        // Additional
        @AuraEnabled public String  county;
        @AuraEnabled public String  loIncentive;
        @AuraEnabled public String  estTitleDocTurnTime;
    }

    public class ReadinessResult {
        @AuraEnabled public Boolean ready;
        @AuraEnabled public String  missingFields;
        @AuraEnabled public String  loanProgram;
        @AuraEnabled public String  propertyType;
        @AuraEnabled public Decimal loanAmount;
        @AuraEnabled public String  zipCode;
        @AuraEnabled public String  address;
    }

    // ── Public Methods ────────────────────────────────────────────────────

    @AuraEnabled(cacheable=true)
    public static ReadinessResult checkReadiness(Id opportunityId) {
        ReadinessResult r = new ReadinessResult();
        List<String> missing = new List<String>();

        Opportunity opp = [
            SELECT Id, Loan_Program__c, Property_Type__c, Loan_Amount__c
            FROM Opportunity
            WHERE Id = :opportunityId
            LIMIT 1
        ];

        // Query converted Lead for fallback values
        Lead convertedLead = getConvertedLead(opportunityId);

        // ── Loan Program (Opp first, then Lead.Loan_Type__c, then Lead.Loan_Req_Type__c) ──
        r.loanProgram = opp.Loan_Program__c;
        if (String.isBlank(r.loanProgram) && convertedLead != null) {
            r.loanProgram = convertedLead.Loan_Type__c;
        }
        if (String.isBlank(r.loanProgram) && convertedLead != null) {
            r.loanProgram = convertedLead.Loan_Req_Type__c;
        }

        // ── Property Type (Opp first, then Lead) ──
        r.propertyType = opp.Property_Type__c;
        if (String.isBlank(r.propertyType) && convertedLead != null) {
            r.propertyType = convertedLead.Property_Type__c;
        }

        // ── Loan Amount (Opp first, then Lead.New_Loan_Amount__c, then Lead.Loan_Amount__c) ──
        r.loanAmount = opp.Loan_Amount__c;
        if ((r.loanAmount == null || r.loanAmount <= 0) && convertedLead != null) {
            r.loanAmount = convertedLead.New_Loan_Amount__c;
            if (r.loanAmount == null || r.loanAmount <= 0) {
                r.loanAmount = convertedLead.Loan_Amount__c;
            }
        }

        // ── Address / ZIP ──
        // Try compound address ZIP first, then extract from Subject_Street_Address__c
        r.zipCode = null;
        r.address = null;
        if (convertedLead != null) {
            // 1) Compound address ZIP component
            r.zipCode = convertedLead.Subject_Property_Address__PostalCode__s;

            // 2) Fall back to Subject_Street_Address__c (try to extract ZIP)
            if (String.isBlank(r.zipCode) && String.isNotBlank(convertedLead.Subject_Street_Address__c)) {
                r.zipCode = extractZip(convertedLead.Subject_Street_Address__c);
                r.address = convertedLead.Subject_Street_Address__c;
            }

            // 3) If still no ZIP, use the full street address as-is (Lambda does its own ZIP check)
            if (String.isBlank(r.zipCode) && String.isNotBlank(convertedLead.Subject_Street_Address__c)) {
                r.address = convertedLead.Subject_Street_Address__c;
            }
        }

        // ── Validate ──
        if (String.isBlank(r.loanProgram))              missing.add('Loan Program (Opp) or Loan Type (Lead)');
        if (String.isBlank(r.propertyType))              missing.add('Property Type');
        if (r.loanAmount == null || r.loanAmount <= 0)   missing.add('Loan Amount');
        if (String.isBlank(r.zipCode) && String.isBlank(r.address))
            missing.add('Subject Property Address with ZIP');

        // Validate mappings
        if (String.isNotBlank(r.loanProgram) && !LOAN_TYPE_MAP.containsKey(r.loanProgram)) {
            missing.add('Loan Program "' + r.loanProgram + '" has no UWM mapping (need: Conventional, FHA, VA, USDA, or HELOC)');
        }
        if (String.isNotBlank(r.propertyType) && !PROPERTY_TYPE_MAP.containsKey(r.propertyType)) {
            missing.add('Property Type "' + r.propertyType + '" has no UWM mapping');
        }

        r.ready = missing.isEmpty();
        r.missingFields = missing.isEmpty() ? null : String.join(missing, ', ');
        return r;
    }

    @AuraEnabled
    public static EligibilityResult checkEligibility(Id opportunityId) {
        EligibilityResult result = new EligibilityResult();

        try {
            // Readiness gate
            ReadinessResult readiness = checkReadiness(opportunityId);
            if (!readiness.ready) {
                result.success = false;
                result.errorMessage = 'Missing required fields: ' + readiness.missingFields;
                return result;
            }

            // Build Lambda payload
            Map<String, Object> payload = new Map<String, Object>();
            // Prefer ZIP if available, otherwise send the full address
            payload.put('address', String.isNotBlank(readiness.zipCode) ? readiness.zipCode : readiness.address);
            payload.put('loanAmount', readiness.loanAmount);
            payload.put('loanTypeId', LOAN_TYPE_MAP.get(readiness.loanProgram));
            payload.put('propertyTypeId', PROPERTY_TYPE_MAP.get(readiness.propertyType));

            String jsonBody = JSON.serialize(payload);

            // Call Lambda via UWMApiService
            UWMApiService.ApiResult apiResult = UWMApiService.postJson('/trac-eligibility', jsonBody);

            if (apiResult.statusCode != 200) {
                result.success = false;
                result.errorMessage = 'Lambda returned HTTP ' + apiResult.statusCode;
                if (String.isNotBlank(apiResult.error)) {
                    result.errorMessage += ': ' + apiResult.error;
                } else if (String.isNotBlank(apiResult.body)) {
                    result.errorMessage += ': ' + truncate(apiResult.body, 500);
                }
                return result;
            }

            // Parse response
            Map<String, Object> response = (Map<String, Object>) JSON.deserializeUntyped(apiResult.body);
            Boolean lambdaSuccess = (Boolean) response.get('success');
            result.correlationId = (String) response.get('correlationId');

            if (lambdaSuccess != true) {
                result.success = false;
                result.errorMessage = (String) response.get('message');
                if (result.errorMessage == null) {
                    result.errorMessage = 'TRAC+ check returned success=false';
                }
                return result;
            }

            // Extract data envelope
            Map<String, Object> data = (Map<String, Object>) response.get('data');
            if (data == null) {
                result.success = false;
                result.errorMessage = 'Response missing data envelope';
                return result;
            }

            result.success = true;

            // TRAC
            result.tracEligibility      = toBool(data.get('tracEligibility'));
            result.tracIneligibleReason  = (String) data.get('tracIneligibleReason');
            result.tracFeeAmount         = toDecimal(data.get('tracFeeAmount'));

            // TRAC+
            result.tracPlusEligibility      = toBool(data.get('tracPlusEligibility'));
            result.tracPlusIneligibleReason  = (String) data.get('tracPlusIneligibleReason');
            result.tracPlusFeeAmount         = toDecimal(data.get('tracPlusFeeAmount'));
            result.tracPlusCreditAmount      = toDecimal(data.get('tracPlusCreditAmount'));
            result.tracPlusExpectedSavings   = toDecimal(data.get('tracPlusExpectedSavings'));

            // Additional
            result.county             = (String) data.get('county');
            result.loIncentive        = (String) data.get('loIncentive');
            result.estTitleDocTurnTime = (String) data.get('estTitleDocTurnTime');

        } catch (Exception e) {
            result.success = false;
            result.errorMessage = e.getTypeName() + ': ' + e.getMessage();
        }

        return result;
    }

    // ── Private Helpers ───────────────────────────────────────────────────

    private static Lead getConvertedLead(Id opportunityId) {
        List<Lead> leads = [
            SELECT Subject_Property_Address__PostalCode__s,
                   Subject_Street_Address__c,
                   Property_Type__c,
                   Loan_Type__c,
                   Loan_Req_Type__c,
                   Loan_Amount__c,
                   New_Loan_Amount__c
            FROM Lead
            WHERE ConvertedOpportunityId = :opportunityId
              AND IsConverted = true
            LIMIT 1
        ];
        return leads.isEmpty() ? null : leads[0];
    }

    /**
     * Extract a 5-digit (or 5+4) ZIP code from a free-text address string.
     */
    private static String extractZip(String address) {
        if (String.isBlank(address)) return null;
        // Match 5-digit ZIP, optionally followed by -XXXX
        Pattern zipPattern = Pattern.compile('\\b(\\d{5}(?:-\\d{4})?)\\b');
        Matcher m = zipPattern.matcher(address);
        if (m.find()) {
            return m.group(1);
        }
        return null;
    }

    private static Boolean toBool(Object val) {
        if (val == null) return null;
        if (val instanceof Boolean) return (Boolean) val;
        return Boolean.valueOf(String.valueOf(val));
    }

    private static Decimal toDecimal(Object val) {
        if (val == null) return null;
        if (val instanceof Decimal) return (Decimal) val;
        try {
            return Decimal.valueOf(String.valueOf(val));
        } catch (Exception e) {
            return null;
        }
    }

    private static String truncate(String s, Integer maxLen) {
        if (s == null) return null;
        return s.length() <= maxLen ? s : s.substring(0, maxLen) + '...';
    }
}