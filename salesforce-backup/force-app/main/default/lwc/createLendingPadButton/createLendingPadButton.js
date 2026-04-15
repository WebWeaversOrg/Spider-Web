import {LightningElement, api} from 'lwc';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';
import createLoan from '@salesforce/apex/LendingPadService.createLoan';

export default class CreateLendingPadButton extends LightningElement {
    @api recordId;
    isLoading = false;

    handleClick() {
        if (this.isLoading) return; // prevent double clicks
        this.isLoading = true;

        createLoan({recordId: this.recordId})
            .then(result => {
                this.dispatchEvent(
                    new ShowToastEvent({
                        title: 'Success',
                        message: 'Loan sent to LendingPad successfully!',
                        variant: 'success',
                    })
                );
            })
            .catch(error => {
                let message = 'Unknown error';
                if (error?.body?.message) message = error.body.message;

                this.dispatchEvent(
                    new ShowToastEvent({
                        title: 'Error',
                        message: message,
                        variant: 'error',
                    })
                );
            })
            .finally(() => {
                this.isLoading = false;
            });
    }
}