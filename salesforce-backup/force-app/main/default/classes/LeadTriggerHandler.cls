/**
 * LeadTriggerHandler
 *
 * Keeps Sales Director aligned with the selected LO's User.Manager.
 */
public with sharing class LeadTriggerHandler {

    private static Id miladUserId;

    private static Id getMiladUserId() {
        if (miladUserId != null) return miladUserId;
        try {
            miladUserId = [
                SELECT Id
                FROM User
                WHERE Username = 'mromaya@axenmortgage.com'
                LIMIT 1
            ].Id;
        } catch (Exception e) {
            miladUserId = null;
        }
        return miladUserId;
    }

    public static void handleBeforeUpsert(List<Lead> newList, Map<Id, Lead> oldMap) {
        Set<Id> loIds = new Set<Id>();

        for (Lead leadRecord : newList) {
            Lead oldLead = oldMap == null ? null : oldMap.get(leadRecord.Id);
            Boolean loChanged = oldLead == null || leadRecord.LO__c != oldLead.LO__c;
            Boolean needsBackfill = leadRecord.LO__c != null && leadRecord.Sales_Director__c == null;

            if ((loChanged || needsBackfill) && leadRecord.LO__c != null) {
                loIds.add(leadRecord.LO__c);
            }
        }

        Map<Id, User> loanOfficers = loIds.isEmpty()
            ? new Map<Id, User>()
            : new Map<Id, User>([
                SELECT Id, ManagerId
                FROM User
                WHERE Id IN :loIds
            ]);

        for (Lead leadRecord : newList) {
            Lead oldLead = oldMap == null ? null : oldMap.get(leadRecord.Id);
            Boolean loChanged = oldLead == null || leadRecord.LO__c != oldLead.LO__c;
            Boolean needsBackfill = leadRecord.LO__c != null && leadRecord.Sales_Director__c == null;

            if (leadRecord.LO__c == null) {
                if (oldLead != null && oldLead.LO__c != null) {
                    leadRecord.Sales_Director__c = null;
                }
                continue;
            }

            if (!loChanged && !needsBackfill) {
                continue;
            }

            User loanOfficer = loanOfficers.get(leadRecord.LO__c);
            Id salesDirectorId = loanOfficer == null ? null : loanOfficer.ManagerId;
            if (salesDirectorId == null && loanOfficer != null) {
                salesDirectorId = getMiladUserId();
            }
            leadRecord.Sales_Director__c = salesDirectorId;
        }
    }
}
