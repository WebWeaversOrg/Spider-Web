public with sharing class UwmLoanImportService {
    private static final String NAMED_CREDENTIAL = 'UWM_AWS';

    /**
     * Submits a MISMO 3.4 loan XML to UWM Loan Import API
     */
    public static void submitLoan(String loanXml, String altContactId) {
        // Get broker IDs
        Map<String, Object> ids = UwmBrokerInfoService.getBrokerIds();
        String entityId = String.valueOf(ids.get('EntityId'));
        String contactId = String.valueOf(ids.get('ContactId'));

        HttpRequest req = new HttpRequest();
        req.setEndpoint('callout:' + NAMED_CREDENTIAL + '/loanOrigination/import');
        req.setMethod('POST');
        req.setHeader('EntityId', entityId);
        req.setHeader('ContactId', contactId);
        if (altContactId != null) {
            req.setHeader('AlternativeContactId', altContactId);
        }
        req.setHeader('Content-Type', 'application/xml');
        req.setBody(loanXml);

        Http http = new Http();
        HttpResponse res;

        try {
            res = http.send(req);
            System.debug('UWM Loan Import Response: ' + res.getBody());

            if (res.getStatusCode() == 200) {
                System.debug('Loan imported successfully.');
            } else if (res.getStatusCode() == 429) {
                System.debug('Rate limit exceeded. Wait and retry.');
            } else {
                System.debug('Error importing loan. Status: ' + res.getStatusCode() + ' Body: ' + res.getBody());
            }
        } catch (Exception ex) {
            System.debug('Exception during loan import: ' + ex.getMessage());
        }
    }
}