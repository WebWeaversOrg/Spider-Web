import {LightningElement, api, wire, track} from 'lwc';
import {getRecord} from 'lightning/uiRecordApi';
import {refreshApex} from 'lightning/uiRecordApi';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';

import attestFreeHardCredit from '@salesforce/apex/AUSController.attestFreeHardCredit';
import orderAUS from '@salesforce/apex/AUSController.orderAUS';
import orderAUSWithFreeHardCredit from '@salesforce/apex/AUSController.orderAUSWithFreeHardCredit';
import checkCredentialsStatus from '@salesforce/apex/AUSController.checkCredentialsStatus';
import getOrderStatus from '@salesforce/apex/AUSController.getOrderStatus';
import getAUSResults from '@salesforce/apex/AUSController.getAUSResults';
import getAUSFindings from '@salesforce/apex/AUSController.getAUSFindings';
import getEZFindings from '@salesforce/apex/AUSController.getEZFindings';
import getCreditReport from '@salesforce/apex/AUSController.getCreditReport';
import selectUnderwritingMethod from '@salesforce/apex/AUSController.selectUnderwritingMethod';
import getAUSHistory from '@salesforce/apex/AUSController.getAUSHistory';

const OPP_FIELDS = ['Opportunity.UWM_Loan_Id__c', 'Opportunity.Name'];

const STATUS = {
    IDLE: 'IDLE',
    CHECKING_CREDS: 'CHECKING_CREDS',
    ATTESTING: 'ATTESTING',
    ORDERING: 'ORDERING',
    POLLING: 'POLLING',
    COMPLETED: 'COMPLETED',
    FAILED: 'FAILED'
};

const POLL_INTERVAL_MS = 5000;
const MAX_POLL_ATTEMPTS = 60;

export default class AusWorkspace extends LightningElement {
    @api recordId;

    @track ausType = 'DU';
    @track ausCreditType = 'NoSafeCheck';
    @track componentStatus = STATUS.IDLE;
    @track errorMessage = '';
    @track successMessage = '';
    @track useFreeHardCredit = false;

    // Current AUS run state
    @track currentAusRecord;
    @track decision = '';
    @track caseNumber = '';
    @track borrowersNames = '';
    @track requestId = '';
    @track orderStatus = '';

    // Findings / reports
    @track findingsUrl = '';
    @track ezFindingsUrl = '';
    @track creditReportLinks = [];

    // Credentials
    @track hasAccountCredentials = false;
    @track hasIndividualCredentials = false;
    @track credentialsChecked = false;

    // UI toggles
    @track showResultsPanel = false;

    loanNumber = '';
    pollAttempts = 0;
    pollIntervalId;
    wiredHistoryResult;

    get ausTypeOptions() {
        return [
            {label: 'Desktop Underwriter (DU)', value: 'DU'},
            {label: 'Loan Prospector (LP)', value: 'LP'}
        ];
    }

    get ausCreditTypeOptions() {
        return [
            {label: 'No Safe Check (standard)', value: 'NoSafeCheck'},
            {label: 'Safe Check', value: 'SafeCheck'},
            {label: 'Safe Check Complete', value: 'SafeCheckComplete'}
        ];
    }

    // ─── Computed properties ────────────────────────────────────────────

    get isIdle() {
        return this.componentStatus === STATUS.IDLE;
    }

    get isOrdering() {
        return this.componentStatus === STATUS.ORDERING || this.componentStatus === STATUS.ATTESTING;
    }

    get isPolling() {
        return this.componentStatus === STATUS.POLLING;
    }

    get isCompleted() {
        return this.componentStatus === STATUS.COMPLETED;
    }

    get isFailed() {
        return this.componentStatus === STATUS.FAILED;
    }

    get hasLoanNumber() {
        return !!this.loanNumber;
    }

    get disableOrder() {
        return !this.hasLoanNumber || this.isOrdering || this.isPolling;
    }

