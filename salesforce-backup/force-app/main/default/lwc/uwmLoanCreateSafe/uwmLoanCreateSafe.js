import { LightningElement, api, wire } from 'lwc';
import { getRecord } from 'lightning/uiRecordApi';
import checkReadiness from '@salesforce/apex/ButtonController.checkReadiness';
import createInUwmApex from '@salesforce/apex/ButtonController.createInUwm';
import { ShowToastEvent } from 'lightning/platformShowToastEvent';
import { CloseActionScreenEvent } from 'lightning/actions';
import { NavigationMixin } from 'lightning/navigation';

// Reactively watch these fields — checklist re-runs when any changes
// Mirrors the fields the prod NewLeadPage actually edits. Subject_Property_Address__c
// is a compound Address; wiring it triggers re-render when any subfield changes.
const WATCHED_FIELDS = [
    'Lead.App_FName__c', 'Lead.App_LName__c',
    'Lead.App_Email_Address__c', 'Lead.App_Phone_Number__c',
    'Lead.App_Social_Security__c', 'Lead.App_Credit_Score__c',
    'Lead.App_Date_Of_Birth__c',
    'Lead.Credit_Score__c', 'Lead.Date_of_Birth__c', 'Lead.Social_Secuirty_Number__c',
    'Lead.Subject_Property_Address__c', 'Lead.Primary_Address__c',
    'Lead.Loan_Req_Type__c', 'Lead.Estimated_Closing_Date__c',
    'Lead.Loan_Request_Purpose__c', 'Lead.Property_Type__c',
    'Lead.UWM_Loan_Id__c', 'Lead.UWM_Submission_Status__c'
];

export default class UwmLoanCreateSafe extends NavigationMixin(LightningElement) {

    @api recordId;

    loading = true;
    missing = [];
    readinessMessage = '';
    ready = false;

    autoConvert = true;
    submitting = false;

    get submitDisabled() {
        return this.submitting || !this.ready;
    }

    get primaryLabel() {
        return this.submitting ? 'Submitting...' : 'Create in UWM';
    }

    @wire(getRecord, { recordId: '$recordId', fields: WATCHED_FIELDS })
    wiredLead({ data }) {
        if (data) {
            this.refreshReadiness();
        }
    }

    async refreshReadiness() {
        this.loading = true;
        try {
            const r = await checkReadiness({leadId: this.recordId});
            this.ready = !!r?.ready;
            this.missing = r?.missing || [];
            this.readinessMessage = r?.message || '';
        } catch (e) {
            this.ready = false;
            this.missing = [];
            this.readinessMessage = 'Unable to evaluate readiness. Check permissions/config.';
            this.toast('Error', this.reduceError(e), 'error');
        } finally {
            this.loading = false;
        }
    }

    handleToggle(event) {
        this.autoConvert = event.target.checked;
    }

    handleCancel() {
        this.dispatchEvent(new CloseActionScreenEvent());
    }

    // Keep compatibility if template wiring still references handleClick.
    handleClick() {
        this.handleSubmit();
    }

    async handleSubmit() {
        if (this.submitting) {
            return;
        }

        this.submitting = true;
        try {
            const result = await createInUwmApex({
                leadId: this.recordId,
                autoConvertToOpportunity: this.autoConvert
            });

            if (!result || !result.success) {
                const message = result?.rawError || result?.message || 'Unknown failure';
                this.toast('UWM Submission Failed', message, 'error');
                await this.refreshReadiness();
                return;
            }

            const successMessage = result.uwmLoanId
                ? `UWM loan created: ${result.uwmLoanId}`
                : 'UWM loan created successfully.';
            this.toast('Success', successMessage, 'success');

            if (result.opportunityId) {
                this.navigateToRecord(result.opportunityId);
                this.dispatchEvent(new CloseActionScreenEvent());
                return;
            }

            if (result.uwmLoanUrl) {
                window.open(result.uwmLoanUrl, '_blank');
            }

            this.dispatchEvent(new CloseActionScreenEvent());
        } catch (e) {
            this.toast('Error', this.reduceError(e), 'error');
            await this.refreshReadiness();
        } finally {
            this.submitting = false;
        }
    }

    navigateToRecord(recordId) {
        this[NavigationMixin.Navigate]({
            type: 'standard__recordPage',
            attributes: {
                recordId,
                actionName: 'view'
            }
        });
    }

    toast(title, message, variant) {
        this.dispatchEvent(
            new ShowToastEvent({
                title,
                message,
                variant
            })
        );
    }

    reduceError(error) {
        if (!error) return 'Unknown error';
        if (Array.isArray(error.body)) return error.body.map((x) => x.message).join(', ');
        if (error.body && typeof error.body.message === 'string') return error.body.message;
        if (typeof error.message === 'string') return error.message;
        return JSON.stringify(error);
    }
}