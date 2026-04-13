import { LightningElement, api, wire, track } from 'lwc';
import { getRecord } from 'lightning/uiRecordApi';
import checkReadiness from '@salesforce/apex/TracEligibilityController.checkReadiness';
import checkEligibility from '@salesforce/apex/TracEligibilityController.checkEligibility';

const OPP_FIELDS = [
    'Opportunity.Loan_Program__c',
    'Opportunity.Property_Type__c',
    'Opportunity.Loan_Amount__c'
];

export default class TracEligibility extends LightningElement {
    @api recordId;

    @track readiness = null;
    @track result = null;
    @track loading = false;
    @track errorMessage = null;

    connectedCallback() {
        this.loadReadiness();
    }

    async loadReadiness() {
        try {
            this.readiness = await checkReadiness({ opportunityId: this.recordId });
        } catch (error) {
            this.errorMessage = this.extractError(error);
        }
    }

    async handleCheck() {
        this.loading = true;
        this.errorMessage = null;
        this.result = null;

        try {
            this.result = await checkEligibility({ opportunityId: this.recordId });
            if (!this.result.success) {
                this.errorMessage = this.result.errorMessage;
            }
        } catch (error) {
            this.errorMessage = this.extractError(error);
        } finally {
            this.loading = false;
        }
    }

    // ── Computed Properties ───────────────────────────────────────────

    get showReadiness() {
        return this.readiness != null;
    }

    get isReady() {
        return this.readiness && this.readiness.ready;
    }

    get checkDisabled() {
        return !this.isReady || this.loading;
    }

    get hasResult() {
        return this.result && this.result.success;
    }

    get formattedLoanAmount() {
        if (!this.readiness || !this.readiness.loanAmount) return '';
        return Number(this.readiness.loanAmount).toLocaleString('en-US');
    }

    get tracCardClass() {
        const base = 'slds-box slds-p-around_small';
        return this.result && this.result.tracEligibility
            ? base + ' slds-theme_success'
            : base + ' slds-theme_shade';
    }

    get tracPlusCardClass() {
        const base = 'slds-box slds-p-around_small';
        return this.result && this.result.tracPlusEligibility
            ? base + ' slds-theme_success'
            : base + ' slds-theme_shade';
    }

    // ── Helpers ───────────────────────────────────────────────────────

    extractError(error) {
        if (error?.body?.message) return error.body.message;
        if (error?.message) return error.message;
        return 'An unexpected error occurred';
    }
}