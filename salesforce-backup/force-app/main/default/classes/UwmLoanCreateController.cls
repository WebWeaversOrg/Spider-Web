/**
 * UwmLoanCreateController
 *
 * Apex controller for the UWM Loan Create LWC. Handles readiness checking,
 * UWM loan-import submission, and Lead-to-Opportunity conversion.
 *
 * Flow:
 *   1. Guard checks (already converted, duplicate txn, in-progress)
 *   2. Readiness check (all required fields present)
 *   3. HTTP POST to AWS loan-import Lambda
 *   4. Pre-conversion Lead update (stamps txnId + Company before convertLead)
 *   5. Database.convertLead → Opportunity
 *   6. Opportunity update (stamps UWM fields + RecordType post-conversion)
 */
public with sharing class UwmLoanCreateController {

    // ── Endpoint ──────────────────────────────────────────────────────────
    private static final String  NAMED_CREDENTIAL   = 'callout:UWM_AWS';
    private static final String  LOAN_IMPORT_PATH   = '/loan-import';
    private static final Integer CALLOUT_TIMEOUT_MS = 120000;

    // ── Error truncation limits ───────────────────────────────────────────
    private static final Integer UI_ERROR_MAX_LEN = 1500;
    private static final Integer DB_ERROR_MAX_LEN = 32000;

    // ── Submission status values ──────────────────────────────────────────
    private static final String STATUS_SUBMITTING      = 'Submitting';
    private static final String STATUS_PENDING_WEBHOOK = 'Pending Webhook';
    private static final String STATUS_SUCCESS         = 'Success';
    private static final String STATUS_FAILED          = 'Failed';

    // ── Hardcoded broker / LO / company context ───────────────────────────
    private static final String LOAN_ORIGINATOR_TYPE_BROKER        = 'Broker';
    private static final String LOAN_ORIGINATOR_TYPE_CORRESPONDENT = 'Correspondent';
    private static final String CORRESPONDENT_REASON_HELOC         = 'WarehouseLineProductTypeNotAllowed';

    private static final String HARDCODED_LO_FIRST_NAME = 'Milad';
    private static final String HARDCODED_LO_LAST_NAME  = 'Romaya';
    private static final String HARDCODED_LO_USERNAME   = 'mromaya@nexamortgage.com';
    private static final String HARDCODED_LO_NMLS       = '1585131';

    private static final String HARDCODED_COMPANY_NAME  = 'NEXA Mortgage';
    private static final String HARDCODED_COMPANY_NMLS  = '1660690';

    private static final String HARDCODED_LEAD_COMPANY  = 'AZ554L';
    private static final String HARDCODED_ALIAS         = 'NEXA Mortgage, LLC';
    private static final String LEAD_ALIAS_FIELD_API    = 'Broker_Alias__c';

    // ── Custom field API names ────────────────────────────────────────────
    private static final String FIELD_LEAD_STATUS            = 'UWM_Submission_Status__c';
    private static final String FIELD_LEAD_TXN_ID            = 'UWM_Transaction_Id__c';
    private static final String FIELD_LEAD_LOAN_ID           = 'UWM_Loan_Id__c';
    private static final String FIELD_LEAD_LOAN_URL          = 'UWM_Loan_Url__c';
    private static final String FIELD_LEAD_LAST_ERROR        = 'UWM_Last_Error__c';
    private static final String FIELD_LEAD_LAST_SUBMITTED_AT = 'UWM_Last_Submitted_At__c';

    private static final String FIELD_OPP_STATUS     = 'UWM_Submission_Status__c';
    private static final String FIELD_OPP_TXN_ID     = 'UWM_Transaction_Id__c';
    private static final String FIELD_OPP_LOAN_ID    = 'UWM_Loan_Id__c';
    private static final String FIELD_OPP_LOAN_URL   = 'UWM_Loan_Url__c';
    private static final String FIELD_OPP_LAST_ERROR = 'UWM_Last_Error__c';

    // ── Source field candidates (first non-blank value wins) ──────────────
    private static final List<String> FIELDS_FIRST_NAME   = new List<String>{ 'App_FName__c' };
    private static final List<String> FIELDS_LAST_NAME    = new List<String>{ 'App_LName__c' };
    private static final List<String> FIELDS_EMAIL        = new List<String>{ 'App_Email_Address__c',     'Borrower_Email__c'                                                 };
    // Readiness checks the primary borrower's "Other Phone" field
    // (Preferred_Number_Phone__c, label "Other Phone") — NOT the standard Lead.Phone,
    // which is used for other Nexa workflows and shouldn't gate UWM submission.
    private static final List<String> FIELDS_PHONE        = new List<String>{ 'Preferred_Number_Phone__c','App_Phone_Number__c',     'Borrower_Phone__c'                     };
    private static final List<String> FIELDS_SSN          = new List<String>{ 'App_Social_Security__c',   'Borrower_SSN__c',         'SSN__c'                                };
    private static final List<String> FIELDS_DOB          = new List<String>{ 'App_Date_Of_Birth__c',     'App_DOB__c',              'Borrower_Date_Of_Birth__c', 'Borrower_DOB__c', 'Date_of_Birth__c', 'DOB__c' };
    // The prod NewLeadPage edits the Subject_Property_Address__c compound field.
    // Read the __s component fields FIRST — these are queryable like regular
    // fields and always reflect what's in the compound. Legacy per-piece fields
    // (Subject_Street_Address__c, Subject_City__c, State__c, postal_code__c)
    // stay in the chain as fallbacks for leads that predate the compound field.
    private static final List<String> FIELDS_STREET       = new List<String>{ 'Subject_Property_Address__Street__s',     'Subject_Street_Address__c','Property_Street__c'                                            };
    private static final List<String> FIELDS_CITY         = new List<String>{ 'Subject_Property_Address__City__s',       'Subject_City__c',          'Property_City__c'                                                  };
    private static final List<String> FIELDS_STATE        = new List<String>{ 'Subject_Property_Address__StateCode__s',  'State__c',                 'Subject_State__c'                                                  };
    private static final List<String> FIELDS_ZIP          = new List<String>{ 'Subject_Property_Address__PostalCode__s', 'postal_code__c',           'Property_Postal_Code__c', 'Subject_Postal_Code__c'                };
    // The deployed prod Lead page uses Subject_Property_Orignal_Purchase_Price__c
    // (note: UWM schema misspells "Orignal" — we match the actual deployed field).
    private static final List<String> FIELDS_ORIG_COST    = new List<String>{ 'Subject_Property_Orignal_Purchase_Price__c','PropertyOriginalCostAmount__c','Property_Original_Cost_Amount__c','OriginalPurchasePrice__c','Original_Purchase_Price__c','PurchasePrice__c','Purchase_Price__c','SalesContractAmount__c','Sales_Contract_Amount__c' };
    private static final List<String> FIELDS_LOAN_PURPOSE = new List<String>{ 'Loan_Req_Type__c',         'Loan_Purpose__c',         'LoanPurpose__c',          'Purpose__c' };
    private static final List<String> FIELDS_CREDIT_SCORE = new List<String>{ 'App_Credit_Score__c',      'Credit_Score__c',         'Middle_Credit_Score__c',  'CreditScore__c', 'FICO__c' };
    private static final List<String> FIELDS_CLOSE_DATE   = new List<String>{ 'Estimated_Closing_Date__c','Loan_Estimated_Closing_Date__c','EstimatedClosingDate__c','Close_Date__c','Closing_Date__c' };
    private static final List<String> FIELDS_LOAN_AMOUNT  = new List<String>{ 'Base_Loan_Amount__c',      'Loan_Amount__c',          'Requested_Loan_Amount__c'              };
    private static final List<String> FIELDS_NOTE_RATE    = new List<String>{ 'Note_Rate__c',             'Interest_Rate__c',        'Note_Rate_Percent__c'                  };
    private static final List<String> FIELDS_YEAR_BUILT   = new List<String>{ 'Year_Built__c',            'Property_Year_Built__c',  'Subject_Property_Year_Built__c'        };
    private static final List<String> FIELDS_OCCUPANCY    = new List<String>{ 'Property_Use__c',          'Occupancy_Type__c',        'Subject_Property_Occupancy__c'        };

    // =====================================================================
    // DTOs
    // =====================================================================

    public class ChecklistItem {
        @AuraEnabled public String  key;
        @AuraEnabled public String  label;
        @AuraEnabled public Boolean passed;
        @AuraEnabled public String  help;
        public ChecklistItem(String key, String label, Boolean passed, String help) {
            this.key = key; this.label = label; this.passed = passed; this.help = help;
        }
    }

    public class ReadinessResult {
        @AuraEnabled public Boolean             ready;
        @AuraEnabled public String              message;
        @AuraEnabled public List<String>        missing;
        @AuraEnabled public List<ChecklistItem> checklist;
    }

    public class ChecklistWrapper {
        @AuraEnabled public List<ChecklistItem> checklist            { get; set; }
        @AuraEnabled public Map<String, Id>     combinedIds          { get; set; }
        @AuraEnabled public String              uwmTransactionId     { get; set; }
        @AuraEnabled public String              uwmLoanId            { get; set; }
        @AuraEnabled public String              uwmLoanUrl           { get; set; }
        @AuraEnabled public Boolean             loanNumberPendingWebhook { get; set; }
        @AuraEnabled public Boolean             success              { get; set; }
        @AuraEnabled public String              message              { get; set; }
        @AuraEnabled public String              rawError             { get; set; }
        @AuraEnabled public Id                  opportunityId        { get; set; }

        public ChecklistWrapper() {
            checklist = new List<ChecklistItem>();
            combinedIds = new Map<String, Id>();
            success = false;
            loanNumberPendingWebhook = false;
        }
    }

    // Internal: resolved field + raw value pair
    private class ResolvedField {
        public String fieldApiName;
        public Object rawValue;
        public ResolvedField(String f, Object v) { fieldApiName = f; rawValue = v; }
    }

    // Internal: normalized payload bundle built from Lead fields
    private class SubmissionBundle {
        public Map<String, Object> borrower    = new Map<String, Object>();
        public Map<String, Object> property    = new Map<String, Object>();
        public Map<String, Object> loan        = new Map<String, Object>();
        public Map<String, Object> loanOfficer = new Map<String, Object>();
        public Map<String, Object> company     = new Map<String, Object>();

        public String  borrowerFirstName;
        public String  borrowerLastName;
        public String  borrowerEmail;
        public String  borrowerPhone;
        public String  borrowerDobIso;
        public String  borrowerSsnDigits;

        public String  propertyStreet;
        public String  propertyCity;
        public String  propertyState;
        public String  propertyZip;
        public String  occupancyType;
        public String  normalizedPropertyOriginalCostAmount;

        public String  rawLoanPurposeSelection;
        public Boolean isHelocSelection;
        public String  normalizedLoanPurpose;
        public String  effectiveLoanOriginatorType;
        public String  effectiveCorrespondentReason;

        public Decimal normalizedCreditScore;
        public String  normalizedEstimatedClosingDateIso;
        public String  normalizedApplicationReceivedDateIso;
        public String  normalizedBaseLoanAmount;
        public String  normalizedNoteRatePercent;
        public String  propertyYearBuilt;
    }

    // =====================================================================
    // Public AuraEnabled methods
    // =====================================================================

    @AuraEnabled
    public static ReadinessResult checkReadiness(Id leadId) {
        return evaluateReadiness(getLeadForUi(leadId));
    }

    @AuraEnabled(cacheable=true)
    public static ChecklistWrapper refreshChecklist(Id leadId) { return buildChecklistWrapper(leadId); }

    @AuraEnabled(cacheable=true)
    public static ChecklistWrapper reloadAll(Id leadId) { return buildChecklistWrapper(leadId); }

    @AuraEnabled
    public static String testCall() { return 'OK'; }

    @AuraEnabled
    public static ChecklistWrapper createInUwm(Id leadId, Boolean forceHeloc) {
        ChecklistWrapper wrapper = new ChecklistWrapper();
        wrapper.combinedIds.put('LeadId', leadId);

        Lead l = getLeadForCreate(leadId);

        // Already converted — return existing Opportunity
        if (l.IsConverted && l.ConvertedOpportunityId != null) {
            wrapper.success              = true;
            wrapper.opportunityId        = l.ConvertedOpportunityId;
            wrapper.uwmTransactionId     = getString(l, FIELD_LEAD_TXN_ID);
            wrapper.uwmLoanId            = getString(l, FIELD_LEAD_LOAN_ID);
            wrapper.uwmLoanUrl           = getString(l, FIELD_LEAD_LOAN_URL);
            wrapper.loanNumberPendingWebhook = !isBlank(wrapper.uwmTransactionId) && isBlank(wrapper.uwmLoanId);
            wrapper.checklist            = buildChecklist(l);
            wrapper.message              = 'Lead is already converted. Opening existing Opportunity.';
            wrapper.combinedIds.put('OpportunityId', l.ConvertedOpportunityId);
            return wrapper;
        }

        // Duplicate submission guard
        if (!isBlank(getString(l, FIELD_LEAD_TXN_ID)) || !isBlank(getString(l, FIELD_LEAD_LOAN_ID))) {
            wrapper.checklist                = buildChecklist(l);
            wrapper.uwmTransactionId         = getString(l, FIELD_LEAD_TXN_ID);
            wrapper.uwmLoanId                = getString(l, FIELD_LEAD_LOAN_ID);
            wrapper.uwmLoanUrl               = getString(l, FIELD_LEAD_LOAN_URL);
            wrapper.loanNumberPendingWebhook = !isBlank(wrapper.uwmTransactionId) && isBlank(wrapper.uwmLoanId);
            wrapper.message                  = 'Blocked: Lead already has a UWM transaction or loan.';
            return wrapper;
        }

        // In-progress guard
        if (STATUS_SUBMITTING == getString(l, FIELD_LEAD_STATUS)) {
            wrapper.checklist = buildChecklist(l);
            wrapper.message   = 'Blocked: Submission already in progress.';
            return wrapper;
        }

        // Readiness check
        SubmissionBundle bundle    = buildSubmissionBundle(l);
        // When the LO explicitly selected "UWM (HELOC)" in the lender picker,
        // force HELOC mode regardless of Loan_Req_Type__c value. This ensures
        // broker routing (loanOriginatorType=Broker) activates reliably.
        if (forceHeloc == true) {
            bundle.isHelocSelection             = true;
            bundle.effectiveLoanOriginatorType  = LOAN_ORIGINATOR_TYPE_BROKER;
            bundle.effectiveCorrespondentReason = CORRESPONDENT_REASON_HELOC;
        }
        ReadinessResult  readiness = evaluateReadiness(l, bundle);
        wrapper.checklist = readiness.checklist;
        if (!readiness.ready) {
            wrapper.message  = readiness.message;
            wrapper.rawError = readiness.missing != null ? String.join(readiness.missing, ', ') : null;
            return wrapper;
        }

        // ── HTTP callout ──────────────────────────────────────────────────
        try {
            HttpResponse res          = new Http().send(buildLoanImportRequest(leadId, bundle));
            Integer      statusCode   = res.getStatusCode();
            String       responseBody = res.getBody();

            if (String.isBlank(responseBody)) {
                return failLead(l, wrapper, 'AWS returned an empty response body.', null);
            }

            Map<String, Object> awsResp       = parseJsonObject(responseBody);
            String              backendMessage = extractBackendMessage(awsResp);

            if (statusCode < 200 || statusCode >= 300 || responseIndicatesFailure(awsResp)) {
                return failLead(l, wrapper,
                    firstNonBlank(new List<String>{ sanitizeForUi(backendMessage), 'AWS loan-import returned an error.' }),
                    sanitizeForUi('HTTP ' + statusCode + ' | ' + responseBody));
            }

            String transactionId = extractTransactionId(awsResp);
            String uwmLoanId     = extractUwmLoanId(awsResp);
            String loanUrl       = extractLoanUrl(awsResp);
            String obfLoanRecordId  = extractObfuscatedLoanRecordId(awsResp);
            String obfLenderDbId    = extractObfuscatedLenderDatabaseId(awsResp);

            if (isBlank(transactionId)) {
                return failLead(l, wrapper,
                    'AWS response did not include a usable transaction identifier.',
                    sanitizeForUi(responseBody));
            }

            wrapper.uwmTransactionId         = transactionId;
            wrapper.uwmLoanId                = uwmLoanId;
            wrapper.uwmLoanUrl               = loanUrl;
            wrapper.loanNumberPendingWebhook = isBlank(uwmLoanId);

            String effectiveStatus = isBlank(uwmLoanId) ? STATUS_PENDING_WEBHOOK : STATUS_SUCCESS;

            // ── Pre-conversion Lead update ────────────────────────────────
            // Database.convertLead reads from the DB record, not the
            // in-memory SObject. We persist Company (required on Lead) and
            // txnId now so the webhook handler can match during conversion.
            Lead preConvert = new Lead(Id = l.Id);
            preConvert.Company = HARDCODED_LEAD_COMPANY;
            // Copy App_ fields to standard fields so they map to Contact during conversion.
            // Use String.valueOf() instead of (String) cast: App_Phone_Number__c is a numeric
            // field type in some orgs, so a direct cast throws "Invalid conversion from
            // runtime type Decimal to String".
            Object appEmailObj = l.get('App_Email_Address__c');
            String appEmail = appEmailObj == null ? null : String.valueOf(appEmailObj);
            if (!isBlank(appEmail)) { preConvert.Email = appEmail; }
            Object appPhoneObj = l.get('App_Phone_Number__c');
            String appPhone = appPhoneObj == null ? null : String.valueOf(appPhoneObj);
            if (!isBlank(appPhone)) { preConvert.Phone = appPhone; }
            Object appFirstObj = l.get('App_FName__c');
            String appFirst = appFirstObj == null ? null : String.valueOf(appFirstObj);
            if (!isBlank(appFirst)) { preConvert.FirstName = appFirst; }
            Object appLastObj = l.get('App_LName__c');
            String appLast = appLastObj == null ? null : String.valueOf(appLastObj);
            if (!isBlank(appLast)) { preConvert.LastName = appLast; }
            putIfExists(preConvert, LEAD_ALIAS_FIELD_API,         HARDCODED_ALIAS);
            putIfExists(preConvert, FIELD_LEAD_TXN_ID,            transactionId);
            putIfExists(preConvert, FIELD_LEAD_LOAN_ID,           uwmLoanId);
            putIfExists(preConvert, FIELD_LEAD_LOAN_URL,          loanUrl);
            putIfExists(preConvert, FIELD_LEAD_LAST_SUBMITTED_AT, System.now());
            putIfExists(preConvert, FIELD_LEAD_STATUS,            STATUS_SUBMITTING);
            update preConvert;

            System.debug(LoggingLevel.INFO,
                'UwmLoanCreateController: pre-conversion update done | leadId=' + l.Id + ' | txnId=' + transactionId);

            // ── Lead → Opportunity conversion ─────────────────────────────
            Id oppId = convertLeadToOpportunitySafe(l, wrapper.combinedIds);

            if (oppId == null) {
                String convErr = getString(l, FIELD_LEAD_LAST_ERROR);
                putIfExists(l, FIELD_LEAD_STATUS, STATUS_FAILED);
                putIfExists(l, FIELD_LEAD_LAST_ERROR, sanitizeForStorage(
                    firstNonBlank(new List<String>{ convErr, 'UWM import accepted, but Salesforce Lead conversion failed.' })));
                l.Company = HARDCODED_LEAD_COMPANY;
                update l;
                wrapper.success  = false;
                wrapper.message  = 'UWM import was accepted, but Salesforce Lead conversion failed.';
                wrapper.rawError = firstNonBlank(new List<String>{ sanitizeForUi(convErr), 'Check Lead conversion rules and required Opportunity fields.' });
                return wrapper;
            }

            System.debug(LoggingLevel.INFO,
                'UwmLoanCreateController: conversion success | leadId=' + l.Id + ' | oppId=' + oppId);

            // ── Stamp UWM fields + RecordType on the new Opportunity ──────
            // Note: Database.LeadConvert.setOpportunityRecordTypeId is not
            // available in this org's API version, so we stamp it here.
            Opportunity o = new Opportunity(Id = oppId);
            putIfExists(o, FIELD_OPP_TXN_ID,    transactionId);
            putIfExists(o, FIELD_OPP_LOAN_ID,   uwmLoanId);
            putIfExists(o, FIELD_OPP_LOAN_URL,  loanUrl);
            putIfExists(o, FIELD_OPP_STATUS,    effectiveStatus);
            putIfExists(o, FIELD_OPP_LAST_ERROR, null);
            // Obfuscated IDs power the EASE hub deep links (UwmEaseHubController).
            // Stored as Latest_* so subsequent imports overwrite cleanly.
            putIfExists(o, 'Latest_UWM_Loan_Id__c',             obfLoanRecordId);
            putIfExists(o, 'Latest_UWM_Lender_Database_Id__c',  obfLenderDbId);

            // Carry the underwriting context from the Lead onto the Opp so
            // Pricing / TRAC+ / other downstream LWCs don't have to re-read
            // the converted Lead every time. Uses the same FIELDS_* candidate
            // chains as the submission bundle so the values are consistent
            // with what was actually sent to UWM. putIfExists silently skips
            // Opp fields that don't exist in this org.
            String oppLoanAmountStr = normalizeNumeric(resolve(l, FIELDS_LOAN_AMOUNT));
            if (String.isNotBlank(oppLoanAmountStr)) {
                try { putIfExists(o, 'Loan_Amount__c', Decimal.valueOf(oppLoanAmountStr)); }
                catch (Exception ignoreLoanAmt) {}
            }

            // HELOC override: when the LO selected "UWM (HELOC)" in the lender picker
            // or Loan_Req_Type__c resolved to HELOC, force Loan_Program__c = 'HELOC'
            // so the pricing workspace auto-detects HELOC mode on the Opp page.
            if (bundle.isHelocSelection) {
                putIfExists(o, 'Loan_Program__c', 'HELOC');
            } else {
                String oppLoanProgram = cleanText(resolve(l, new List<String>{
                    'Loan_Program__c','Loan_Type__c','LoanType__c'
                }));
                if (String.isNotBlank(oppLoanProgram)) putIfExists(o, 'Loan_Program__c', oppLoanProgram);
            }

            String oppPropertyType = cleanText(resolve(l, new List<String>{
                'Property_Type__c','PropertyType__c'
            }));
            if (String.isNotBlank(oppPropertyType)) putIfExists(o, 'Property_Type__c', oppPropertyType);

            String oppOccupancy = cleanText(resolve(l, FIELDS_OCCUPANCY));
            if (String.isNotBlank(oppOccupancy)) putIfExists(o, 'Occupancy__c', oppOccupancy);

            Decimal oppFico = normalizeCreditScore(resolveRaw(l, FIELDS_CREDIT_SCORE));
            if (oppFico != null) putIfExists(o, 'FICO_Score__c', oppFico);

            String oppLoanTerm = cleanText(resolve(l, new List<String>{
                'Loan_Term__c','LoanTerm__c','Term__c'
            }));
            if (String.isNotBlank(oppLoanTerm)) putIfExists(o, 'Loan_Term__c', oppLoanTerm);

            // Stamp primary contact info from Lead App_ fields for portal + components.
            // String.valueOf() guards against numeric-typed App_*__c fields in this org.
            putIfExists(o, 'Primary_Email__c',
                l.get('App_Email_Address__c') == null ? null : String.valueOf(l.get('App_Email_Address__c')));
            putIfExists(o, 'Primary_First_Name__c',
                l.get('App_FName__c') == null ? null : String.valueOf(l.get('App_FName__c')));
            putIfExists(o, 'Primary_Last_Name__c',
                l.get('App_LName__c') == null ? null : String.valueOf(l.get('App_LName__c')));

            // Carry loan team assignments from Lead → Opportunity
            for (String teamField : new List<String>{
                'Junior_LO__c', 'LOA__c', 'LO__c', 'Processor__c',
                'Closer__c', 'Sales_Director__c', 'Pipeline_Director__c'
            }) {
                if (l.get(teamField) != null) putIfExists(o, teamField, (Id) l.get(teamField));
            }

            // RecordType lookup via describe — no SOQL, no governor cost.
            // Picks the first non-Master active Opportunity record type alphabetically,
            // matching the previous SOQL behavior.
            String chosenRtName = pickFirstActiveOpportunityRecordType(o);
            if (chosenRtName != null) {
                System.debug(LoggingLevel.INFO,
                    'UwmLoanCreateController: stamping Opp RecordType=' + chosenRtName);
            }

            // Combine the post-conversion Opp + Lead updates into one DML.
            // The Lead update is best-effort (Salesforce may reject DML on converted
            // Leads), so we use Database.update with allOrNone=false and inspect
            // the result individually for the lead.
            Lead lu = new Lead(Id = l.Id);
            putIfExists(lu, FIELD_LEAD_LAST_ERROR, null);
            putIfExists(lu, FIELD_LEAD_STATUS,     effectiveStatus);

            Database.SaveResult[] postConvertResults = Database.update(
                new SObject[]{ o, lu }, false
            );
            if (postConvertResults.size() >= 1 && !postConvertResults[0].isSuccess()) {
                // Opp stamp is critical — re-throw so we hit the failure path
                String oppErr = postConvertResults[0].getErrors()[0].getMessage();
                throw new DmlException('Opportunity stamp failed: ' + oppErr);
            }
            if (postConvertResults.size() >= 2 && !postConvertResults[1].isSuccess()) {
                System.debug(LoggingLevel.WARN,
                    'UwmLoanCreateController: post-conversion Lead update skipped: '
                    + postConvertResults[1].getErrors()[0].getMessage());
            }

            wrapper.success       = true;
            wrapper.opportunityId = oppId;
            wrapper.combinedIds.put('OpportunityId', oppId);
            wrapper.message = isBlank(uwmLoanId)
                ? 'UWM import accepted. Opportunity created; loan number is pending webhook.'
                : 'UWM loan created and Lead converted successfully.';
            return wrapper;

        } catch (CalloutException e) {
            System.debug(LoggingLevel.ERROR, 'UwmLoanCreateController: CalloutException | ' + e.getMessage());
            setLeadFailure(l, e.getMessage()); update l;
            wrapper.message = 'Callout exception while creating UWM loan.';
            wrapper.rawError = sanitizeForUi(e.getMessage());
            return wrapper;

        } catch (DmlException e) {
            System.debug(LoggingLevel.ERROR, 'UwmLoanCreateController: DmlException | ' + e.getMessage());
            wrapper.message = 'Salesforce save failed after UWM processing.';
            wrapper.rawError = sanitizeForUi(e.getMessage());
            return wrapper;

        } catch (Exception e) {
            System.debug(LoggingLevel.ERROR, 'UwmLoanCreateController: Exception | ' + e.getTypeName() + ': ' + e.getMessage());
            setLeadFailure(l, e.getMessage()); update l;
            wrapper.message = 'Exception while creating UWM loan.';
            wrapper.rawError = sanitizeForUi(e.getMessage());
            return wrapper;
        }
    }

    // =====================================================================
    // Checklist / readiness
    // =====================================================================

    private static ChecklistWrapper buildChecklistWrapper(Id leadId) {
        ChecklistWrapper wrapper = new ChecklistWrapper();
        wrapper.combinedIds.put('LeadId', leadId);
        Lead l = getLeadForUi(leadId);
        wrapper.checklist            = buildChecklist(l);
        wrapper.uwmTransactionId     = getString(l, FIELD_LEAD_TXN_ID);
        wrapper.uwmLoanId            = getString(l, FIELD_LEAD_LOAN_ID);
        wrapper.uwmLoanUrl           = getString(l, FIELD_LEAD_LOAN_URL);
        wrapper.loanNumberPendingWebhook = !isBlank(wrapper.uwmTransactionId) && isBlank(wrapper.uwmLoanId);
        wrapper.success = !isBlank(wrapper.uwmTransactionId) || !isBlank(wrapper.uwmLoanId);
        if (l.IsConverted && l.ConvertedOpportunityId != null) {
            wrapper.opportunityId = l.ConvertedOpportunityId;
            wrapper.combinedIds.put('OpportunityId', l.ConvertedOpportunityId);
        }
        if (wrapper.success) wrapper.message = 'Existing UWM submission found for this Lead.';
        return wrapper;
    }

    private static ReadinessResult evaluateReadiness(Lead l) {
        return evaluateReadiness(l, buildSubmissionBundle(l));
    }

    private static ReadinessResult evaluateReadiness(Lead l, SubmissionBundle b) {
        List<ChecklistItem> checklist = buildChecklist(b);
        List<String> missing = new List<String>();
        for (ChecklistItem item : checklist) { if (!item.passed) missing.add(item.label); }

        ReadinessResult r = new ReadinessResult();
        r.checklist = checklist; r.missing = missing;
        r.ready = missing.isEmpty();
        r.message = r.ready ? 'Ready to submit to UWM.' : 'Missing required fields.';

        if (l.IsConverted && l.ConvertedOpportunityId != null) {
            r.ready = false; r.message = 'This Lead has already been converted.'; return r;
        }
        if (!isBlank(getString(l, FIELD_LEAD_TXN_ID)) || !isBlank(getString(l, FIELD_LEAD_LOAN_ID))) {
            r.ready = false; r.message = 'This Lead already has a UWM transaction or loan. Duplicate submissions are blocked.'; return r;
        }
        if (STATUS_SUBMITTING == getString(l, FIELD_LEAD_STATUS)) {
            r.ready = false; r.message = 'Submission already in progress. Please refresh in a moment.'; return r;
        }
        return r;
    }

    private static List<ChecklistItem> buildChecklist(Lead l) { return buildChecklist(buildSubmissionBundle(l)); }

    private static List<ChecklistItem> buildChecklist(SubmissionBundle b) {
        Boolean refinanceSelected = b != null && b.normalizedLoanPurpose == 'Refinance';
        return new List<ChecklistItem>{
            new ChecklistItem('borrower_fname',        'Borrower First Name',                        !isBlank(b.borrowerFirstName),         'Enter Borrower First Name.'),
            new ChecklistItem('borrower_lname',        'Borrower Last Name',                         !isBlank(b.borrowerLastName),          'Enter Borrower Last Name.'),
            new ChecklistItem('borrower_dob',          'Borrower Date of Birth',                     !isBlank(b.borrowerDobIso),            'Populate a DOB field that normalizes to YYYY-MM-DD.'),
            new ChecklistItem('company',               'Company',                                    true,                                  'Company context is hardcoded.'),
            new ChecklistItem('borrower_ssn',          'Borrower SSN',                               !isBlank(b.borrowerSsnDigits) && b.borrowerSsnDigits.length() == 9, 'Enter a full 9-digit SSN.'),
            new ChecklistItem('borrower_phone',        'Borrower Phone',                             !isBlank(b.borrowerPhone),             'Enter Borrower Phone.'),
            new ChecklistItem('borrower_email',        'Borrower Email',                             !isBlank(b.borrowerEmail),             'Enter Borrower Email.'),
            new ChecklistItem('prop_street',           'Subject Property Street',                    !isBlank(b.propertyStreet),            'Enter Subject Street.'),
            new ChecklistItem('prop_city',             'Subject Property City',                      !isBlank(b.propertyCity),              'Enter Subject City.'),
            new ChecklistItem('prop_state',            'Subject Property State',                     !isBlank(b.propertyState),             'Enter a valid 2-letter Subject State.'),
            new ChecklistItem('prop_zip',              'Subject Property Zip',                       !isBlank(b.propertyZip),               'Enter Subject Zip.'),
            new ChecklistItem('loan_purpose',          'Loan Purpose',                               !isBlank(b.normalizedLoanPurpose),     'Must normalize to Purchase or Refinance. HELOC maps to Refinance.'),
            new ChecklistItem('credit_score',          'Credit Score',                               b.normalizedCreditScore != null && b.normalizedCreditScore >= 300 && b.normalizedCreditScore <= 850, 'Enter a credit score between 300 and 850.'),
            new ChecklistItem('close_date',            'Estimated Closing Date',                     !isBlank(b.normalizedEstimatedClosingDateIso), 'Enter a closing date that normalizes to YYYY-MM-DD.'),
            new ChecklistItem('loan_amount',           'Loan Amount',                                !isBlank(b.normalizedBaseLoanAmount),  'Enter a Loan Amount.'),
            new ChecklistItem('property_type',         'Property Type',                              b.property.containsKey('propertyType') && b.property.get('propertyType') != null, 'Select a Property Type.'),
            new ChecklistItem('occupancy',             'Property Use / Occupancy',                   !isBlank(b.occupancyType),             'Select Property Use (Primary, Investment, etc.).'),
            new ChecklistItem('property_original_cost','Subject Property Original Purchase Price',   !refinanceSelected || !isBlank(b.normalizedPropertyOriginalCostAmount), 'Required for Refinance/HELOC.'),
            new ChecklistItem('loan_officer',          'Loan Officer Context',                       true,                                  'Loan officer is hardcoded.')
        };
    }

    // =====================================================================
    // HTTP request builder
    // =====================================================================

    private static HttpRequest buildLoanImportRequest(Id leadId, SubmissionBundle b) {
        Map<String, Object> payload = new Map<String, Object>{
            'borrower' => b.borrower, 'property' => b.property,
            'loan' => b.loan, 'loanOfficer' => b.loanOfficer, 'company' => b.company
        };
        Map<String, Object> body = new Map<String, Object>{
            'action' => 'import', 'loanOriginatorType' => b.effectiveLoanOriginatorType,
            'verifyLoanStatus' => false, 'payload' => payload
        };
        if (!isBlank(b.effectiveCorrespondentReason)) body.put('correspondentReason', b.effectiveCorrespondentReason);

        HttpRequest req = new HttpRequest();
        req.setEndpoint(NAMED_CREDENTIAL + LOAN_IMPORT_PATH);
        req.setMethod('POST');
        req.setHeader('Content-Type',    'application/json');
        req.setHeader('Accept',          'application/json');
        req.setHeader('correlation-id',  'sf-uwm-' + leadId + '-' + DateTime.now().getTime());
        req.setHeader('x-source-system', 'salesforce');
        req.setTimeout(CALLOUT_TIMEOUT_MS);
        req.setBody(JSON.serialize(body));
        return req;
    }

    // =====================================================================
    // Lead loading
    // =====================================================================

    private static Lead getLeadForUi(Id leadId)     { Lead l = queryLead(leadId, false); l.Company = HARDCODED_LEAD_COMPANY; putIfExists(l, LEAD_ALIAS_FIELD_API, HARDCODED_ALIAS); return l; }
    private static Lead getLeadForCreate(Id leadId) { Lead l = queryLead(leadId, true);  l.Company = HARDCODED_LEAD_COMPANY; putIfExists(l, LEAD_ALIAS_FIELD_API, HARDCODED_ALIAS); return l; }

    private static Lead queryLead(Id leadId, Boolean includeErrorFields) {
        Map<String, Schema.SObjectField> fm = Lead.SObjectType.getDescribe().fields.getMap();
        List<String> desired = new List<String>{
            'Id','IsConverted','ConvertedOpportunityId','Company','Phone','Email',
            'Street','City','State','PostalCode',
            // Compound Address fields used by the prod NewLeadPage
            'Subject_Property_Address__c','Primary_Address__c',
            // Picklist fields carried from Lead → Opp on conversion (Fix #5).
            // Not part of the submission bundle FIELDS_* chains, so they must
            // be listed explicitly here to end up in the dynamic SOQL select.
            'Loan_Type__c','Property_Type__c',
            // Loan team fields — carried from Lead → Opp at conversion
            'Junior_LO__c','LOA__c','LO__c','Processor__c','Closer__c','Sales_Director__c','Pipeline_Director__c',
            FIELD_LEAD_STATUS, FIELD_LEAD_TXN_ID, FIELD_LEAD_LOAN_ID, FIELD_LEAD_LOAN_URL, LEAD_ALIAS_FIELD_API
        };
        if (includeErrorFields) { desired.add(FIELD_LEAD_LAST_ERROR); desired.add(FIELD_LEAD_LAST_SUBMITTED_AT); }

        for (List<String> fieldGroup : new List<List<String>>{
            FIELDS_FIRST_NAME, FIELDS_LAST_NAME, FIELDS_EMAIL, FIELDS_PHONE, FIELDS_SSN,
            FIELDS_DOB, FIELDS_STREET, FIELDS_CITY, FIELDS_STATE, FIELDS_ZIP, FIELDS_ORIG_COST,
            FIELDS_LOAN_PURPOSE, FIELDS_CREDIT_SCORE, FIELDS_CLOSE_DATE, FIELDS_LOAN_AMOUNT,
            FIELDS_NOTE_RATE, FIELDS_YEAR_BUILT, FIELDS_OCCUPANCY
        }) { desired.addAll(fieldGroup); }

        List<String> actual = new List<String>();
        Set<String>  seen   = new Set<String>();
        for (String f : desired) {
            if (!seen.contains(f) && fm.containsKey(f)) { actual.add(f); seen.add(f); }
        }
        Lead l = (Lead) Database.query('SELECT ' + String.join(actual, ', ') + ' FROM Lead WHERE Id = :leadId LIMIT 1');

        // Hydrate Subject Property Address → std Street/City/State/PostalCode.
        //
        // IMPORTANT: Lead.Street/City/State/PostalCode ARE the standard "primary
        // address" fields on Lead (Salesforce built-in). When the LO fills in
        // Primary Address on the page, those std fields populate automatically.
        // So the readiness checklist MUST NOT fall back to std `City` etc. for
        // the Subject Property check — that would return the Primary Address's
        // city instead of the Subject Property's city. That's exactly the bug
        // the user hit.
        //
        // Fix: forcibly overwrite the std Street/City/State/PostalCode with the
        // Subject Property's compound __s subfields, read via an explicit SOQL
        // that bypasses the dynamic-SOQL + fm.containsKey gate (which was
        // dropping the __s fields in some contexts) AND bypasses the Address
        // cast (which returns null on dynamically-queried compound fields in
        // some API contexts). If Subject Property is completely blank, leave
        // the std fields alone so a caller who ONLY has Primary Address can
        // still work — but that's an explicit user decision at that point.
        try {
            Lead addr = [
                SELECT
                    Subject_Property_Address__Street__s,
                    Subject_Property_Address__City__s,
                    Subject_Property_Address__StateCode__s,
                    Subject_Property_Address__PostalCode__s
                FROM Lead
                WHERE Id = :leadId
                LIMIT 1
            ];
            String subjStreet = addr.Subject_Property_Address__Street__s;
            String subjCity   = addr.Subject_Property_Address__City__s;
            String subjState  = addr.Subject_Property_Address__StateCode__s;
            String subjZip    = addr.Subject_Property_Address__PostalCode__s;

            Boolean haveSubjectAddress =
                String.isNotBlank(subjStreet) || String.isNotBlank(subjCity)
                || String.isNotBlank(subjState) || String.isNotBlank(subjZip);

            if (haveSubjectAddress) {
                // Overwrite std fields with Subject Property values so the
                // legacy FIELDS_STREET/CITY/STATE/ZIP chains resolve correctly.
                l.put('Street',     subjStreet);
                l.put('City',       subjCity);
                l.put('State',      subjState);
                l.put('PostalCode', subjZip);
                // Also put the __s subfields back on the in-memory record so
                // resolveField() can read them directly via the FIELDS_*
                // chains that now include the __s candidates.
                l.put('Subject_Property_Address__Street__s',     subjStreet);
                l.put('Subject_Property_Address__City__s',       subjCity);
                l.put('Subject_Property_Address__StateCode__s',  subjState);
                l.put('Subject_Property_Address__PostalCode__s', subjZip);
            }
        } catch (Exception e) {
            System.debug(LoggingLevel.WARN,
                'UwmLoanCreateController: subject address hydration failed: ' + e.getMessage());
        }

        return l;
    }

    // =====================================================================
    // Submission bundle construction
    // =====================================================================

    private static SubmissionBundle buildSubmissionBundle(Lead l) {
        SubmissionBundle b = new SubmissionBundle();

        b.borrowerFirstName  = cleanText(resolve(l, FIELDS_FIRST_NAME));
        b.borrowerLastName   = cleanText(resolve(l, FIELDS_LAST_NAME));
        b.borrowerEmail      = normalizeEmail(resolve(l, FIELDS_EMAIL));
        b.borrowerPhone      = normalizePhone(resolve(l, FIELDS_PHONE));
        b.borrowerSsnDigits  = normalizeSsn(resolve(l, FIELDS_SSN));
        b.borrowerDobIso     = toIsoDate(resolveRaw(l, FIELDS_DOB));

        b.propertyStreet     = cleanText(resolve(l, FIELDS_STREET));
        b.propertyCity       = cleanText(resolve(l, FIELDS_CITY));
        b.propertyState      = normalizeState(resolve(l, FIELDS_STATE));
        b.propertyZip        = normalizeZip(resolve(l, FIELDS_ZIP));
        b.occupancyType      = normalizeOccupancy(resolve(l, FIELDS_OCCUPANCY));
        b.normalizedPropertyOriginalCostAmount = normalizeNumeric(resolve(l, FIELDS_ORIG_COST));

        b.rawLoanPurposeSelection      = cleanText(resolve(l, FIELDS_LOAN_PURPOSE));
        b.isHelocSelection             = isHeloc(b.rawLoanPurposeSelection);
        b.normalizedLoanPurpose        = normalizeLoanPurpose(b.rawLoanPurposeSelection);
        b.effectiveLoanOriginatorType  = b.isHelocSelection ? LOAN_ORIGINATOR_TYPE_BROKER : LOAN_ORIGINATOR_TYPE_CORRESPONDENT;
        b.effectiveCorrespondentReason = b.isHelocSelection ? CORRESPONDENT_REASON_HELOC : null;

        b.normalizedCreditScore             = normalizeCreditScore(resolveRaw(l, FIELDS_CREDIT_SCORE));
        b.normalizedEstimatedClosingDateIso = toIsoDate(resolveRaw(l, FIELDS_CLOSE_DATE));
        b.normalizedApplicationReceivedDateIso = String.valueOf(Date.today());
        b.normalizedBaseLoanAmount          = normalizeNumeric(resolve(l, FIELDS_LOAN_AMOUNT));
        b.normalizedNoteRatePercent         = normalizeNumeric(resolve(l, FIELDS_NOTE_RATE));
        b.propertyYearBuilt                 = normalizeYearBuilt(resolve(l, FIELDS_YEAR_BUILT));

        b.borrower.put('firstName', b.borrowerFirstName); b.borrower.put('lastName', b.borrowerLastName);
        b.borrower.put('ssn',  b.borrowerSsnDigits);     b.borrower.put('dob',   b.borrowerDobIso);
        b.borrower.put('email', b.borrowerEmail);         b.borrower.put('phone', b.borrowerPhone);

        b.property.put('street', b.propertyStreet); b.property.put('city',  b.propertyCity);
        b.property.put('state',  b.propertyState);  b.property.put('zip',   b.propertyZip);
        b.property.put('occupancyType', firstNonBlank(new List<String>{ b.occupancyType, 'PrimaryResidence' }));
        String rawPropertyType = cleanText(resolve(l, new List<String>{ 'Property_Type__c', 'PropertyType__c' }));
        if (!isBlank(rawPropertyType))                       b.property.put('propertyType',          rawPropertyType);
        if (!isBlank(b.propertyYearBuilt))                   b.property.put('yearBuilt',            b.propertyYearBuilt);
        if (!isBlank(b.normalizedPropertyOriginalCostAmount)) b.property.put('originalPurchasePrice', b.normalizedPropertyOriginalCostAmount);

        b.loan.put('purpose',                 b.normalizedLoanPurpose);
        b.loan.put('creditScore',             b.normalizedCreditScore);
        b.loan.put('estimatedClosingDate',    b.normalizedEstimatedClosingDateIso);
        b.loan.put('applicationReceivedDate', b.normalizedApplicationReceivedDateIso);
        b.loan.put('mortgageType',            'Conventional');
        b.loan.put('sourceLoanPurposeSelection', b.rawLoanPurposeSelection);
        b.loan.put('isHelocSelection',        b.isHelocSelection);
        if (!isBlank(b.normalizedBaseLoanAmount))  b.loan.put('baseLoanAmount',  b.normalizedBaseLoanAmount);
        if (!isBlank(b.normalizedNoteRatePercent)) b.loan.put('noteRatePercent', b.normalizedNoteRatePercent);

        b.loanOfficer.put('firstName', HARDCODED_LO_FIRST_NAME); b.loanOfficer.put('lastName', HARDCODED_LO_LAST_NAME);
        b.loanOfficer.put('username',  HARDCODED_LO_USERNAME);   b.loanOfficer.put('nmlsId',   HARDCODED_LO_NMLS);

        b.company.put('name', HARDCODED_COMPANY_NAME); b.company.put('nmlsId', HARDCODED_COMPANY_NMLS);

        return b;
    }

    // =====================================================================
    // Lead conversion
    // =====================================================================

    /**
     * Converts a Lead to an Opportunity.
     *
     * Iterates all IsConverted=true LeadStatus values in SortOrder ASC
     * until one is accepted — necessary because convertLead validates against
     * the Lead Process attached to the Lead's Record Type, not just the
     * org-wide picklist.
     *
     * Note: Database.LeadConvert.setOpportunityRecordTypeId is not available
     * in this org's API version. RecordTypeId is stamped post-conversion in
     * createInUwm instead.
     */
    private static Id convertLeadToOpportunitySafe(Lead l, Map<String, Id> combinedIds) {
        try {
            if (combinedIds != null && combinedIds.containsKey('OpportunityId')) {
                return combinedIds.get('OpportunityId');
            }

            List<LeadStatus> statuses = [
                SELECT MasterLabel FROM LeadStatus WHERE IsConverted = true ORDER BY SortOrder ASC
            ];
            if (statuses.isEmpty()) {
                putIfExists(l, FIELD_LEAD_LAST_ERROR, 'No IsConverted=true LeadStatus found in org.');
                return null;
            }

            String oppName = (firstNonBlank(new List<String>{ resolve(l, FIELDS_FIRST_NAME), 'Converted' }) + ' ' +
                              firstNonBlank(new List<String>{ resolve(l, FIELDS_LAST_NAME),  'Lead'      }) + ' Loan').trim();

            Database.LeadConvert lc = new Database.LeadConvert();
            lc.setLeadId(l.Id);
            lc.setDoNotCreateOpportunity(false);
            lc.setOpportunityName(oppName);

            String lastError = '';

            for (LeadStatus ls : statuses) {
                lc.setConvertedStatus(ls.MasterLabel);
                System.debug(LoggingLevel.INFO,
                    'UwmLoanCreateController: convertLead attempt | status="' + ls.MasterLabel + '" | leadId=' + l.Id);
                try {
                    Database.LeadConvertResult lcr = Database.convertLead(lc);
                    if (lcr.isSuccess()) {
                        System.debug(LoggingLevel.INFO,
                            'UwmLoanCreateController: convertLead SUCCESS | oppId=' + lcr.getOpportunityId());
                        if (combinedIds != null) {
                            if (lcr.getAccountId()     != null) combinedIds.put('AccountId',     lcr.getAccountId());
                            if (lcr.getContactId()     != null) combinedIds.put('ContactId',     lcr.getContactId());
                            if (lcr.getOpportunityId() != null) combinedIds.put('OpportunityId', lcr.getOpportunityId());
                        }
                        return lcr.getOpportunityId();
                    }
                    for (Database.Error e : lcr.getErrors()) lastError += e.getStatusCode() + ': ' + e.getMessage() + ' | ';
                    System.debug(LoggingLevel.WARN, 'UwmLoanCreateController: convertLead non-success — ' + lastError);
                } catch (DmlException dmlEx) {
                    lastError = dmlEx.getMessage();
                    System.debug(LoggingLevel.WARN, 'UwmLoanCreateController: convertLead DmlException — ' + lastError);
                }
            }

            String finalErr = 'Lead conversion failed — no valid converted status accepted. Last error: ' + lastError;
            System.debug(LoggingLevel.ERROR, 'UwmLoanCreateController: all statuses exhausted | leadId=' + l.Id);
            putIfExists(l, FIELD_LEAD_LAST_ERROR, sanitizeForStorage(finalErr));
            return null;

        } catch (Exception e) {
            System.debug(LoggingLevel.ERROR,
                'UwmLoanCreateController: convertLead EXCEPTION | ' + e.getTypeName() + ': ' + e.getMessage());
            putIfExists(l, FIELD_LEAD_LAST_ERROR, sanitizeForStorage('Lead conversion exception: ' + e.getMessage()));
            return null;
        }
    }

    // =====================================================================
    // Response parsing
    // =====================================================================

    private static Map<String, Object> parseJsonObject(String body) {
        if (String.isBlank(body)) return new Map<String, Object>();
        Object parsed = JSON.deserializeUntyped(body);
        if (!(parsed instanceof Map<String, Object>)) return new Map<String, Object>();
        Map<String, Object> result = (Map<String, Object>) parsed;
        // Unwrap Lambda proxy double-envelope: { "body": "{...}" }
        Object nested = result.get('body');
        if (nested instanceof String) {
            String s = String.valueOf(nested).trim();
			if (s.startsWith('{')) { Map<String, Object> innerMap = parseJsonObject(s); if (!innerMap.isEmpty()) return innerMap; }        }
        return result;
    }

    private static Boolean responseIndicatesFailure(Map<String, Object> r) {
        if (r == null || r.isEmpty()) return true;
        Boolean ok = getCIBool(r, 'success');
        if (ok != null && ok == false) return true;
        Map<String, Object> err = getCIMap(r, 'error');
        return err != null && !err.isEmpty();
    }

    private static String extractTransactionId(Map<String, Object> r) {
        Map<String, Object> nr = getCIMap(r, 'normalizedResponse');
        return firstNonBlank(new List<String>{
            getCIStr(r, 'transactionId'), getCIStr(nr, 'transactionId'),
            getCIStr(getCIMap(r,'uwm'), 'transactionId'), getCIStr(getCIMap(r,'data'), 'transactionId'),
            getCIStr(getCIMap(nr,'data'), 'transactionId')
        });
    }

    private static String extractUwmLoanId(Map<String, Object> r) {
        Map<String, Object> nr = getCIMap(r, 'normalizedResponse');
        return firstNonBlank(new List<String>{
            getCIStr(r,'uwmLoanId'), getCIStr(r,'loanNumber'), getCIStr(r,'uwmLoanNumber'),
            getCIStr(nr,'loanNumber'), getCIStr(getCIMap(r,'uwm'),'loanNumber'),
            getCIStr(getCIMap(r,'data'),'loanNumber'), getCIStr(getCIMap(nr,'data'),'loanNumber')
        });
    }

    private static String extractLoanUrl(Map<String, Object> r) {
        Map<String, Object> nr  = getCIMap(r, 'normalizedResponse');
        Map<String, Object> uwm = getCIMap(r, 'uwm');
        return firstNonBlank(new List<String>{
            getCIStr(r,'loanUrl'), getCIStr(r,'uwmLoanUrl'), getCIStr(r,'easeUrl'),
            getCIStr(getCIMap(r,  'easeLinks'), 'loanInformationUrl'), getCIStr(getCIMap(r,  'easeLinks'), 'loanInformation'),
            getCIStr(getCIMap(nr, 'easeLinks'), 'loanInformationUrl'), getCIStr(getCIMap(nr, 'easeLinks'), 'loanInformation'),
            getCIStr(getCIMap(uwm,'easeLinks'), 'loanInformationUrl'), getCIStr(getCIMap(uwm,'easeLinks'), 'loanInformation')
        });
    }

    /**
     * Extract the obfuscated loan record ID from the loan-import worker
     * response. The worker returns this in the top-level `obfuscatedLoanRecordId`
     * field but we also probe normalizedResponse / uwm / data envelopes for
     * resilience to envelope-shape changes. Used by the EASE hub to construct
     * direct deep links into UWM EASE without a Lambda call.
     */
    private static String extractObfuscatedLoanRecordId(Map<String, Object> r) {
        Map<String, Object> nr  = getCIMap(r, 'normalizedResponse');
        Map<String, Object> uwm = getCIMap(r, 'uwm');
        Map<String, Object> dt  = getCIMap(r, 'data');
        return firstNonBlank(new List<String>{
            getCIStr(r,  'obfuscatedLoanRecordId'),
            getCIStr(nr, 'obfuscatedLoanRecordId'),
            getCIStr(uwm,'obfuscatedLoanRecordId'),
            getCIStr(dt, 'obfuscatedLoanRecordId')
        });
    }

    /**
     * Extract the obfuscated lender database ID from the loan-import worker
     * response. Same envelope-probing strategy as extractObfuscatedLoanRecordId.
     */
    private static String extractObfuscatedLenderDatabaseId(Map<String, Object> r) {
        Map<String, Object> nr  = getCIMap(r, 'normalizedResponse');
        Map<String, Object> uwm = getCIMap(r, 'uwm');
        Map<String, Object> dt  = getCIMap(r, 'data');
        return firstNonBlank(new List<String>{
            getCIStr(r,  'obfuscatedLenderDatabaseId'),
            getCIStr(nr, 'obfuscatedLenderDatabaseId'),
            getCIStr(uwm,'obfuscatedLenderDatabaseId'),
            getCIStr(dt, 'obfuscatedLenderDatabaseId')
        });
    }

    private static String extractBackendMessage(Map<String, Object> r) {
        Map<String, Object> nr = getCIMap(r, 'normalizedResponse');
        return firstNonBlank(new List<String>{
            getCIStr(r,'message'), getCIStr(nr,'message'), getCIStr(r,'error'), getCIStr(r,'detail'),
            getCIStr(getCIMap(r,'error'),'message'), getCIStr(getCIMap(r,'details'),'message')
        });
    }

    // Case-insensitive map accessors
    private static String getCIStr(Map<String, Object> src, String key) {
        if (src == null || isBlank(key)) return null;
        if (src.containsKey(key)) { Object v = src.get(key); return v == null ? null : String.valueOf(v); }
        for (String k : src.keySet()) { if (k != null && k.toLowerCase() == key.toLowerCase()) { Object v = src.get(k); return v == null ? null : String.valueOf(v); } }
        return null;
    }
    private static Boolean getCIBool(Map<String, Object> src, String key) {
        if (src == null || isBlank(key)) return null;
        Object c = src.containsKey(key) ? src.get(key) : null;
        if (c == null) { for (String k : src.keySet()) { if (k != null && k.toLowerCase() == key.toLowerCase()) { c = src.get(k); break; } } }
        if (c == null) return null;
        if (c instanceof Boolean) return (Boolean) c;
        String s = String.valueOf(c).trim().toLowerCase();
        return s == 'true' ? true : s == 'false' ? false : null;
    }
    private static Map<String, Object> getCIMap(Map<String, Object> src, String key) {
        if (src == null || isBlank(key)) return null;
        Object c = src.containsKey(key) ? src.get(key) : null;
        if (c == null) { for (String k : src.keySet()) { if (k != null && k.toLowerCase() == key.toLowerCase()) { c = src.get(k); break; } } }
        return (c instanceof Map<String, Object>) ? (Map<String, Object>) c : null;
    }

    // =====================================================================
    // Field resolution helpers
    // =====================================================================

    private static String resolve(SObject rec, List<String> candidates) {
        ResolvedField rf = resolveField(rec, candidates);
        return rf == null ? null : String.valueOf(rf.rawValue);
    }
    private static Object resolveRaw(SObject rec, List<String> candidates) {
        ResolvedField rf = resolveField(rec, candidates);
        return rf == null ? null : rf.rawValue;
    }
    private static ResolvedField resolveField(SObject rec, List<String> candidates) {
        if (rec == null || candidates == null) return null;
        Map<String, Schema.SObjectField> fm = rec.getSObjectType().getDescribe().fields.getMap();
        for (String f : candidates) {
            if (!fm.containsKey(f)) continue;
            try { Object v = rec.get(f); if (v != null && !isBlank(String.valueOf(v))) return new ResolvedField(f, v); }
            catch (Exception e) { /* skip inaccessible */ }
        }
        return null;
    }

    // =====================================================================
    // Normalization helpers
    // =====================================================================

    private static String toIsoDate(Object v) {
        if (v == null) return null;
        if (v instanceof Date)     return String.valueOf((Date) v);
        if (v instanceof Datetime) return ((Datetime) v).formatGMT('yyyy-MM-dd');
        String s = String.valueOf(v).trim();
        if (isBlank(s)) return null;
        if (Pattern.matches('^\\d{4}-\\d{2}-\\d{2}$', s)) return s;
        try { Date d = Date.valueOf(s); if (d != null) return String.valueOf(d); } catch (Exception e) {}
        try { Date d = Date.parse(s);  if (d != null) return String.valueOf(d); } catch (Exception e) {}
        return null;
    }
    private static Decimal normalizeCreditScore(Object v) {
        if (v == null) return null;
        try {
            if (v instanceof Decimal) return ((Decimal) v).setScale(0);
            String s = String.valueOf(v).replaceAll('[^0-9\\.]', '');
            return isBlank(s) ? null : Decimal.valueOf(s).setScale(0);
        } catch (Exception e) { return null; }
    }
    private static String normalizeLoanPurpose(String raw) {
        String v = collapsePurpose(raw);
        if (isBlank(v) || v == 'none') return null;
        if (v.contains('purchase')) return 'Purchase';
        if (v.contains('heloc') || v.contains('refin') || v.contains('refi') ||
            v.contains('cashout') || v.contains('cash out') ||
            v.contains('rate and term') || v.contains('rate term')) return 'Refinance';
        return null;
    }
    private static Boolean isHeloc(String raw) { String v = collapsePurpose(raw); return !isBlank(v) && v.contains('heloc'); }
    private static String collapsePurpose(String raw) {
        if (isBlank(raw)) return null;
        return raw.trim().toLowerCase().replace('&',' and ').replace('/',' ').replace('-',' ').replaceAll('\\s+',' ').trim();
    }
    private static String normalizeOccupancy(String raw) {
        if (isBlank(raw)) return null;
        String v = raw.trim().toLowerCase();
        if (v.contains('primary'))                            return 'PrimaryResidence';
        if (v.contains('secondary') || v.contains('second')) return 'SecondHome';
        if (v.contains('invest'))                             return 'Investor';
        return raw.trim();
    }
    private static String normalizePhone(String raw)    { String d = digits(raw); if (isBlank(d)) return null; return d.length() == 11 && d.startsWith('1') ? d.substring(1) : d; }
    private static String normalizeEmail(String raw)    { return isBlank(raw) ? null : raw.trim().toLowerCase(); }
    private static String normalizeSsn(String raw)      { String d = digits(raw); return isBlank(d) ? null : d; }
    private static String normalizeState(String raw)    { if (isBlank(raw)) return null; String s = raw.replaceAll('[^A-Za-z]','').toUpperCase(); return isBlank(s) ? null : s.length() > 2 ? s.substring(0,2) : s; }
    private static String normalizeZip(String raw)      { String d = digits(raw); if (isBlank(d)) return null; if (d.length() >= 9) return d.substring(0,5)+'-'+d.substring(5,9); return d.length() >= 5 ? d.substring(0,5) : d; }
    private static String normalizeNumeric(String raw)  { if (isBlank(raw)) return null; String s = raw.replaceAll('[^0-9\\.-]',''); return isBlank(s) ? null : s; }
    private static String normalizeYearBuilt(String raw){ String d = digits(raw); return isBlank(d) ? null : d.length() >= 4 ? d.substring(0,4) : d; }
    private static String cleanText(String raw)         { if (raw == null) return null; String s = raw.replaceAll('[\\r\\n\\t]+',' ').replaceAll('\\s{2,}',' ').trim(); return isBlank(s) ? null : s; }
    private static String digits(String raw)            { return isBlank(raw) ? null : raw.replaceAll('[^0-9]',''); }

    // =====================================================================
    // Lead state / utility helpers
    // =====================================================================

    private static void setLeadFailure(Lead l, String message) {
        putIfExists(l, FIELD_LEAD_STATUS,     STATUS_FAILED);
        putIfExists(l, FIELD_LEAD_LAST_ERROR, sanitizeForStorage(message));
        l.Company = HARDCODED_LEAD_COMPANY;
    }

    /** Sets failure state on the Lead, updates it, and returns a populated error wrapper. */
    private static ChecklistWrapper failLead(Lead l, ChecklistWrapper w, String uiMsg, String rawErr) {
        setLeadFailure(l, uiMsg); update l;
        w.message = uiMsg; w.rawError = rawErr;
        return w;
    }

    private static String firstNonBlank(List<String> values) {
        if (values == null) return null;
        for (String v : values) { if (!isBlank(v)) return v; }
        return null;
    }
    private static String sanitizeForUi(String v)     { return safeTrim(redact(v), UI_ERROR_MAX_LEN); }
    private static String sanitizeForStorage(String v) { return safeTrim(redact(v), DB_ERROR_MAX_LEN); }

    private static String redact(String v) {
        if (v == null) return null;
        v = v.replaceAll('(?i)bearer\\s+[a-z0-9\\-\\._~\\+\\/]+=*',  'Bearer [REDACTED]');
        v = v.replaceAll('(?i)("access_token"\\s*:\\s*")[^"]+(")',    '$1[REDACTED]$2');
        v = v.replaceAll('(?i)("refresh_token"\\s*:\\s*")[^"]+(")',   '$1[REDACTED]$2');
        v = v.replaceAll('(?i)("client_secret"\\s*:\\s*")[^"]+(")',   '$1[REDACTED]$2');
        v = v.replaceAll('(?i)(client_secret=)[^&\\s]+',              '$1[REDACTED]');
        v = v.replaceAll('(?i)(password=)[^&\\s]+',                   '$1[REDACTED]');
        v = v.replaceAll('\\b\\d{3}-?\\d{2}-?\\d{4}\\b',             '[REDACTED-SSN]');
        if (v.contains('<')) v = v.replaceAll('<[^>]+>', '');
        return v;
    }

    private static Boolean isBlank(String s) { return s == null || s.trim().length() == 0; }
    private static String safeTrim(String s, Integer max) { return s == null ? null : s.length() <= max ? s : s.substring(0, max); }

    private static void putIfExists(SObject rec, String field, Object val) {
        if (rec == null || isBlank(field)) return;
        if (rec.getSObjectType().getDescribe().fields.getMap().containsKey(field)) rec.put(field, val);
    }
    private static String getString(SObject rec, String field) {
        if (rec == null || isBlank(field)) return null;
        if (!rec.getSObjectType().getDescribe().fields.getMap().containsKey(field)) return null;
        try { Object v = rec.get(field); return v == null ? null : String.valueOf(v); } catch (Exception e) { return null; }
    }

    /**
     * Pick the first active Opportunity record type alphabetically (excluding
     * Master) using describe — no SOQL, no governor cost. Stamps the chosen
     * RecordTypeId on the supplied Opportunity in-memory and returns the
     * developer name for logging. Returns null if no eligible record type exists.
     *
     * Replaces the previous SOQL: SELECT Id FROM RecordType WHERE SObjectType
     * = 'Opportunity' AND IsActive = true AND DeveloperName != 'Master' ORDER
     * BY Name ASC LIMIT 1.
     */
    private static String pickFirstActiveOpportunityRecordType(Opportunity o) {
        Map<String, Schema.RecordTypeInfo> rtMap =
            Opportunity.SObjectType.getDescribe().getRecordTypeInfosByDeveloperName();

        // Sort the keys so we get a deterministic alphabetical pick.
        List<String> sortedKeys = new List<String>(rtMap.keySet());
        sortedKeys.sort();

        for (String devName : sortedKeys) {
            if (devName == 'Master') continue;
            Schema.RecordTypeInfo info = rtMap.get(devName);
            if (info != null && info.isActive() && !info.isMaster()) {
                o.RecordTypeId = info.getRecordTypeId();
                return devName;
            }
        }
        return null;
    }
}
