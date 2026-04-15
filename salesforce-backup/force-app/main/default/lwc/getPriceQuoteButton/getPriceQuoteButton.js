import {LightningElement, api} from 'lwc';
import createTestQuote from '@salesforce/apex/PricingController.createTestQuote';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';

export default class GetPriceQuoteButton extends LightningElement {
    @api recordId;

    async handleClick() {
        try {
            await createTestQuote({opportunityId: this.recordId});

            this.dispatchEvent(
                new ShowToastEvent({
                    title: "Quote Saved",
                    message: "Pricing Snapshot created successfully.",
                    variant: "success"
                })
            );

            // refresh page so related list updates
            window.location.reload();

        } catch (error) {
            this.dispatchEvent(
                new ShowToastEvent({
                    title: "Error",
                    message: error.body.message,
                    variant: "error"
                })
            );
        }
    }
}