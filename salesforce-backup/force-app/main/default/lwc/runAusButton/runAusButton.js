import {LightningElement, api, track} from 'lwc';
import orderAUS from '@salesforce/apex/AUSController.orderAUS';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';

export default class RunAusButton extends LightningElement {
    @api recordId; // Opportunity Id injected by SF page
    @track ausType = 'DU';
    @track isBusy = false;
    @track statusMessage = '';

    get ausOptions() {
        return [
            {label: 'DU', value: 'DU'},
            {label: 'LP', value: 'LP'}
        ];
    }

    handleTypeChange(e) {
        this.ausType = e.detail.value;
    }

    async handleRun() {
        this.isBusy = true;
        this.statusMessage = 'Submitting AUS...';

        try {
            const res = await orderAUS({opportunityId: this.recordId, ausType: this.ausType, orderParams: {}});

            this.dispatchEvent(
                new ShowToastEvent({
                    title: 'AUS Submitted',
                    message: `Status: ${res?.ausRecord?.AUS_Status__c || 'Unknown'}`,
                    variant: 'success'
                })
            );

            this.statusMessage = `Done. AUS Record: ${res?.ausRecord?.Id || ''}`;
        } catch (err) {
            const msg = err?.body?.message || err?.message || 'Unknown error';
            this.dispatchEvent(
                new ShowToastEvent({
                    title: 'AUS Error',
                    message: msg,
                    variant: 'error'
                })
            );
            this.statusMessage = `Error: ${msg}`;
        } finally {
            this.isBusy = false;
        }
    }
}