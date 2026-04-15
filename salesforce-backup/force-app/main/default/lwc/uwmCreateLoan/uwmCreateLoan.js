// uwmCreateLoan.js
import {LightningElement, api, track} from 'lwc';
import createInUwm from '@salesforce/apex/UwmLoanCreateController.createInUwm';

export default class UwmCreateLoan extends LightningElement {
    @api recordId; // Lead Id passed from the record page
    @track loading = false;
    @track result;  // Stores Apex response
    @track error;

    handleCreateLoan() {
        this.loading = true;
        this.result = null;
        this.error = null;

        createInUwm({leadId: this.recordId})
            .then(res => {
                this.loading = false;
                this.result = res;

                // Directly access IDs
                const oppId = res.opportunityId;
                const uwmLoanId = res.uwmLoanId;

                // Example: populate a modal or console log
                console.log('Opportunity ID:', oppId);
                console.log('UWM Loan ID:', uwmLoanId);

                // Optional: show toast / alert
                alert(`UWM Loan created!\nLoan ID: ${uwmLoanId}\nOpportunity ID: ${oppId}`);
            })
            .catch(err => {
                this.loading = false;
                this.error = err;
                console.error('Error creating UWM loan', err);
                alert('Error creating UWM loan: ' + JSON.stringify(err));
            });
    }
}