    get hasResults() {
        return this.isCompleted && (!!this.decision || !!this.borrowersNames);
    }

    get hasFindingsUrl() {
        return !!this.findingsUrl;
    }

    get hasEzFindingsUrl() {
        return !!this.ezFindingsUrl;
    }

    get hasCreditReportLinks() {
        return this.creditReportLinks.length > 0;
    }

    get hasAnyCredentials() {
        return this.hasAccountCredentials || this.hasIndividualCredentials;
    }

    get statusBadgeClass() {
        if (this.isCompleted) return 'slds-badge slds-theme_success';
        if (this.isFailed) return 'slds-badge slds-theme_error';
        if (this.isPolling || this.isOrdering) return 'slds-badge slds-theme_warning';
        return 'slds-badge';
    }

    get statusLabel() {
        if (this.componentStatus === STATUS.CHECKING_CREDS) return 'Checking credentials...';
        if (this.componentStatus === STATUS.ATTESTING) return 'Attesting...';
        if (this.isOrdering) return 'Submitting...';
        if (this.isPolling) return 'Processing (' + this.pollAttempts + ')';
        if (this.isCompleted) return 'Completed';
        if (this.isFailed) return 'Failed';
        return 'Ready';
    }

    get creditReportLinksFormatted() {
        return this.creditReportLinks.map((link, i) => ({
            key: 'cr-' + i,
            label: 'Credit Report ' + (i + 1),
            url: link
        }));
    }

    // ─── Wire ───────────────────────────────────────────────────────────

    @wire(getRecord, {recordId: '$recordId', fields: OPP_FIELDS})
    wiredOpportunity({data, error}) {
        if (data) {
            this.loanNumber = data.fields.UWM_Loan_Id__c?.value || '';
        }
        if (error) {
            this.errorMessage = 'Failed to load Opportunity data.';
        }
    }

    @wire(getAUSHistory, {opportunityId: '$recordId'})
    wiredHistory(result) {
        this.wiredHistoryResult = result;
    }

    get ausHistory() {
        return this.wiredHistoryResult?.data || [];
    }

    get hasHistory() {
        return this.ausHistory.length > 0;
    }

    get historyColumns() {
        return [
            {label: 'Type', fieldName: 'AUS_Type__c', initialWidth: 80},
            {label: 'Status', fieldName: 'AUS_Status__c', initialWidth: 100},
            {label: 'Decision', fieldName: 'Decision__c', initialWidth: 140},
            {label: 'Case #', fieldName: 'Case_Number__c', initialWidth: 160},
            {label: 'Submitted', fieldName: 'Submission_Timestamp__c', type: 'date', initialWidth: 160}
        ];
    }

    disconnectedCallback() {
        this.stopPolling();
    }

    // ─── Handlers ───────────────────────────────────────────────────────

    handleTypeChange(event) {
        this.ausType = event.detail.value;
    }

    handleCreditTypeChange(event) {
        this.ausCreditType = event.detail.value;
    }

    handleFreeHardCreditToggle(event) {
        this.useFreeHardCredit = event.target.checked;
    }

