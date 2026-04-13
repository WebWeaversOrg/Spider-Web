import { LightningElement, api, wire } from 'lwc';
import { getRecord } from 'lightning/uiRecordApi';
import { refreshApex } from '@salesforce/apex';
import checkReadiness from '@salesforce/apex/UwmLoanCreateController.checkReadiness';

const WATCHED_FIELDS = [
    'Lead.App_FName__c', 'Lead.App_LName__c',
    'Lead.App_Email_Address__c', 'Lead.App_Phone_Number__c',
    'Lead.App_Social_Security__c', 'Lead.App_Credit_Score__c',
    'Lead.Credit_Score__c', 'Lead.Subject_Street_Address__c',
    'Lead.Subject_City__c', 'Lead.State__c', 'Lead.postal_code__c',
    'Lead.Loan_Req_Type__c', 'Lead.Estimated_Closing_Date__c',
    'Lead.UWM_Loan_Id__c', 'Lead.UWM_Submission_Status__c',
    'Lead.LO__c'
];

export default class UwmReadinessCard extends LightningElement {
    @api recordId;

    checklist = [];
    ready = false;
    message = '';
    loading = true;
    error = null;
    _wiredResult;
    _interval;

    @wire(getRecord, { recordId: '$recordId', fields: WATCHED_FIELDS })
    wiredLead(result) {
        this._wiredResult = result;
        if (result.data) {
            this.runReadiness();
        }
        if (result.error) {
            this.error = result.error?.body?.message || 'Failed to load Lead';
            this.loading = false;
        }
    }

    connectedCallback() {
        this._interval = setInterval(() => {
            if (this._wiredResult) {
                refreshApex(this._wiredResult);
            }
        }, 30000);
    }

    disconnectedCallback() {
        clearInterval(this._interval);
    }

    @api refresh() {
        if (this._wiredResult) {
            return refreshApex(this._wiredResult);
        }
    }

    async runReadiness() {
        this.loading = true;
        this.error = null;
        try {
            const r = await checkReadiness({ leadId: this.recordId });
            this.ready = r.ready;
            this.message = r.message || '';
            this.checklist = (r.missing || []).map((m, i) => ({ id: i, label: m }));
        } catch (e) {
            this.error = e?.body?.message || e?.message || 'Readiness check failed';
            this.ready = false;
            this.checklist = [];
        } finally {
            this.loading = false;
        }
    }

    get statusIcon() {
        return this.ready ? 'utility:success' : 'utility:warning';
    }

    get statusVariant() {
        return this.ready ? 'success' : 'error';
    }

    get statusLabel() {
        return this.ready ? 'Ready to Submit' : 'Not Ready';
    }

    get hasMissing() {
        return this.checklist.length > 0;
    }
}