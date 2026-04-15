import {LightningElement, api, track} from 'lwc';
import createInUwmApex from '@salesforce/apex/UwmLoanCreateController.createInUwm';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';
import {CloseActionScreenEvent} from 'lightning/actions';
import {NavigationMixin} from 'lightning/navigation';

export default class UwmCreateAction extends NavigationMixin(LightningElement) {
    @api recordId;

    @track combinedIds = '';
    @track loading = true;

    submitting = false;

    connectedCallback() {
        this.submitLoanImmediately();
    }

    async submitLoanImmediately() {
        if (this.submitting) {
            return;
        }

        this.loading = true;
        this.submitting = true;

        try {
            const result = await createInUwmApex({leadId: this.recordId});

            if (!result?.success) {
                this._toast(
                    'Submission Failed',
                    result?.rawError || result?.message || 'Unknown failure',
                    'error'
                );
                return;
            }

            const opportunityId =
                result?.opportunityId ||
                result?.combinedIds?.OpportunityId ||
                '';

            const loanNumber =
                result?.uwmLoanId ||
                result?.loanNumber ||
                '';

            const transactionId =
                result?.uwmTransactionId ||
                result?.transactionId ||
                '';

            const loanUrl =
                result?.uwmLoanUrl ||
                result?.loanUrl ||
                '';

            const loanNumberPendingWebhook = !!result?.loanNumberPendingWebhook || !loanNumber;

            this.combinedIds = this.buildCombinedDisplay({
                loanNumber,
                transactionId,
                opportunityId,
                loanNumberPendingWebhook
            });

            this._toast(
                'Success',
                this.buildSuccessMessage({
                    loanNumber,
                    transactionId,
                    opportunityId,
                    loanNumberPendingWebhook
                }),
                'success'
            );

            if (opportunityId) {
                this.dispatchEvent(new CloseActionScreenEvent());

                window.setTimeout(() => {
                    this.navigateToOpportunity(opportunityId);
                }, 150);

                return;
            }

            if (loanUrl) {
                // No-op for now.
            }
        } catch (e) {
            this._toast('Error', this._reduceError(e), 'error');
        } finally {
            this.loading = false;
            this.submitting = false;
        }
    }

    handleCancel() {
        this.dispatchEvent(new CloseActionScreenEvent());
    }

    navigateToOpportunity(opportunityId) {
        this[NavigationMixin.Navigate]({
            type: 'standard__recordPage',
            attributes: {
                recordId: opportunityId,
                objectApiName: 'Opportunity',
                actionName: 'view'
            }
        });
    }

    buildCombinedDisplay({loanNumber, transactionId, opportunityId, loanNumberPendingWebhook}) {
        const loanDisplay = loanNumber
            ? loanNumber
            : (loanNumberPendingWebhook ? 'Pending Loan Number' : 'No Loan Number');

        const txnDisplay = transactionId || 'No Transaction ID';
        const oppDisplay = opportunityId || 'No Opportunity';

        return `Loan: ${loanDisplay} | Txn: ${txnDisplay} | Opp: ${oppDisplay}`;
    }

    buildSuccessMessage({loanNumber, transactionId, opportunityId, loanNumberPendingWebhook}) {
        if (opportunityId && loanNumber) {
            return `UWM loan created. Opportunity created and opened. Loan Number: ${loanNumber}`;
        }

        if (opportunityId && (loanNumberPendingWebhook || !loanNumber)) {
            if (transactionId) {
                return `UWM import accepted. Opportunity created and opened. Loan Number pending webhook. Transaction ID: ${transactionId}`;
            }

            return 'UWM import accepted. Opportunity created and opened. Loan Number pending webhook.';
        }

        if (loanNumber) {
            return `UWM loan created successfully. Loan Number: ${loanNumber}`;
        }

        if (transactionId) {
            return `UWM import accepted successfully. Transaction ID: ${transactionId}`;
        }

        return 'UWM request completed successfully.';
    }

    _toast(title, message, variant) {
        this.dispatchEvent(
            new ShowToastEvent({
                title,
                message,
                variant
            })
        );
    }

    _reduceError(error) {
        if (!error) {
            return 'Unknown error';
        }

        if (Array.isArray(error.body)) {
            return error.body.map((x) => x.message).join(', ');
        }

        if (error.body?.message) {
            return error.body.message;
        }

        if (error.message) {
            return error.message;
        }

        try {
            return JSON.stringify(error);
        } catch (e) {
            return 'Unknown error';
        }
    }
}