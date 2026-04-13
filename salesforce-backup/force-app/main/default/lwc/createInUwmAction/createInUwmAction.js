import { LightningElement, api, wire } from 'lwc';
import { getRecord } from 'lightning/uiRecordApi';
import checkReadiness from '@salesforce/apex/UwmLoanCreateController.checkReadiness';
import createInUwmApex from '@salesforce/apex/UwmLoanCreateController.createInUwm';
import { ShowToastEvent } from 'lightning/platformShowToastEvent';
import { CloseActionScreenEvent } from 'lightning/actions';
import { NavigationMixin } from 'lightning/navigation';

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

export default class CreateInUwmAction extends NavigationMixin(LightningElement) {
    @api recordId;
    @api isHeloc = false;

    loading = true;
    missing = [];
    readinessMessage = '';
    ready = false;
    submitting = false;
    get submitDisabled() {
        return this.submitting || !this.ready;
    }

    get primaryLabel() {
        return this.submitting ? 'Submitting...' : 'Create in UWM';
    }

    get hasMissing() {
        return this.missing.length > 0;
    }

    @wire(getRecord, { recordId: '$recordId', fields: WATCHED_FIELDS })
    wiredLead({ data }) {
        if (data) {
            this.refreshReadiness();
        }
    }

    async refreshReadiness() {
        try {
            const r = await checkReadiness({ leadId: this.recordId });
            this.ready = !!r?.ready;
            this.missing = r?.missing || [];
            this.readinessMessage = r?.message || '';
        } catch (e) {
            this.ready = false;
            this.missing = [];
            this.readinessMessage = 'Unable to evaluate readiness.';
        } finally {
            this.loading = false;
        }
    }

    handleClick() {
        this.handleSubmit();
    }

    async handleSubmit() {
        if (this.submitting) return;

        this.submitting = true;
        try {
            const result = await createInUwmApex({
                leadId: this.recordId,
                forceHeloc: this.isHeloc
            });

            if (!result || !result.success) {
                const message = result?.rawError || result?.message || 'Unknown failure';
                this.toast('UWM Submission Failed', message, 'error');
                await this.refreshReadiness();
                return;
            }

            if (result.opportunityId) {
                this.navigateToRecord(result.opportunityId);
                this.dispatchEvent(new CloseActionScreenEvent());
                return;
            }

            const successMessage = result.uwmLoanId
                ? `UWM loan created: ${result.uwmLoanId}`
                : 'UWM loan created successfully.';
            this.toast('Success', successMessage, 'success');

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
        this.dispatchEvent(new ShowToastEvent({ title, message, variant }));
    }

    reduceError(error) {
        if (!error) return 'Unknown error';
        if (Array.isArray(error.body)) return error.body.map((x) => x.message).join(', ');
        if (error.body && typeof error.body.message === 'string') return error.body.message;
        if (typeof error.message === 'string') return error.message;
        return JSON.stringify(error);
    }
}
