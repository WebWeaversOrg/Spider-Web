import { LightningElement, api, wire } from 'lwc';
import getHighlights from '@salesforce/apex/LoanHighlightsController.getHighlights';

const CURRENCY_FMT = new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 0
});

export default class LoanHighlights extends LightningElement {
    @api recordId;

    highlights = null;
    error = null;

    @wire(getHighlights, { opportunityId: '$recordId' })
    wired({ data, error }) {
        if (data) {
            this.highlights = {
                loanNumber:     data.loanNumber   || null,
                easeHubUrl:     data.easeHubUrl   || null,
                loanAmount:     data.loanAmount    ? CURRENCY_FMT.format(data.loanAmount) : '—',
                appraisedValue: data.appraisedValue ? CURRENCY_FMT.format(data.appraisedValue) : '—',
                ltv:            data.ltv    != null ? data.ltv.toFixed(2) + '%' : '—',
                fico:           data.fico   != null ? String(data.fico) : '—',
                interestRate:   data.interestRate != null ? data.interestRate.toFixed(3) + '%' : '—',
                address:        data.address     || '—',
                frontendDti:    data.frontendDti || '—',
                backendDti:     data.backendDti  || '—',
                hasLoan:        !!data.loanNumber,
                hasEaseHub:     !!data.easeHubUrl
            };
            this.error = null;
        } else if (error) {
            this.error = error;
        }
    }
}
