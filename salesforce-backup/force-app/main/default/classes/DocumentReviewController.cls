public with sharing class DocumentReviewController {

    @AuraEnabled
    public static String getDecision(String contentDocumentId) {
        List<Document_Review__c> existing = [
            SELECT Decision__c
            FROM Document_Review__c
            WHERE Content_Document_Id__c = :contentDocumentId
              AND Is_Decision__c = true
            LIMIT 1
        ];
        return existing.isEmpty() ? 'Pending' : (existing[0].Decision__c != null ? existing[0].Decision__c : 'Pending');
    }

    @AuraEnabled
    public static void setDecision(String contentDocumentId, String decision) {
        List<Document_Review__c> existing = [
            SELECT Id, Decision__c
            FROM Document_Review__c
            WHERE Content_Document_Id__c = :contentDocumentId
              AND Is_Decision__c = true
            LIMIT 1
        ];
        if (!existing.isEmpty()) {
            existing[0].Decision__c = decision;
            existing[0].Reviewer__c = UserInfo.getUserId();
            update existing[0];
        } else {
            Document_Review__c dr = new Document_Review__c();
            dr.Content_Document_Id__c = contentDocumentId;
            dr.Decision__c = decision;
            dr.Is_Decision__c = true;
            dr.Reviewer__c = UserInfo.getUserId();
            insert dr;
        }
    }

    @AuraEnabled(cacheable=true)
    public static List<Document_Review__c> getNotes(String contentDocumentId) {
        return [
            SELECT Id, Note__c, Reviewer__c, Reviewer__r.Name, CreatedDate
            FROM Document_Review__c
            WHERE Content_Document_Id__c = :contentDocumentId
              AND Is_Decision__c = false
            ORDER BY CreatedDate DESC
            LIMIT 100
        ];
    }

    @AuraEnabled
    public static void addNote(String contentDocumentId, String note) {
        Document_Review__c dr = new Document_Review__c();
        dr.Content_Document_Id__c = contentDocumentId;
        dr.Note__c = note;
        dr.Is_Decision__c = false;
        dr.Reviewer__c = UserInfo.getUserId();
        insert dr;
    }
}
