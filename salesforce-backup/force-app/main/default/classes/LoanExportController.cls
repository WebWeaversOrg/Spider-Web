/**
 * LoanExportController
 *
 * Downloads the latest ULAD XML export for a loan from S3.
 * UWM pushes exports via webhook on every loan status change.
 * The webhook Lambda stores them in S3 at exports/{loanNumber}/latest.xml.
 * This controller fetches the latest file and returns it for browser download.
 */
public with sharing class LoanExportController {

    public class ExportResult {
        @AuraEnabled public Boolean success;
        @AuraEnabled public String  errorMessage;
        @AuraEnabled public String  loanNumber;
        @AuraEnabled public String  format;
        @AuraEnabled public Integer sizeBytes;
        @AuraEnabled public String  filename;
        @AuraEnabled public String  downloadUrl;       // presigned S3 URL — short TTL
        @AuraEnabled public Integer expiresInSeconds;
    }

    @AuraEnabled
    public static ExportResult exportLoan(Id opportunityId) {
        ExportResult result = new ExportResult();

        try {
            Opportunity opp = [
                SELECT Id, UWM_Loan_Number__c
                FROM Opportunity
                WHERE Id = :opportunityId
                LIMIT 1
            ];

            if (String.isBlank(opp.UWM_Loan_Number__c)) {
                result.success = false;
                result.errorMessage = 'No UWM Loan Number on this Opportunity. Import the loan first.';
                return result;
            }

            result.loanNumber = opp.UWM_Loan_Number__c;

            // Fetch latest export from S3 via download Lambda
            UWMApiService.ApiResult apiResult = UWMApiService.getJson(
                '/loans/' + EncodingUtil.urlEncode(opp.UWM_Loan_Number__c, 'UTF-8') + '/export-download'
            );

            if (apiResult.statusCode == 404) {
                result.success = false;
                result.errorMessage = 'No export available yet. UWM pushes exports on loan status changes — this loan may not have been exported yet.';
                return result;
            }

            if (apiResult.statusCode != 200) {
                result.success = false;
                result.errorMessage = 'Lambda returned HTTP ' + apiResult.statusCode;
                if (String.isNotBlank(apiResult.body)) {
                    result.errorMessage += ': ' + truncate(apiResult.body, 500);
                }
                return result;
            }

            Map<String, Object> response = (Map<String, Object>) JSON.deserializeUntyped(apiResult.body);
            Boolean lambdaSuccess = (Boolean) response.get('success');

            if (lambdaSuccess != true) {
                result.success = false;
                result.errorMessage = (String) response.get('message');
                return result;
            }

            result.success         = true;
            result.format          = (String) response.get('format');
            result.filename        = (String) response.get('filename');
            result.downloadUrl     = (String) response.get('downloadUrl');
            result.sizeBytes       = toInteger(response.get('sizeBytes'));
            result.expiresInSeconds = toInteger(response.get('expiresInSeconds'));

            if (String.isBlank(result.downloadUrl)) {
                result.success = false;
                result.errorMessage = 'Lambda returned no downloadUrl.';
            }

        } catch (Exception e) {
            result.success = false;
            result.errorMessage = e.getTypeName() + ': ' + e.getMessage();
        }

        return result;
    }

    private static Integer toInteger(Object val) {
        if (val == null) return null;
        if (val instanceof Integer) return (Integer) val;
        if (val instanceof Decimal) return ((Decimal) val).intValue();
        try { return Integer.valueOf(String.valueOf(val)); } catch (Exception e) { return null; }
    }

    private static String truncate(String s, Integer maxLen) {
        if (s == null) return null;
        return s.length() <= maxLen ? s : s.substring(0, maxLen) + '...';
    }
}