import {LightningElement, api, wire} from 'lwc';
import {getRecord} from 'lightning/uiRecordApi';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';
import getDocumentTypes from '@salesforce/apex/ConditionDocsController.getDocumentTypes';
import submitAttachments from '@salesforce/apex/ConditionDocsController.submitAttachments';

// UWM_Loan_Number__c is a legacy field — always blank on createInUwm loans.
// The real loan number lands in UWM_Loan_ID__c via the webhook. Wire both
// and fall back so the submit button enables correctly.
const FIELDS = ['Opportunity.UWM_Loan_Number__c', 'Opportunity.UWM_Loan_ID__c'];

export default class UwmConditionDocs extends LightningElement {
    @api recordId;

    loanNumber = '';
    docTypeOptions = [];
    selectedDocType = '';
    documentIds = '';
    conditionIds = '';
    comments = '';
    loading = false;
    result = null;
    errorMessage = null;

    @wire(getRecord, {recordId: '$recordId', fields: FIELDS})
    wiredOpp({data, error}) {
        if (data) {
            const legacy = data.fields.UWM_Loan_Number__c;
            const idField = data.fields.UWM_Loan_ID__c;
            this.loanNumber = (legacy?.value) || (idField?.value) || '';
        }
    }

    @wire(getDocumentTypes)
    wiredTypes({data}) {
        if (data) {
            this.docTypeOptions = data.map(t => ({label: t, value: t}));
            if (this.docTypeOptions.length > 0 && !this.selectedDocType) {
                this.selectedDocType = this.docTypeOptions[0].value;
            }
        }
    }

    handleDocTypeChange(event) {
        this.selectedDocType = event.detail.value;
    }

    handleDocIdsChange(event) {
        this.documentIds = event.detail.value;
    }

    handleCondIdsChange(event) {
        this.conditionIds = event.detail.value;
    }

    handleCommentsChange(event) {
        this.comments = event.detail.value;
    }

    async handleSubmit() {
        this.loading = true;
        this.errorMessage = null;
        this.result = null;

        try {
            const r = await submitAttachments({
                opportunityId: this.recordId,
                documentType: this.selectedDocType,
                documentIds: this.documentIds,
                conditionIds: this.conditionIds,
                comments: this.comments
            });

            if (r.success) {
                this.result = r;
                const variant = r.fullySubmitted ? 'success' : 'warning';
                const title = r.fullySubmitted ? 'Submitted' : 'Partially Submitted';
                const msg = r.fullySubmitted
                    ? 'Condition attachments submitted to Underwriting.'
                    : `Submitted with ${r.errorCount} error(s).`;
                this.dispatchEvent(new ShowToastEvent({title, message: msg, variant}));
            } else {
                this.errorMessage = r.errorMessage;
            }
        } catch (error) {
            this.errorMessage = error?.body?.message || error?.message || 'Submission failed';
        } finally {
            this.loading = false;
        }
    }

    get hasLoanNumber() {
        return !!this.loanNumber;
    }

    get submitDisabled() {
        return this.loading || !this.hasLoanNumber || !this.selectedDocType ||
            !this.documentIds.trim() || !this.conditionIds.trim();
    }

    get buttonLabel() {
        return this.loading ? 'Submitting...' : 'Submit to Underwriting';
    }

    get hasResult() {
        return this.result && this.result.success;
    }

    get hasErrors() {
        return this.result && this.result.errors && this.result.errors.length > 0;
    }

    get resultStatusLabel() {
        if (!this.result) return '';
        if (this.result.fullySubmitted) return 'Fully Submitted';
        if (this.result.partiallySubmitted) return 'Partially Submitted';
        if (this.result.rejected) return 'Rejected';
        return 'Unknown';
    }

    get resultStatusClass() {
        if (!this.result) return '';
        if (this.result.fullySubmitted) return 'slds-theme_success';
        if (this.result.rejected) return 'slds-theme_error';
        return 'slds-theme_warning';
    }
}