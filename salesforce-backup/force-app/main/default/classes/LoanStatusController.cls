/**
 * LoanStatusController
 *
 * Apex controller that fetches loan status from UWM via the uwm-loan-status
 * Lambda and syncs the result back to Opportunity fields.
 *
 * Flow:
 *   1. Read UWM_Loan_Number__c from Opportunity
 *   2. POST to /loan-status Lambda via UWMApiService
 *   3. Parse normalized response (currentStatus + history)
 *   4. Map UWM status → Opportunity.UWM_Status__c picklist value
 *   5. Update UWM_Status__c, UWM_Last_Sync__c on Opportunity
 *   6. Return full status details to LWC
 */
public with sharing class LoanStatusController {

    // ── UWM status string → Opp picklist mapping ─────────────────────────
    // UWM returns status strings in various forms; normalize to our picklist.
    private static final Map<String, String> STATUS_MAP = new Map<String, String>{
        'imported'       => 'Imported',
        'submitted'      => 'Submitted',
        'processing'     => 'Processing',
        'in process'     => 'Processing',
        'underwriting'   => 'Underwriting',
        'in underwriting' => 'Underwriting',
        'approved'       => 'Approved',
        'clear to close' => 'Clear To Close',
        'ctc'            => 'Clear To Close',
        'closed'         => 'Closed',
        'funded'         => 'Closed',
        'suspended'      => 'Suspended',
        'cancelled'      => 'Cancelled',
        'canceled'       => 'Cancelled',
        'withdrawn'      => 'Cancelled'
    };

    // ── DTOs ──────────────────────────────────────────────────────────────

    public class StatusResult {
        @AuraEnabled public Boolean success;
        @AuraEnabled public String  correlationId;
        @AuraEnabled public String  errorMessage;
        @AuraEnabled public String  loanNumber;
        @AuraEnabled public String  currentStatus;
        @AuraEnabled public String  mappedStatus;
        @AuraEnabled public Integer statusCount;
        @AuraEnabled public List<Object> history;
        @AuraEnabled public Boolean synced;
    }

    // ── Public Methods ────────────────────────────────────────────────────

    /**
     * Fetch current loan status from UWM without writing back to Opportunity.
     */
    @AuraEnabled
    public static StatusResult getStatus(Id opportunityId) {
        return fetchStatus(opportunityId, false);
    }

    /**
     * Fetch current loan status from UWM and sync it back to Opportunity fields.
     */
    @AuraEnabled
    public static StatusResult syncStatus(Id opportunityId) {
        return fetchStatus(opportunityId, true);
    }

    // ── Private ───────────────────────────────────────────────────────────

    private static StatusResult fetchStatus(Id opportunityId, Boolean writeBack) {
        StatusResult result = new StatusResult();
        result.synced = false;

        try {
            Opportunity opp = [
                SELECT Id, UWM_Loan_Number__c, UWM_Loan_Id__c, UWM_Status__c
                FROM Opportunity
                WHERE Id = :opportunityId
                LIMIT 1
            ];

            // createInUwm writes to UWM_Loan_Id__c; UWM_Loan_Number__c is a legacy/alternate field
            // for any loans that came in via a different path. Read whichever is populated.
            String loanNumber = String.isNotBlank(opp.UWM_Loan_Number__c)
                ? opp.UWM_Loan_Number__c
                : opp.UWM_Loan_Id__c;

            if (String.isBlank(loanNumber)) {
                result.success = false;
                result.errorMessage = 'No UWM Loan Number on this Opportunity. Import the loan first.';
                return result;
            }

            result.loanNumber = loanNumber;

            UWMApiService.ApiResult apiResult = UWMApiService.getJson(
                '/loan-status/' + EncodingUtil.urlEncode(loanNumber, 'UTF-8')
            );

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
                    result.errorMessage = 'Loan status request returned success=false';
                }
                return result;
            }

            result.success = true;
            result.statusCount = toInteger(response.get('count'));

            // Current status — could be a map or string
            Object currentStatusObj = response.get('currentStatus');
            result.currentStatus = extractStatusString(currentStatusObj);

            // History
            Object historyObj = response.get('history');
            if (historyObj instanceof List<Object>) {
                result.history = (List<Object>) historyObj;
            }

            // Map to picklist value
            result.mappedStatus = mapToPicklistValue(result.currentStatus);

            // Write back to Opportunity
            if (writeBack && result.success) {
                Opportunity oppUpdate = new Opportunity(Id = opportunityId);
                oppUpdate.UWM_Last_Sync__c = Datetime.now();

                if (String.isNotBlank(result.mappedStatus)) {
                    oppUpdate.UWM_Status__c = result.mappedStatus;
                }

                update oppUpdate;
                result.synced = true;
            }

        } catch (Exception e) {
            result.success = false;
            result.errorMessage = e.getTypeName() + ': ' + e.getMessage();
        }

        return result;
    }

    /**
     * Extract a status string from various UWM response shapes.
     *
     * UWM's loan status endpoint returns currentStatus as an object containing
     * a LoanStatuses[] array. The actual status text lives at:
     *   currentStatus.LoanStatuses[N].LoanStatusIdentifier.Value
     *
     * We pick the latest status (last element of the array) and pull the Value.
     * Falls back to legacy flat shapes (top-level Status / StatusDescription)
     * for resilience.
     */
    private static String extractStatusString(Object statusObj) {
        if (statusObj == null) return null;

        if (statusObj instanceof String) {
            return (String) statusObj;
        }

        if (statusObj instanceof Map<String, Object>) {
            Map<String, Object> statusMap = (Map<String, Object>) statusObj;

            // Preferred path: navigate LoanStatuses[last].LoanStatusIdentifier.Value
            Object loanStatuses = statusMap.get('LoanStatuses');
            if (loanStatuses == null) loanStatuses = statusMap.get('loanStatuses');
            if (loanStatuses instanceof List<Object>) {
                List<Object> arr = (List<Object>) loanStatuses;
                if (!arr.isEmpty()) {
                    Object last = arr[arr.size() - 1];
                    if (last instanceof Map<String, Object>) {
                        Map<String, Object> lastMap = (Map<String, Object>) last;
                        Object identifier = lastMap.get('LoanStatusIdentifier');
                        if (identifier == null) identifier = lastMap.get('loanStatusIdentifier');
                        if (identifier instanceof Map<String, Object>) {
                            Object value = ((Map<String, Object>) identifier).get('Value');
                            if (value == null) value = ((Map<String, Object>) identifier).get('value');
                            if (value != null) return String.valueOf(value);
                        }
                    }
                }
            }

            // Legacy fallbacks for older UWM response shapes.
            Object val = statusMap.get('Status');
            if (val == null) val = statusMap.get('status');
            if (val == null) val = statusMap.get('StatusDescription');
            if (val == null) val = statusMap.get('statusDescription');
            if (val != null) return String.valueOf(val);
        }

        return null;
    }

    /**
     * Map a UWM status string to the UWM_Status__c picklist value.
     *
     * UWM uses channel-prefixed status descriptions like "Wholesale - File Imported"
     * or "Correspondent - Underwriting". We strip the channel prefix first, then try
     * a direct lookup, then fall back to a substring match against the known status
     * keys so unfamiliar phrasings like "Wholesale - File Imported" still resolve.
     */
    private static String mapToPicklistValue(String uwmStatus) {
        if (String.isBlank(uwmStatus)) return null;
        String key = uwmStatus.toLowerCase().trim();
        if (key.startsWith('wholesale - ')) key = key.substring(12);
        if (key.startsWith('correspondent - ')) key = key.substring(16);
        if (STATUS_MAP.containsKey(key)) return STATUS_MAP.get(key);
        // Substring fallback: "file imported" matches the 'imported' key.
        for (String mapKey : STATUS_MAP.keySet()) {
            if (key.contains(mapKey)) return STATUS_MAP.get(mapKey);
        }
        return null;
    }

    private static Integer toInteger(Object val) {
        if (val == null) return null;
        if (val instanceof Integer) return (Integer) val;
        if (val instanceof Decimal) return ((Decimal) val).intValue();
        try {
            return Integer.valueOf(String.valueOf(val));
        } catch (Exception e) {
            return null;
        }
    }

    private static String truncate(String s, Integer maxLen) {
        if (s == null) return null;
        return s.length() <= maxLen ? s : s.substring(0, maxLen) + '...';
    }
}