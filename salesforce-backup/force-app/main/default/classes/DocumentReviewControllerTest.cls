@isTest
private class DocumentReviewControllerTest {

    /**
    * Use plausible ContentDocument-style ids. The controller treats the value
    * as the lookup key for Document_Review__c.Content_Document_Id__c.
    */
    private static final String DOC_ID_1 = '069000000000001AAA';
    private static final String DOC_ID_2 = '069000000000002AAA';
    private static final String DOC_ID_3 = '069000000000003AAA';

    /**
    * Query helper for decision rows.
    */
    private static List<Document_Review__c> getDecisionRows(String contentDocumentId) {
        return [
        SELECT Id, Content_Document_Id__c, Decision__c, Is_Decision__c, Reviewer__c
        FROM Document_Review__c
        WHERE Content_Document_Id__c = :contentDocumentId
        AND Is_Decision__c = true
        ORDER BY CreatedDate DESC
        ];
    }

    /**
    * Query helper for note rows.
    */
    private static List<Document_Review__c> getNoteRows(String contentDocumentId) {
        return [
        SELECT Id, Note__c, Is_Decision__c, Reviewer__c, CreatedDate
        FROM Document_Review__c
        WHERE Content_Document_Id__c = :contentDocumentId
        AND Is_Decision__c = false
        ORDER BY CreatedDate DESC
        ];
    }

    @isTest
    static void testGetDecision_WhenNoDecisionExists_ReturnsPending() {
        Test.startTest();
        String decision = DocumentReviewController.getDecision(DOC_ID_1);
        Test.stopTest();

        System.assertEquals('Pending', decision);
    }

    @isTest
    static void testSetDecision_InsertsNewDecisionRow() {
        Test.startTest();
        DocumentReviewController.setDecision(DOC_ID_1, 'Approved');
        Test.stopTest();

        String decision = DocumentReviewController.getDecision(DOC_ID_1);
        System.assertEquals('Approved', decision);

        List<Document_Review__c> rows = getDecisionRows(DOC_ID_1);
        System.assertEquals(1, rows.size(), 'A new decision row should be inserted.');
        System.assertEquals(true, rows[0].Is_Decision__c);
        System.assertEquals('Approved', rows[0].Decision__c);
        System.assertEquals(UserInfo.getUserId(), rows[0].Reviewer__c);
    }

    @isTest
    static void testSetDecision_UpdatesExistingDecisionRow() {
        // First insert the decision.
        DocumentReviewController.setDecision(DOC_ID_2, 'Pending');

        Test.startTest();
        // Then update the same decision row.
        DocumentReviewController.setDecision(DOC_ID_2, 'Declined');
        Test.stopTest();

        List<Document_Review__c> rows = getDecisionRows(DOC_ID_2);
        System.assertEquals(1, rows.size(), 'The controller should update, not insert a duplicate decision row.');
        System.assertEquals('Declined', rows[0].Decision__c);
        System.assertEquals(UserInfo.getUserId(), rows[0].Reviewer__c);

        String decision = DocumentReviewController.getDecision(DOC_ID_2);
        System.assertEquals('Declined', decision);
    }

    @isTest
    static void testGetNotes_WhenNoNotesExist_ReturnsEmptyList() {
        Test.startTest();
        List<Document_Review__c> notes = DocumentReviewController.getNotes(DOC_ID_3);
        Test.stopTest();

        System.assertEquals(0, notes.size());
    }

    @isTest
    static void testAddNote_AndGetNotes_ReturnNewestFirst() {
        // Insert two notes through the controller so the test exercises addNote().
        DocumentReviewController.addNote(DOC_ID_3, 'First note');
        DocumentReviewController.addNote(DOC_ID_3, 'Second note');

        // Reorder CreatedDate deterministically so the DESC ordering assertion
        // is stable regardless of test execution timing.
        List<Document_Review__c> inserted = [
        SELECT Id, Note__c
        FROM Document_Review__c
        WHERE Content_Document_Id__c = :DOC_ID_3
        AND Is_Decision__c = false
        ORDER BY CreatedDate ASC
        ];
        System.assertEquals(2, inserted.size());

        Id firstId;
        Id secondId;
        for (Document_Review__c row : inserted) {
            if (row.Note__c == 'First note') {
                firstId = row.Id;
            } else if (row.Note__c == 'Second note') {
                secondId = row.Id;
            }
        }

        System.assertNotEquals(null, firstId);
        System.assertNotEquals(null, secondId);

        Test.setCreatedDate(firstId, System.now().addMinutes(-10));
        Test.setCreatedDate(secondId, System.now().addMinutes(-1));

        Test.startTest();
        List<Document_Review__c> notes = DocumentReviewController.getNotes(DOC_ID_3);
        Test.stopTest();

        System.assertEquals(2, notes.size(), 'Both notes should be returned.');
        System.assertEquals('Second note', notes[0].Note__c, 'Newest note should be first.');
        System.assertEquals('First note', notes[1].Note__c, 'Older note should be second.');
        System.assertEquals(UserInfo.getUserId(), notes[0].Reviewer__c);
        System.assertEquals(UserInfo.getUserId(), notes[1].Reviewer__c);

        List<Document_Review__c> stored = getNoteRows(DOC_ID_3);
        System.assertEquals(false, stored[0].Is_Decision__c);
        System.assertEquals(false, stored[1].Is_Decision__c);
    }
}
