/**
 * CreditPullEmailHandler
 *
 * Inbound Email Handler that processes credit pull notification emails.
 * When the boss receives a credit pull email and forwards it to this
 * Email Service address, it looks up the matching Opportunity by
 * borrower name or loan number and sets Credit_Pulled__c = true,
 * which triggers the stage advancement to "Credit Pulled".
 *
 * Setup: Email Services → New Email Service → Apex Class = CreditPullEmailHandler
 * Then give the generated email address to the boss to forward credit pull emails to.
 */
global class CreditPullEmailHandler implements Messaging.InboundEmailHandler {

    global Messaging.InboundEmailResult handleInboundEmail(
        Messaging.InboundEmail email,
        Messaging.InboundEnvelope envelope
    ) {
        Messaging.InboundEmailResult result = new Messaging.InboundEmailResult();
        result.success = true;

        try {
            String body = email.plainTextBody != null ? email.plainTextBody : '';
            String subject = email.subject != null ? email.subject : '';
            String combined = subject + ' ' + body;

            // Try to find a UWM loan number in the email (7-10 digit number)
            Pattern loanPattern = Pattern.compile('\\b(\\d{7,10})\\b');
            Matcher m = loanPattern.matcher(combined);

            Opportunity opp;

            if (m.find()) {
                String loanNumber = m.group(1);
                List<Opportunity> opps = [
                    SELECT Id, StageName, Credit_Pulled__c
                    FROM Opportunity
                    WHERE (UWM_Loan_ID__c = :loanNumber
                       OR UWM_Loan_Number__c = :loanNumber)
                      AND IsClosed = false
                    LIMIT 1
                ];
                if (!opps.isEmpty()) opp = opps[0];
            }

            // Fallback: try matching by borrower name in subject line
            if (opp == null) {
                // Search for open opps where the name appears in the email
                List<Opportunity> nameMatches = [
                    SELECT Id, Name, StageName, Credit_Pulled__c
                    FROM Opportunity
                    WHERE StageName = 'File Import'
                      AND IsClosed = false
                    ORDER BY CreatedDate DESC
                    LIMIT 50
                ];
                String lowerCombined = combined.toLowerCase();
                for (Opportunity o : nameMatches) {
                    if (o.Name != null && lowerCombined.contains(o.Name.toLowerCase().replace(' loan', ''))) {
                        opp = o;
                        break;
                    }
                }
            }

            if (opp != null && opp.Credit_Pulled__c != true) {
                opp.Credit_Pulled__c = true;
                update opp;
                System.debug('CreditPullEmailHandler: Credit pulled for Opp ' + opp.Id);
            }
        } catch (Exception e) {
            System.debug(LoggingLevel.ERROR, 'CreditPullEmailHandler error: ' + e.getMessage());
            // Don't fail the email — just log the error
        }

        return result;
    }
}
