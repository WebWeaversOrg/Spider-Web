public with sharing class LoanTeamController {

    @AuraEnabled(cacheable=true)
    public static Map<Id, String> getUserProfiles(List<Id> userIds) {
        Map<Id, String> result = new Map<Id, String>();
        if (userIds == null || userIds.isEmpty()) return result;

        Set<Id> uniqueIds = new Set<Id>();
        for (Id uid : userIds) {
            if (uid != null) uniqueIds.add(uid);
        }
        if (uniqueIds.isEmpty()) return result;

        for (User u : [SELECT Id, Profile.Name FROM User WHERE Id IN :uniqueIds]) {
            result.put(u.Id, u.Profile.Name);
        }
        return result;
    }
}
