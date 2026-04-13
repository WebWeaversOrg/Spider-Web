/**
 * UwmEaseHubController
 *
 * Returns deep links into UWM's EASE LO portal for a given Opportunity. The
 * obfuscated lender database ID and obfuscated loan record ID are stored on
 * the Opportunity by createInUwm (UwmLoanCreateController) when the loan is
 * imported. From those two IDs we construct deterministic EASE URLs locally
 * — no callout required, no Lambda dependency on this read path. (There IS
 * a uwm-ease-links Lambda but it requires DynamoDB lookup configuration we
 * don't currently have, so we render URLs in Apex instead.)
 *
 * EASE URL format (per uwm-ease-links Lambda):
 *   {baseUrl}/Lending/Origination/Loan/{lenderDbId}/{loanRecordId}/LoanApplication
 *   plus a #url= fragment for AUS / Pricing / Conditions / LoanInfo deep links
 *
 * The LO uses these as a fallback when the corresponding LWC button (AUS,
 * Pricing, Conditions) is unavailable for any reason — for example, the
 * Order AUS button is currently waiting on UWM to ship the auth-code update,
 * so the EASE AUS link is the working path for AUS today.
 */
public with sharing class UwmEaseHubController {

    // Default to UWM prod EASE base URL. Can be overridden via a Custom Setting
    // later if needed; for the EOD ship we hardcode the same value the
    // uwm-ease-links Lambda uses (`EASE_BASE_URL` env var).
    private static final String EASE_BASE_URL = 'https://ease.uwm.com';

    public class EaseLink {
        @AuraEnabled public String label;
        @AuraEnabled public String key;
        @AuraEnabled public String url;
    }

    public class EaseHubResult {
        @AuraEnabled public Boolean success;
        @AuraEnabled public Boolean ready;
        @AuraEnabled public String  errorMessage;
        @AuraEnabled public String  loanNumber;
        @AuraEnabled public List<EaseLink> links;
    }

    @AuraEnabled(cacheable=true)
    public static EaseHubResult getEaseLinks(Id opportunityId) {
        EaseHubResult result = new EaseHubResult();
        result.success = true;
        result.links = new List<EaseLink>();

        if (opportunityId == null) {
            result.success = false;
            result.errorMessage = 'Missing opportunityId.';
            return result;
        }

        Opportunity opp;
        try {
            opp = [
                SELECT Id,
                       UWM_Loan_Id__c,
                       UWM_Loan_Number__c,
                       Latest_UWM_Lender_Database_Id__c,
                       Latest_UWM_Loan_Id__c
                FROM Opportunity
                WHERE Id = :opportunityId
                LIMIT 1
            ];
        } catch (QueryException e) {
            result.success = false;
            result.errorMessage = 'Opportunity not found: ' + e.getMessage();
            return result;
        }

        // Surface a friendly loan number for the LWC header.
        result.loanNumber = String.isNotBlank(opp.UWM_Loan_Number__c)
            ? opp.UWM_Loan_Number__c
            : opp.UWM_Loan_Id__c;

        String lenderDbId  = opp.Latest_UWM_Lender_Database_Id__c;
        String loanRecordId = opp.Latest_UWM_Loan_Id__c;

        // No loan at all → tell the LO to create one first.
        if (String.isBlank(result.loanNumber)) {
            result.ready = false;
            result.errorMessage = 'No UWM loan yet — click Create in UWM first.';
            return result;
        }

        // We have a loan number but the obfuscated IDs haven't been backfilled
        // (UWM returns these via the loan-import webhook, not the synchronous
        // import response — and the webhook handler may not extract them yet).
        // Fall back to a single "Open in EASE" button pointed at the portal
        // landing page, plus a hint with the loan number so the LO can find
        // the loan inside EASE manually.
        if (String.isBlank(lenderDbId) || String.isBlank(loanRecordId)) {
            result.ready = true;
            result.errorMessage = 'Open EASE and search for loan #' + result.loanNumber
                + '. Deep links will activate once UWM finishes indexing.';
            result.links.add(buildLink('Open EASE Portal', 'easeLanding', EASE_BASE_URL + '/'));
            return result;
        }

        // Full deep links — both obfuscated IDs present.
        result.ready = true;

        String base = EASE_BASE_URL
            + '/Lending/Origination/Loan/'
            + EncodingUtil.urlEncode(lenderDbId, 'UTF-8')
            + '/'
            + EncodingUtil.urlEncode(loanRecordId, 'UTF-8')
            + '/LoanApplication';

        result.links.add(buildLink('Open Loan in EASE',     'loanApplication', base));
        result.links.add(buildLink('Loan Information',      'loanInfo',        base + '#url=LoanInformation'));
        result.links.add(buildLink('Run AUS in EASE',       'aus',             base + '#url=AUS'));
        result.links.add(buildLink('Product Pricing',       'pricing',         base + '#url=ProductPricing'));
        result.links.add(buildLink('Conditions',            'conditions',      base + '#url=Conditions'));

        return result;
    }

    private static EaseLink buildLink(String label, String key, String url) {
        EaseLink l = new EaseLink();
        l.label = label;
        l.key   = key;
        l.url   = url;
        return l;
    }
}