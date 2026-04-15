import {LightningElement, api, wire} from 'lwc';
import {getRecord, getFieldValue} from 'lightning/uiRecordApi';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';
import exportLoan from '@salesforce/apex/LoanExportController.exportLoan';
import LOAN_NUM_FIELD from '@salesforce/schema/Opportunity.UWM_Loan_Number__c';

export default class UwmLoanExport extends LightningElement {
    @api recordId;

    loanNumber = '';
    loading = false;
    errorMessage = null;

    @wire(getRecord, {recordId: '$recordId', fields: [LOAN_NUM_FIELD]})
    wiredOpp({data}) {
        if (data) {
            this.loanNumber = getFieldValue(data, LOAN_NUM_FIELD) || '';
        }
    }

    async handleExport() {
        this.loading = true;
        this.errorMessage = null;

        try {
            const r = await exportLoan({opportunityId: this.recordId});

            if (r.success && r.downloadUrl) {
                // The presigned URL has Content-Disposition: attachment baked in,
                // so a plain navigation triggers a Save dialog instead of rendering
                // the XML in the browser. Hidden anchor with download attr is the
                // friendliest pattern (no popup blocker, no left-behind tab).
                const fileName = r.filename || `ulad_${r.loanNumber || this.loanNumber}.${r.format || 'xml'}`;
                const a = document.createElement('a');
                a.href = r.downloadUrl;
                a.download = fileName;
                a.rel = 'noopener';
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);

                this.dispatchEvent(new ShowToastEvent({
                    title: 'Export Downloaded',
                    message: `${fileName}${r.sizeBytes ? ' (' + this.formatBytes(r.sizeBytes) + ')' : ''}`,
                    variant: 'success'
                }));
            } else {
                this.errorMessage = r.errorMessage || 'Export failed';
            }
        } catch (error) {
            this.errorMessage = error?.body?.message || error?.message || 'Export failed';
        } finally {
            this.loading = false;
        }
    }

    get hasLoanNumber() {
        return !!this.loanNumber;
    }

    get exportDisabled() {
        return !this.hasLoanNumber || this.loading;
    }

    get buttonLabel() {
        return this.loading ? 'Downloading...' : 'Download ULAD Export';
    }

    formatBytes(bytes) {
        if (!bytes) return '0 B';
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / 1048576).toFixed(1) + ' MB';
    }
}