    async handleOrderAUS() {
        this.resetState();

        try {
            if (this.useFreeHardCredit) {
                // Step 1: Attest
                this.componentStatus = STATUS.ATTESTING;
                const attestResult = await attestFreeHardCredit({
                    loanNumber: this.loanNumber,
                    entityId: null,   // Lambda resolves from broker identity
                    contactId: null,
                    nmlsNumber: null
                });

                if (!attestResult?.ok) {
                    this.componentStatus = STATUS.FAILED;
                    this.errorMessage = attestResult?.message || 'Attestation failed.';
                    this.toast('Attestation Failed', this.errorMessage, 'error');
                    return;
                }

                // Step 2: Order with free hard credit
                this.componentStatus = STATUS.ORDERING;
                const orderResult = await orderAUSWithFreeHardCredit({
                    opportunityId: this.recordId,
                    entityId: null,
                    contactId: null,
                    nmlsNumber: null
                });

                if (!orderResult?.ok) {
                    this.componentStatus = STATUS.FAILED;
                    this.errorMessage = orderResult?.message || 'AUS order failed.';
                    this.toast('AUS Failed', this.errorMessage, 'error');
                    return;
                }

                this.currentAusRecord = orderResult.ausRecord;
                this.requestId = orderResult.requestId || '';
            } else {
                // Standard AUS order
                this.componentStatus = STATUS.ORDERING;

                const orderParams = {
                    ausCreditType: this.ausCreditType,
                    reissue: true
                };

                const orderResult = await orderAUS({
                    opportunityId: this.recordId,
                    ausType: this.ausType,
                    orderParams: orderParams
                });

                if (!orderResult?.ok) {
                    this.componentStatus = STATUS.FAILED;
                    this.errorMessage = orderResult?.message || 'AUS order failed.';
                    this.toast('AUS Failed', this.errorMessage, 'error');
                    return;
                }

                this.currentAusRecord = orderResult.ausRecord;
                this.requestId = orderResult.requestId || '';
            }

            this.toast('AUS Submitted', 'Order submitted. Polling for status...', 'success');
            this.componentStatus = STATUS.POLLING;
            this.startPolling();
        } catch (error) {
            this.componentStatus = STATUS.FAILED;
            this.errorMessage = this.reduceError(error);
            this.toast('AUS Error', this.errorMessage, 'error');
        }
    }

    async handleSelectMethod() {
        try {
            const result = await selectUnderwritingMethod({
                loanNumber: this.loanNumber,
                underwritingMethod: this.ausType
            });
            if (result?.ok) {
                this.toast('Selection Saved', result.message, 'success');
            } else {
                this.toast('Selection Failed', result?.message || 'Unknown error', 'error');
            }
        } catch (error) {
            this.toast('Error', this.reduceError(error), 'error');
        }
    }

    async handleViewFindings() {
        if (!this.currentAusRecord?.Id) return;
        try {
            const result = await getAUSFindings({ausResultId: this.currentAusRecord.Id});
            if (result?.ok && result?.findingsUrl) {
                this.findingsUrl = result.findingsUrl;
                window.open(result.findingsUrl, '_blank');
            } else {
                this.toast('Findings', result?.message || 'Findings not yet available.', 'warning');
            }
        } catch (error) {
            this.toast('Findings', this.reduceError(error), 'error');
        }
    }

    async handleViewEZFindings() {
        if (!this.currentAusRecord?.Id) return;
        try {
            const result = await getEZFindings({ausResultId: this.currentAusRecord.Id});
            if (result?.ok && result?.findingsDetailedPdfUrl) {
                this.ezFindingsUrl = result.findingsDetailedPdfUrl;
                window.open(result.findingsDetailedPdfUrl, '_blank');
            } else {
                this.toast('EZ Findings', result?.message || 'EZ Findings not yet available.', 'warning');
            }
        } catch (error) {
            this.toast('EZ Findings', this.reduceError(error), 'error');
        }
    }

    async handleViewCreditReport() {
        if (!this.currentAusRecord?.Id) return;
        try {
            const result = await getCreditReport({ausResultId: this.currentAusRecord.Id});
            if (result?.ok && result?.creditReportLinks?.length > 0) {
                this.creditReportLinks = result.creditReportLinks;
                // Open first link
                window.open(result.creditReportLinks[0], '_blank');
            } else {
                this.toast('Credit Report', result?.message || 'No credit report links available.', 'warning');
            }
        } catch (error) {
            this.toast('Credit Report', this.reduceError(error), 'error');
        }
    }

