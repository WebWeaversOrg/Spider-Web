public with sharing class AUSController {

    // ─── DTOs matching UWM's standard response envelope ─────────────────
    // UWM wraps all AUS responses in: {result(String), success(Boolean), errorMessage(String), errorMessages(Object[])}
    // The `result` field is often a JSON-encoded string that needs double-parsing.

    public class AUSResponse {
        @AuraEnabled public Boolean ok;
        @AuraEnabled public String message;
        @AuraEnabled public Integer statusCode;
        @AuraEnabled public String rawResponse;
        @AuraEnabled public AUS_Result__c ausRecord;
        @AuraEnabled public String requestId;
        @AuraEnabled public String orderStatus; // InProgress, Completed, Failed
    }

    public class AUSResultsResponse {
        @AuraEnabled public Boolean ok;
        @AuraEnabled public String message;
        @AuraEnabled public String rawResponse;
        @AuraEnabled public String decision;
        @AuraEnabled public String caseNumber;
        @AuraEnabled public String borrowersNames;
        @AuraEnabled public AUS_Result__c ausRecord;
    }

    public class FindingsResponse {
        @AuraEnabled public Boolean ok;
        @AuraEnabled public String message;
        @AuraEnabled public String rawResponse;
        @AuraEnabled public String findingsUrl;
    }

    public class EZFindingsResponse {
        @AuraEnabled public Boolean ok;
        @AuraEnabled public String message;
        @AuraEnabled public String rawResponse;
        @AuraEnabled public String findingsDetailedPdfUrl;
    }

    public class CreditReportResponse {
        @AuraEnabled public Boolean ok;
        @AuraEnabled public String message;
        @AuraEnabled public String rawResponse;
        @AuraEnabled public List<String> creditReportLinks;
    }

    public class CredentialsStatusResponse {
        @AuraEnabled public Boolean ok;
        @AuraEnabled public Boolean hasAccountCredentials;
        @AuraEnabled public Boolean hasIndividualCredentials;
        @AuraEnabled public String message;
        @AuraEnabled public String rawResponse;
    }

    // ─── 1. Free Hard Credit Attestation ────────────────────────────────
    // PUT /aus/free-hard-credit-attestation/{loanNumber}
    // Body: {entityId, contactId, nmlsNumber}
    // Must be called BEFORE ordering AUS with free hard credit.

    @AuraEnabled
    public static AUSResponse attestFreeHardCredit(String loanNumber, Integer entityId, Integer contactId, String nmlsNumber) {
        AUSResponse resp = new AUSResponse();

        if (String.isBlank(loanNumber)) {
            throw new AuraHandledException('Loan number is required for attestation.');
        }

        String payload = JSON.serialize(new Map<String, Object>{
            'entityId'    => entityId,
            'contactId'   => contactId,
            'nmlsNumber'  => nmlsNumber
        });

        String path = '/aus/free-hard-credit-attestation/' + EncodingUtil.urlEncode(loanNumber, 'UTF-8');
        UWMApiService.ApiResult api = UWMApiService.putJson(path, payload);
        resp.statusCode = api.statusCode;
        resp.rawResponse = redactSensitive(api.body);

        Map<String, Object> envelope = parseEnvelope(api.body);
        Boolean success = getBool(envelope, 'success');

        if (api.statusCode != null && api.statusCode >= 200 && api.statusCode < 300 && success == true) {
            resp.ok = true;
            resp.message = 'Attestation confirmed.';
        } else {
            resp.ok = false;
            resp.message = getErrorMessage(envelope, api);
        }

        return resp;
    }

    // ─── 2. AUS Order with Free Hard Credit ─────────────────────────────
    // POST /aus/orders  (proxied via Lambda from: POST /public/v1/deals/loans/{loanNumber}/order-aus-free-hard-pull)
    // Body: {entityId, contactId, nmlsNumber}

    @AuraEnabled
    public static AUSResponse orderAUSWithFreeHardCredit(Id opportunityId, Integer entityId, Integer contactId, String nmlsNumber) {
        AUSResponse resp = new AUSResponse();
        Opportunity opp = queryOpp(opportunityId);

        // Callout FIRST (Salesforce requires callouts before DML)
        String payload = JSON.serialize(new Map<String, Object>{
            'entityId'    => entityId,
            'contactId'   => contactId,
            'nmlsNumber'  => nmlsNumber,
            'loanNumber'  => opp.UWM_Loan_Id__c,
            'action'      => 'orderWithFreeHardCredit'
        });

        UWMApiService.ApiResult api = UWMApiService.postJson('/aus/orders', payload);

        // DML after callout
        AUS_Result__c aus = createAUSRecord(opportunityId, opp.UWM_Loan_Id__c, 'DU', 'Submitted');
        return processOrderResponse(api, aus, resp);
    }

    // ─── 3. AUS Credentials Status ──────────────────────────────────────
    // GET /aus/credentials-status/{entityId}/{loanNumber}
    // Response: {hasAccountCredentials, hasIndividualCredentials, success, errorMessage, errorMessages}

    @AuraEnabled
    public static CredentialsStatusResponse checkCredentialsStatus(String entityId, String loanNumber) {
        CredentialsStatusResponse resp = new CredentialsStatusResponse();

        if (String.isBlank(entityId) || String.isBlank(loanNumber)) {
            resp.ok = false;
            resp.message = 'entityId and loanNumber are required.';
            return resp;
        }

        String path = '/aus/credentials-status/'
        + EncodingUtil.urlEncode(entityId, 'UTF-8') + '/'
        + EncodingUtil.urlEncode(loanNumber, 'UTF-8');
        UWMApiService.ApiResult api = UWMApiService.getJson(path);
        resp.rawResponse = redactSensitive(api.body);

        Map<String, Object> envelope = parseEnvelope(api.body);
        Boolean success = getBool(envelope, 'success');

        if (success == true) {
            resp.ok = true;
            resp.hasAccountCredentials = getBool(envelope, 'hasAccountCredentials');
            resp.hasIndividualCredentials = getBool(envelope, 'hasIndividualCredentials');
            resp.message = (resp.hasAccountCredentials == true || resp.hasIndividualCredentials == true)
            ? 'Valid AUS credentials found.'
            : 'No AUS credentials found for this loan.';
        } else {
            resp.ok = false;
            resp.hasAccountCredentials = false;
            resp.hasIndividualCredentials = false;
            resp.message = getErrorMessage(envelope, api);
        }

        return resp;
    }

    // ─── 4. AUS Order Request ───────────────────────────────────────────
    // POST /aus/orders  (proxied via Lambda from: POST /loan/v2/{loanNumber}/AUS/order)
    // Body: {loanNumber, duCreditRequest{...}, lpCreditRequest{...}, customers[{ssn, id, firstName, lastName, creditRefNum}], reissue, ausCreditType}

    @AuraEnabled
    public static AUSResponse orderAUS(Id opportunityId, String ausType, Map<String, Object> orderParams) {
        AUSResponse resp = new AUSResponse();
        Opportunity opp = queryOpp(opportunityId);

        // Callout FIRST (Salesforce requires callouts before DML)
        Map<String, Object> payload = new Map<String, Object>();
        payload.put('loanNumber', opp.UWM_Loan_Id__c);
        payload.put('action', 'order');
        if (orderParams != null) {
            payload.putAll(orderParams);
        }

        UWMApiService.ApiResult api = UWMApiService.postJson('/aus/orders', JSON.serialize(payload));

        // DML after callout
        AUS_Result__c aus = createAUSRecord(opportunityId, opp.UWM_Loan_Id__c, ausType, 'Submitted');
        return processOrderResponse(api, aus, resp);
    }

    // ─── 5. Save AUS Credentials ────────────────────────────────────────
    // POST /aus/credentials  (proxied from: POST /public/v1/SaveCredentials)
    // Body: {duCreditEntity, creditUsername, creditPassword, ausCreditCredentialsType, entityId}

    @AuraEnabled
    public static AUSResponse saveCredentials(Integer duCreditEntity, String creditUsername, String creditPassword,
    String ausCreditCredentialsType, Integer entityId) {
        AUSResponse resp = new AUSResponse();

        Map<String, Object> payload = new Map<String, Object>{
            'duCreditEntity'            => duCreditEntity,
            'creditUsername'            => creditUsername,
            'creditPassword'            => creditPassword,
            'ausCreditCredentialsType'  => ausCreditCredentialsType,
            'entityId'                  => entityId
        };

        UWMApiService.ApiResult api = UWMApiService.postJson('/aus/credentials', JSON.serialize(payload));
        resp.statusCode = api.statusCode;
        resp.rawResponse = redactSensitive(api.body);

        Map<String, Object> envelope = parseEnvelope(api.body);
        Boolean success = getBool(envelope, 'success');

        if (success == true) {
            resp.ok = true;
            resp.message = 'AUS credentials saved successfully.';
        } else {
            resp.ok = false;
            resp.message = getErrorMessage(envelope, api);
        }

        return resp;
    }

    // ─── 6. AUS Order Status ────────────────────────────────────────────
    // GET /aus/orders/{requestId}/status  (proxied from: GET /loan/v1/{loanNumber}/AUS/status?ausRequestId={requestId})
    // Response result field contains: "InProgress", "Completed", or "Failed"

    @AuraEnabled
    public static AUSResponse getOrderStatus(Id ausResultId) {
        AUSResponse resp = new AUSResponse();

        AUS_Result__c aus = getAusRecord(ausResultId);

        if (String.isBlank(aus.Request_Id__c)) {
            resp.ok = false;
            resp.message = 'No AUS Request ID on this record.';
            return resp;
        }

        String path = '/aus/orders/' + EncodingUtil.urlEncode(aus.Request_Id__c, 'UTF-8') + '/results';
        UWMApiService.ApiResult api = UWMApiService.getJson(path);
        resp.statusCode = api.statusCode;
        resp.rawResponse = redactSensitive(api.body);

        Map<String, Object> envelope = parseEnvelope(api.body);
        Boolean success = getBool(envelope, 'success');
        String resultStr = getStr(envelope, 'result');

        // The result field is a JSON-encoded string like: {"message":"InProgress"} or {"message":"Completed"}
        String statusMessage = parseResultMessage(resultStr);

        Boolean needsUpdate = false;

        if (success == true) {
            resp.ok = true;
            resp.orderStatus = statusMessage;

            if (statusMessage == 'Completed') {
                aus.AUS_Status__c = 'Completed';
                aus.Last_Response_Time__c = System.now();
                resp.message = 'AUS order completed. Retrieve results.';
                needsUpdate = true;
            } else if (statusMessage == 'Failed') {
                aus.AUS_Status__c = 'Failed';
                aus.Last_Response_Time__c = System.now();
                resp.message = 'AUS order failed.';
                needsUpdate = true;
            } else {
                resp.message = 'AUS order is still processing.';
            }
        } else {
            resp.ok = false;
            resp.message = getErrorMessage(envelope, api);
        }

        if (needsUpdate) update aus;
        resp.ausRecord = aus;
        return resp;
    }

    // ─── 7. AUS Results ─────────────────────────────────────────────────
    // GET /aus/orders/{requestId}/results  (proxied from: GET /loan/v1/{loanNumber}/AUS/results?ausRequestId={requestId})
    // Response: massive JSON with RequestId, Output[].AusType, ResultSetValues[], DUResult/LPResult, etc.

    @AuraEnabled
    public static AUSResultsResponse getAUSResults(Id ausResultId) {
        AUSResultsResponse resp = new AUSResultsResponse();

        AUS_Result__c aus = getAusRecord(ausResultId);

        if (String.isBlank(aus.Request_Id__c)) {
            resp.ok = false;
            resp.message = 'No AUS Request ID on this record.';
            return resp;
        }

        String path = '/aus/orders/' + EncodingUtil.urlEncode(aus.Request_Id__c, 'UTF-8') + '/results';
        UWMApiService.ApiResult api = UWMApiService.getJson(path);
        resp.rawResponse = redactSensitive(api.body);

        Map<String, Object> envelope = parseEnvelope(api.body);
        Boolean success = getBool(envelope, 'success');

        if (success == true) {
            resp.ok = true;
            resp.message = 'AUS results retrieved.';

            // The result field contains the full AUS output as a JSON string
            String resultStr = getStr(envelope, 'result');
            if (String.isNotBlank(resultStr)) {
                // Parse the result details — response contains Output[], DUResult/LPResult, BorrowersNames, etc.
                Map<String, Object> resultObj = parseBody(resultStr);
                resp.borrowersNames = getStr(resultObj, 'BorrowersNames');

                // Extract DU decision from Output[0].Response.DisplayValue
                List<Object> outputs = resultObj.containsKey('Output')
                ? (List<Object>) resultObj.get('Output') : new List<Object>();
                if (!outputs.isEmpty()) {
                    Map<String, Object> firstOutput = (Map<String, Object>) outputs[0];
                    Map<String, Object> response = firstOutput.containsKey('Response')
                    ? (Map<String, Object>) firstOutput.get('Response') : null;
                    if (response != null) {
                        resp.decision = getStr(response, 'DisplayValue');
                    }
                    resp.caseNumber = getStr(firstOutput, 'LoanComRequestId');
                }
            }

            aus.Decision__c = resp.decision;
            aus.Case_Number__c = resp.caseNumber;
            aus.AUS_Status__c = 'Completed';
            aus.Last_Response__c = safeForStorage(api.body);
            aus.Last_Response_Time__c = System.now();
            update aus;
            resp.ausRecord = aus;
        } else {
            resp.ok = false;
            resp.message = getErrorMessage(envelope, api);
        }

        return resp;
    }

    // ─── 8. DU/LP Selection ─────────────────────────────────────────────
    // POST /aus/orders with action=select  (proxied from: POST /loan/v1/{loanNumber}/AUS/select)
    // Body: {loanNumber, underwritingMethod}  (DU or LP, max 2 chars)

    @AuraEnabled
    public static AUSResponse selectUnderwritingMethod(String loanNumber, String underwritingMethod) {
        AUSResponse resp = new AUSResponse();

        if (String.isBlank(loanNumber) || String.isBlank(underwritingMethod)) {
            throw new AuraHandledException('Loan number and underwriting method (DU/LP) are required.');
        }

        String payload = JSON.serialize(new Map<String, Object>{
            'loanNumber'        => loanNumber,
            'underwritingMethod' => underwritingMethod,
            'action'            => 'select'
        });

        UWMApiService.ApiResult api = UWMApiService.postJson('/aus/orders', JSON.serialize(payload));
        resp.statusCode = api.statusCode;
        resp.rawResponse = redactSensitive(api.body);

        Map<String, Object> envelope = parseEnvelope(api.body);
        Boolean success = getBool(envelope, 'success');

        if (success == true) {
            resp.ok = true;
            resp.message = underwritingMethod + ' Selection has been saved.';
        } else {
            resp.ok = false;
            resp.message = getErrorMessage(envelope, api);
        }

        return resp;
    }

    // ─── 9. AUS Findings ────────────────────────────────────────────────
    // GET /aus/orders/{requestId}/findings  (proxied from: GET /public/v1/deals/loans/{loanNumber}/automated-underwriting-findings?underwritingMethod={UWMethod})
    // Response: {findingsUrl, success, errorMessage, errorMessages}

    @AuraEnabled
    public static FindingsResponse getAUSFindings(Id ausResultId) {
        FindingsResponse resp = new FindingsResponse();

        AUS_Result__c aus = getAusRecord(ausResultId);

        if (String.isBlank(aus.Request_Id__c)) {
            resp.ok = false;
            resp.message = 'No AUS Request ID on this record.';
            return resp;
        }

        String path = '/aus/orders/' + EncodingUtil.urlEncode(aus.Request_Id__c, 'UTF-8') + '/findings';
        UWMApiService.ApiResult api = UWMApiService.getJson(path);
        resp.rawResponse = redactSensitive(api.body);

        Map<String, Object> envelope = parseEnvelope(api.body);
        Boolean success = getBool(envelope, 'success');

        if (success == true) {
            resp.ok = true;
            resp.findingsUrl = getStr(envelope, 'findingsUrl');
            resp.message = String.isNotBlank(resp.findingsUrl)
            ? 'Findings link retrieved.'
            : 'Findings are not yet available.';

            if (String.isNotBlank(resp.findingsUrl)) {
                aus.Findings_Summary__c = resp.findingsUrl;
                update aus;
            }
        } else {
            resp.ok = false;
            resp.message = getErrorMessage(envelope, api);
        }

        return resp;
    }

    // ─── 10. EZ Findings ────────────────────────────────────────────────
    // GET /aus/orders/{requestId}/ez-findings  (proxied from: GET /public/v1/deals/loans/{loanNumber}/ezfindings-detailed-pdf-link?UnderwritingMethod={UWMethod})
    // Response: {findingsDetailedPdfUrl, success, errorMessage, errorMessages}

    @AuraEnabled
    public static EZFindingsResponse getEZFindings(Id ausResultId) {
        EZFindingsResponse resp = new EZFindingsResponse();

        AUS_Result__c aus = getAusRecord(ausResultId);

        if (String.isBlank(aus.Request_Id__c)) {
            resp.ok = false;
            resp.message = 'No AUS Request ID on this record.';
            return resp;
        }

        String path = '/aus/orders/' + EncodingUtil.urlEncode(aus.Request_Id__c, 'UTF-8') + '/ez-findings';
        UWMApiService.ApiResult api = UWMApiService.getJson(path);
        resp.rawResponse = redactSensitive(api.body);

        Map<String, Object> envelope = parseEnvelope(api.body);
        Boolean success = getBool(envelope, 'success');

        if (success == true) {
            resp.ok = true;
            resp.findingsDetailedPdfUrl = getStr(envelope, 'findingsDetailedPdfUrl');
            resp.message = String.isNotBlank(resp.findingsDetailedPdfUrl)
            ? 'EZ Findings PDF link retrieved.'
            : 'EZ Findings are not yet available for this loan.';

            if (String.isNotBlank(resp.findingsDetailedPdfUrl)) {
                aus.EZ_Findings_URL__c = resp.findingsDetailedPdfUrl;
                update aus;
            }
        } else {
            resp.ok = false;
            resp.message = getErrorMessage(envelope, api);
        }

        return resp;
    }

    // ─── 11. AUS Credit Report ──────────────────────────────────────────
    // GET /aus/orders/{requestId}/credit-report  (proxied from: GET /public/v1/deals/loans/{loanNumber}/aus-credit-report-links?AusMethod={UWMethod})
    // Response: {creditReportLinks[String], success, errorMessage, errorMessages}

    @AuraEnabled
    public static CreditReportResponse getCreditReport(Id ausResultId) {
        CreditReportResponse resp = new CreditReportResponse();
        resp.creditReportLinks = new List<String>();

        AUS_Result__c aus = getAusRecord(ausResultId);

        if (String.isBlank(aus.Request_Id__c)) {
            resp.ok = false;
            resp.message = 'No AUS Request ID on this record.';
            return resp;
        }

        String path = '/aus/orders/' + EncodingUtil.urlEncode(aus.Request_Id__c, 'UTF-8') + '/credit-report';
        UWMApiService.ApiResult api = UWMApiService.getJson(path);
        resp.rawResponse = redactSensitive(api.body);

        Map<String, Object> envelope = parseEnvelope(api.body);
        Boolean success = getBool(envelope, 'success');

        if (success == true) {
            resp.ok = true;

            // creditReportLinks is an array of URL strings
            Object linksObj = envelope.get('creditReportLinks');
            if (linksObj instanceof List<Object>) {
                for (Object link : (List<Object>) linksObj) {
                    if (link != null) {
                        resp.creditReportLinks.add(String.valueOf(link));
                    }
                }
            }

            resp.message = !resp.creditReportLinks.isEmpty()
            ? 'Credit report links retrieved.'
            : 'No credit report links available.';
        } else {
            resp.ok = false;
            resp.message = getErrorMessage(envelope, api);
        }

        return resp;
    }

    // ─── AUS History ────────────────────────────────────────────────────

    @AuraEnabled(cacheable=true)
    public static List<AUS_Result__c> getAUSHistory(Id opportunityId) {
        return [
        SELECT Id, AUS_Type__c, AUS_Status__c, Decision__c, Case_Number__c,
        Request_Id__c, Submission_Timestamp__c, Last_Response_Time__c,
        EZ_Findings_URL__c, Error_Message__c
        FROM AUS_Result__c
        WHERE Opportunity__c = :opportunityId
        ORDER BY Submission_Timestamp__c DESC
        LIMIT 20
        ];
    }

    // ─── Shared helpers ─────────────────────────────────────────────────

    private static Opportunity queryOpp(Id opportunityId) {
        if (opportunityId == null) {
            throw new AuraHandledException('Missing opportunityId');
        }
        Opportunity opp = [SELECT Id, UWM_Loan_Id__c, Name FROM Opportunity WHERE Id = :opportunityId LIMIT 1];
        if (String.isBlank(opp.UWM_Loan_Id__c)) {
            throw new AuraHandledException('This Opportunity has no UWM Loan Number. Complete Loan Import first.');
        }
        return opp;
    }

    /**
    * Single canonical loader for AUS_Result__c. All methods that previously
    * inlined `SELECT ... FROM AUS_Result__c WHERE Id = :ausResultId LIMIT 1`
    * now call this helper. Saves repeated query parsing and gives one place
    * to add fields when new ones are needed.
    */
    private static AUS_Result__c getAusRecord(Id ausResultId) {
        return [
        SELECT Id, Request_Id__c, UWM_Loan_Id__c, AUS_Type__c, AUS_Status__c,
        Decision__c, Case_Number__c, Findings_Summary__c, EZ_Findings_URL__c,
        Last_Response__c, Last_Response_Time__c, Error_Message__c,
        Submission_Timestamp__c, Opportunity__c
        FROM AUS_Result__c
        WHERE Id = :ausResultId
        LIMIT 1
        ];
    }

    /**
    * Strip PII and credentials from any UWM response body before storing it
    * on AUS_Result__c.Last_Response__c or returning it to the LWC via a
    * rawResponse DTO field.
    *
    * What this masks:
    *   • SSNs            (\d{3}-?\d{2}-?\d{4} → ***-**-****)
    *   • Bearer tokens   (Bearer xyz → Bearer [REDACTED])
    *   • OAuth secrets   (any "client_secret":"..." or "password":"..." JSON → [REDACTED])
    *   • EASE tasklist digests in credit-report URLs
    *
    * Pure regex — does not need to fully parse JSON. Designed to be safe
    * when called on partial / malformed bodies.
    */
    private static String redactSensitive(String body) {
        if (String.isBlank(body)) return body;
        String redacted = body;
        // SSN
        redacted = redacted.replaceAll('(\\d{3})-?(\\d{2})-?(\\d{4})', '***-**-****');
        // Bearer tokens
        redacted = redacted.replaceAll('(?i)Bearer\\s+[A-Za-z0-9._\\-]+', 'Bearer [REDACTED]');
        // JSON credential fields — match "key":"value"
        redacted = redacted.replaceAll('(?i)"(password|client_secret|clientSecret|secret|apiKey|api_key|access_token|accessToken|refresh_token|refreshToken)"\\s*:\\s*"[^"]*"',
        '"$1":"[REDACTED]"');
        // EASE credit report tasklist digest query params (treat as session secrets)
        redacted = redacted.replaceAll('(?i)tasklistRequestIdDigest=[A-F0-9]+', 'tasklistRequestIdDigest=[REDACTED]');
        return redacted;
    }

    /**
    * Convenience: redact + truncate to fit a Long Text Area (131072 chars).
    */
    private static String safeForStorage(String body) {
        return truncate(redactSensitive(body), 131072);
    }

    private static AUS_Result__c createAUSRecord(Id oppId, String loanNumber, String ausType, String status) {
        AUS_Result__c aus = new AUS_Result__c();
        aus.Opportunity__c = oppId;
        aus.AUS_Type__c = ausType;
        aus.AUS_Status__c = status;
        aus.UWM_Loan_Id__c = loanNumber;
        aus.Submission_Timestamp__c = System.now();
        insert aus;
        return aus;
    }

    private static AUSResponse processOrderResponse(UWMApiService.ApiResult api, AUS_Result__c aus, AUSResponse resp) {
        resp.statusCode = api.statusCode;
        resp.rawResponse = redactSensitive(api.body);

        Map<String, Object> envelope = parseEnvelope(api.body);
        Boolean success = getBool(envelope, 'success');

        if (success == true) {
            // Parse the result string — UWM encodes it as: {"message":"AUS has been ordered...", "requestId":123456}
            String resultStr = getStr(envelope, 'result');
            Map<String, Object> resultObj = parseBody(resultStr);
            String reqId = getStr(resultObj, 'requestId');

            aus.Request_Id__c = reqId;
            aus.AUS_Status__c = 'Processing';
            aus.Last_Response__c = safeForStorage(api.body);
            update aus;

            resp.ok = true;
            resp.requestId = reqId;
            resp.ausRecord = aus;
            resp.message = 'AUS order submitted. Poll for status.';
        } else {
            aus.AUS_Status__c = 'Failed';
            aus.Error_Message__c = truncate(getErrorMessage(envelope, api), 255);
            aus.Last_Response__c = safeForStorage(api.body);
            update aus;

            resp.ok = false;
            resp.ausRecord = aus;
            resp.message = getErrorMessage(envelope, api);
        }

        return resp;
    }

    // Parse UWM's standard response envelope: {result, success, errorMessage, errorMessages}
    private static Map<String, Object> parseEnvelope(String body) {
        if (String.isBlank(body)) return new Map<String, Object>();
        try {
            return (Map<String, Object>) JSON.deserializeUntyped(body);
        } catch (Exception e) {
            return new Map<String, Object>();
        }
    }

    // Parse a nested JSON string (the `result` field is often double-encoded)
    private static Map<String, Object> parseBody(String body) {
        if (String.isBlank(body)) return new Map<String, Object>();
        try {
            return (Map<String, Object>) JSON.deserializeUntyped(body);
        } catch (Exception e) {
            return new Map<String, Object>();
        }
    }

    // Extract the "message" from a result string like: {"message":"InProgress"}
    private static String parseResultMessage(String resultStr) {
        Map<String, Object> parsed = parseBody(resultStr);
        return getStr(parsed, 'message');
    }

    private static String getStr(Map<String, Object> m, String key) {
        if (m == null) return '';
        Object val = m.get(key);
        return val != null ? String.valueOf(val) : '';
    }

    private static Boolean getBool(Map<String, Object> m, String key) {
        if (m == null) return null;
        Object val = m.get(key);
        if (val instanceof Boolean) return (Boolean) val;
        return null;
    }

    private static String getErrorMessage(Map<String, Object> envelope, UWMApiService.ApiResult api) {
        String errMsg = getStr(envelope, 'errorMessage');
        if (String.isNotBlank(errMsg)) return errMsg;

        Object errMsgs = envelope.get('errorMessages');
        if (errMsgs instanceof List<Object>) {
            List<Object> msgs = (List<Object>) errMsgs;
            if (!msgs.isEmpty()) return String.valueOf(msgs[0]);
        }

        // Fallback: parse result field for error message
        String resultStr = getStr(envelope, 'result');
        String resultMsg = parseResultMessage(resultStr);
        if (String.isNotBlank(resultMsg)) return resultMsg;

        return api.error != null ? api.error : 'Request failed (HTTP ' + api.statusCode + ')';
    }

    private static String truncate(String val, Integer maxLen) {
        if (val == null) return null;
        return val.length() > maxLen ? val.substring(0, maxLen) : val;
    }
}