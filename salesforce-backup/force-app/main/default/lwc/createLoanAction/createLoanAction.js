import { LightningElement, api, wire } from 'lwc';
import { getRecord } from 'lightning/uiRecordApi';
import { CloseActionScreenEvent } from 'lightning/actions';
import checkReadiness from '@salesforce/apex/UwmLoanCreateController.checkReadiness';

const LENDER_OPTIONS = [
    { label: 'UWM',          value: 'uwm' },
    { label: 'UWM (HELOC)',  value: 'uwm-heloc' },
    { label: 'EPM',          value: 'epm' },
    { label: 'PennyMac',     value: 'pennymac' },
    { label: 'SpringEQ',     value: 'springeq' },
    { label: 'Figure',       value: 'figure' },
    { label: 'Other',        value: 'other' }
];

const WATCHED_FIELDS = [
    'Lead.App_FName__c', 'Lead.App_LName__c',
    'Lead.App_Email_Address__c', 'Lead.App_Phone_Number__c',
    'Lead.App_Social_Security__c', 'Lead.App_Credit_Score__c',
    'Lead.App_Date_Of_Birth__c',
    'Lead.Credit_Score__c', 'Lead.Date_of_Birth__c',
    'Lead.Subject_Property_Address__c',
    'Lead.Loan_Req_Type__c', 'Lead.Estimated_Closing_Date__c',
    'Lead.UWM_Loan_Id__c', 'Lead.UWM_Submission_Status__c'
];

export default class CreateLoanAction extends LightningElement {
    @api recordId;

    lender = null;
    screen = 'picker';
    ready = false;
    readinessMessage = '';
    missing = [];
    get lenderOptions() { return LENDER_OPTIONS; }
    get showPicker() { return this.screen === 'picker'; }
    get showUwm()    { return this.screen === 'uwm'; }
    get showOther()  { return this.screen === 'other'; }
    get isHeloc() { return this.lender === 'uwm-heloc'; }

    get continueDisabled() {
        return !this.lender || !this.ready;
    }

    get hasMissing() {
        return this.missing.length > 0 && !this.ready;
    }

    @wire(getRecord, { recordId: '$recordId', fields: WATCHED_FIELDS })
    wiredLead({ data }) {
        if (data) this._checkReady();
    }

    async _checkReady() {
        try {
            const r = await checkReadiness({ leadId: this.recordId });
            this.ready = !!r?.ready;
            this.missing = r?.missing || [];
            this.readinessMessage = r?.message || '';
        } catch (e) {
            this.ready = false;
        }
    }

    handleLenderChange(evt) {
        this.lender = evt.detail.value;
    }

    handleContinue() {
        if (this.lender === 'uwm' || this.lender === 'uwm-heloc') {
            this.screen = 'uwm';
        } else {
            this.screen = 'other';
        }
    }

    handleClose() {
        this.dispatchEvent(new CloseActionScreenEvent());
    }
}
