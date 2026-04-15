import {LightningElement, api, wire} from 'lwc';
import getEaseLinks from '@salesforce/apex/UwmEaseHubController.getEaseLinks';

export default class UwmEaseHub extends LightningElement {
    @api recordId;

    result = null;
    error = null;

    @wire(getEaseLinks, {opportunityId: '$recordId'})
    wiredLinks(wireResult) {
        if (wireResult.data) {
            this.result = wireResult.data;
            this.error = null;
        } else if (wireResult.error) {
            this.result = null;
            this.error = this.reduceError(wireResult.error);
        }
    }

    get isReady() {
        return this.result && this.result.ready === true;
    }

    get notReadyMessage() {
        if (this.result && !this.result.ready) {
            return this.result.errorMessage || 'No EASE links available yet.';
        }
        return '';
    }

    get loanNumber() {
        return this.result && this.result.loanNumber ? this.result.loanNumber : '';
    }

    get links() {
        return this.result && Array.isArray(this.result.links) ? this.result.links : [];
    }

    // Returns the URL to embed in the iframe. Prefers the `loanApplication`
    // root link (the EASE loan home, no deep-link fragment) so the LO lands
    // on the loan summary inside the iframe rather than a sub-section. Falls
    // back to whatever the first link is if `loanApplication` isn't present
    // (e.g., when only the EASE landing-page fallback is available because
    // the obfuscated IDs aren't backfilled yet).
    get iframeUrl() {
        const list = this.links;
        if (!list.length) return '';
        const root = list.find((l) => l && l.key === 'loanApplication');
        return root ? root.url : list[0].url;
    }

    handleOpen(event) {
        const url = event.currentTarget && event.currentTarget.dataset
            ? event.currentTarget.dataset.url
            : null;
        if (url) {
            window.open(url, '_blank', 'noopener,noreferrer');
        }
    }

    reduceError(err) {
        if (!err) return 'Unknown error';
        if (Array.isArray(err.body)) return err.body.map((e) => e.message).join(', ');
        if (err.body && err.body.message) return err.body.message;
        if (err.message) return err.message;
        try {
            return JSON.stringify(err);
        } catch (e) {
            return 'Unknown error';
        }
    }
}