public with sharing class UWMApiService {
    // ✅ Recommended: use a Named Credential for AWS API Gateway
    // Setup > Named Credentials > External Credentials / Named Credential
    // Name example: UWM_AWS_API
    private static final String NC = 'callout:UWM_AWS';

    public class ApiResult {
        @AuraEnabled public Integer statusCode;
        @AuraEnabled public String body;
        @AuraEnabled public String error;
    }

    public static ApiResult postJson(String path, String jsonBody) {
        return sendRequest('POST', path, jsonBody);
    }

    public static ApiResult getJson(String path) {
        return sendRequest('GET', path, null);
    }

    public static ApiResult putJson(String path, String jsonBody) {
        return sendRequest('PUT', path, jsonBody);
    }

    public static ApiResult deleteJson(String path) {
        return sendRequest('DELETE', path, null);
    }

    private static ApiResult sendRequest(String method, String path, String jsonBody) {
        ApiResult out = new ApiResult();
        Http http = new Http();
        HttpRequest req = new HttpRequest();
        req.setEndpoint(NC + path);
        req.setMethod(method);
        req.setHeader('Content-Type', 'application/json');
        req.setTimeout(60000);

        if (jsonBody != null && (method == 'POST' || method == 'PUT')) {
            req.setBody(jsonBody);
        }

        try {
            HttpResponse res = http.send(req);
            out.statusCode = res.getStatusCode();
            out.body = res.getBody();
            return out;
        } catch (Exception e) {
            out.statusCode = 500;
            out.error = e.getMessage();
            return out;
        }
    }
}