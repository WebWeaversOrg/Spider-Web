/**
* InsightsController
*
* Queries UWM Insights API (GraphQL) via the insights-query Lambda.
* The Lambda handles Microsoft OAuth (Azure AD) internally.
*
* Objects: Loans, LoanOfficers, SubjectProperties, LoansByStatus
* Supports conditional queries with where/and/or operators.
* Data refreshes every ~15 minutes on UWM's side.
*/
public with sharing class InsightsController {

    // ── DTOs ──────────────────────────────────────────────────────────────

    public class InsightsResult {
        @AuraEnabled public Boolean success;
        @AuraEnabled public String correlationId;
        @AuraEnabled public String errorMessage;
        @AuraEnabled public String rawData;
        @AuraEnabled public Boolean hasGraphQLErrors;
        @AuraEnabled public Integer errorCount;
    }

    public class QueryOption {
        @AuraEnabled public String label;
        @AuraEnabled public String value;
    }

    // ── Public Methods ────────────────────────────────────────────────────

    @AuraEnabled(cacheable=true)
    public static List<QueryOption> getQueryOptions() {
        List<QueryOption> options = new List<QueryOption>();

        QueryOption q1 = new QueryOption();
        q1.label = 'Loan Summary (by Loan Number)';
        q1.value = 'loan_summary';
        options.add(q1);

        QueryOption q2 = new QueryOption();
        q2.label = 'Loan Officers';
        q2.value = 'loan_officers';
        options.add(q2);

        QueryOption q3 = new QueryOption();
        q3.label = 'Custom Query';
        q3.value = 'custom';
        options.add(q3);

        return options;
    }

    @AuraEnabled
    public static InsightsResult runQuery(Id opportunityId, String queryType, String customQuery) {
        InsightsResult result = new InsightsResult();

        try {
            // Resolve the GraphQL query
            String graphqlQuery = resolveQuery(opportunityId, queryType, customQuery);

            if (String.isBlank(graphqlQuery)) {
                result.success = false;
                result.errorMessage = 'No query to execute. Select a query type or enter a custom query.';
                return result;
            }

            // Build Lambda payload
            Map<String, Object> payload = new Map<String, Object>();
            payload.put('query', graphqlQuery);
            payload.put('bodyMode', 'JSON_QUERY');

            String jsonBody = JSON.serialize(payload);

            UWMApiService.ApiResult apiResult = UWMApiService.postJson('/insights', jsonBody);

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
                    result.errorMessage = 'Insights query returned success=false';
                }
                return result;
            }

            result.success = true;

            // Extract GraphQL error info from normalized
            Map<String, Object> normalized = (Map<String, Object>) response.get('normalized');
            if (normalized != null) {
                result.hasGraphQLErrors = toBool(normalized.get('hasErrors'));
                result.errorCount = toInteger(normalized.get('errorCount'));
            }

            // Extract raw data from uwm.raw
            Map<String, Object> uwm = (Map<String, Object>) response.get('uwm');
            if (uwm != null) {
                Object raw = uwm.get('raw');
                if (raw != null) {
                    result.rawData = JSON.serializePretty(raw);
                }
            }

        } catch (Exception e) {
            result.success = false;
            result.errorMessage = e.getTypeName() + ': ' + e.getMessage();
        }

        return result;
    }

    // ── Private Helpers ───────────────────────────────────────────────────

    /**
    * Allowlist of GraphQL root objects the Insights API exposes.
    * Custom queries must start with one of these — anything else gets
    * rejected before we hand the query to the Lambda. Prevents users
    * from issuing arbitrary GraphQL like `{ Users { ... } }` against
    * UWM's GraphQL endpoint.
    */
    private static final Set<String> ALLOWED_GRAPHQL_ROOTS = new Set<String>{
        'Loans', 'LoanOfficers', 'SubjectProperties', 'LoansByStatus'
    };

    private static String resolveQuery(Id opportunityId, String queryType, String customQuery) {
        if (queryType == 'custom') {
            if (String.isBlank(customQuery)) return null;
            // Find the first identifier inside `{` — that's the GraphQL root object.
            // Reject anything that doesn't match an allowlisted UWM Insights object.
            Pattern p = Pattern.compile('\\{\\s*([A-Za-z][A-Za-z0-9]*)');
            Matcher m = p.matcher(customQuery);
            if (!m.find() || !ALLOWED_GRAPHQL_ROOTS.contains(m.group(1))) {
                throw new AuraHandledException(
                'Custom Insights query must start with one of: '
                + String.join(new List<String>(ALLOWED_GRAPHQL_ROOTS), ', ')
                );
            }
                return customQuery;
            }

            if (queryType == 'loan_summary') {
                // Get the loan number from the Opportunity. createInUwm writes to UWM_Loan_Id__c;
                // UWM_Loan_Number__c is a legacy/alternate field. Read whichever is populated.
                Opportunity opp = [
                SELECT UWM_Loan_Number__c, UWM_Loan_Id__c
                FROM Opportunity
                WHERE Id = :opportunityId
                LIMIT 1
                ];
                String rawLoanNumber = String.isNotBlank(opp.UWM_Loan_Number__c)
                ? opp.UWM_Loan_Number__c
                : opp.UWM_Loan_Id__c;
                if (String.isBlank(rawLoanNumber)) {
                    return null;
                }
                // Sanitize loan number — alphanumeric + hyphens only to prevent GraphQL injection
                String safeLoanNumber = rawLoanNumber.replaceAll('[^A-Za-z0-9\\-]', '');
                // Field names per UWM Insights API V7 doc page 27: LoanRate (not InterestRate),
                // LoanType (string), BaseLoanAmount (decimal). All confirmed against the live schema.
                return '{ Loans (where : { LoanId: {eq: "' +
                safeLoanNumber +
                '"}}) { LoanId PrimaryBorrowerFirstName PrimaryBorrowerLastName ' +
                'BaseLoanAmount LoanRate LoanType } }';
            }

            if (queryType == 'loan_officers') {
                return '{ LoanOfficers { FirstName LastName NMLS Email ActiveFlag } }';
            }

            return customQuery;
            }

            private static Boolean toBool(Object val) {
                if (val == null) return null;
                if (val instanceof Boolean) return (Boolean) val;
                return Boolean.valueOf(String.valueOf(val));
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