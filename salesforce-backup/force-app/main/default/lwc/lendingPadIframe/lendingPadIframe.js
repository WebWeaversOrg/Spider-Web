import {LightningElement, api} from 'lwc';

export default class LendingPadIframe extends LightningElement {
    @api loanId;

    get iframeUrl() {
        return `https://prod.lendingpad.com/web/#/company/loans/${this.loanId}`;
    }
}