    async handleCheckCredentials() {
        this.componentStatus = STATUS.CHECKING_CREDS;
        try {
            const result = await checkCredentialsStatus({
                entityId: '', // Lambda resolves from auth context
                loanNumber: this.loanNumber
            });
            if (result?.ok) {
                this.hasAccountCredentials = result.hasAccountCredentials || false;
                this.hasIndividualCredentials = result.hasIndividualCredentials || false;
                this.credentialsChecked = true;
                this.toast('Credentials', result.message, this.hasAnyCredentials ? 'success' : 'warning');
            } else {
                this.toast('Credentials', result?.message || 'Failed to check credentials.', 'error');
            }
        } catch (error) {
            this.toast('Error', this.reduceError(error), 'error');
        } finally {
            this.componentStatus = STATUS.IDLE;
        }
    }

    // ─── Polling ────────────────────────────────────────────────────────

    startPolling() {
        this.pollAttempts = 0;
        this.pollIntervalId = setInterval(() => {
            this.pollForStatus();
        }, POLL_INTERVAL_MS);
    }

    stopPolling() {
        if (this.pollIntervalId) {
            clearInterval(this.pollIntervalId);
            this.pollIntervalId = null;
        }
    }

    async pollForStatus() {
        this.pollAttempts++;

        if (this.pollAttempts > MAX_POLL_ATTEMPTS) {
            this.stopPolling();
            this.componentStatus = STATUS.FAILED;
            this.errorMessage = 'AUS polling timed out after ' + MAX_POLL_ATTEMPTS + ' attempts.';
            this.toast('AUS Timeout', this.errorMessage, 'warning');
            return;
        }

        try {
            const result = await getOrderStatus({ausResultId: this.currentAusRecord.Id});

            if (result?.ok) {
                this.orderStatus = result.orderStatus || '';

                if (result.orderStatus === 'Completed') {
                    this.stopPolling();
                    await this.fetchFullResults();
                    return;
                }

                if (result.orderStatus === 'Failed') {
                    this.stopPolling();
                    this.componentStatus = STATUS.FAILED;
                    this.errorMessage = result.message || 'AUS order failed.';
                    this.toast('AUS Failed', this.errorMessage, 'error');
                    this.refreshHistory();
                    return;
                }
                // Still InProgress — keep polling
            }
        } catch (error) {
            // Transient errors during polling — keep trying
        }
    }

    async fetchFullResults() {
        try {
            const result = await getAUSResults({ausResultId: this.currentAusRecord.Id});
            if (result?.ok) {
                this.decision = result.decision || '';
                this.caseNumber = result.caseNumber || '';
                this.borrowersNames = result.borrowersNames || '';
                this.currentAusRecord = result.ausRecord;
                this.componentStatus = STATUS.COMPLETED;
                this.showResultsPanel = true;
                this.successMessage = 'AUS completed: ' + (this.decision || 'See results');
                this.toast('AUS Complete', this.successMessage, 'success');
            } else {
                this.componentStatus = STATUS.COMPLETED;
                this.successMessage = 'AUS completed. Results may still be loading.';
                this.toast('AUS Complete', this.successMessage, 'info');
            }
        } catch (error) {
            this.componentStatus = STATUS.COMPLETED;
        }
        this.refreshHistory();
    }

    refreshHistory() {
        if (this.wiredHistoryResult) {
            refreshApex(this.wiredHistoryResult);
        }
    }

    // ─── Helpers ────────────────────────────────────────────────────────

    resetState() {
        this.errorMessage = '';
        this.successMessage = '';
        this.decision = '';
        this.caseNumber = '';
        this.borrowersNames = '';
        this.requestId = '';
        this.orderStatus = '';
        this.findingsUrl = '';
        this.ezFindingsUrl = '';
        this.creditReportLinks = [];
        this.showResultsPanel = false;
        this.currentAusRecord = null;
        this.stopPolling();
    }

    toast(title, message, variant) {
        this.dispatchEvent(new ShowToastEvent({title, message, variant}));
    }

    reduceError(error) {
        if (Array.isArray(error?.body)) return error.body.map((e) => e.message).join(', ');
        return error?.body?.message || error?.message || 'Unknown error';
    }
}