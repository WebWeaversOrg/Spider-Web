import {LightningElement, api, track} from 'lwc';
import {NavigationMixin} from 'lightning/navigation';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';

import checkReadiness from '@salesforce/apex/UwmLoanCreateController.checkReadiness';
import createInUwm from '@salesforce/apex/UwmLoanCreateController.createInUwm';

const STATUS = {
    IDLE: 'IDLE',
    LOADING: 'LOADING',
    READY: 'READY',
    NOT_READY: 'NOT_READY',
    SUBMITTING: 'SUBMITTING',
    SUCCESS: 'SUCCESS',
    ERROR: 'ERROR'
};

export default class CreateInUwm extends NavigationMixin(LightningElement) {
    @api recordId;

    @track readinessItems = [];
    @track missingItems = [];
    @track overallReady = false;

    @track readinessMessage = 'Loading checklist...';
    @track errorMessage = '';
    @track successMessage = '';
    @track debugMessage = '';

    @track loading = false;
    @track creating = false;
    @track componentStatus = STATUS.IDLE;

    @track loanNumber = '';
    @track requestId = '';
    @track transactionId = '';
    @track opportunityId = '';

    @track showChecklist = true;
    @track showSummary = true;
    @track showSubmissionResult = true;
    @track showDebug = false;
    @track debugMode = false;

    @track lastRefreshAt = null;
    @track lastSubmitAt = null;

    @track checklistStats = {
        total: 0,
        passed: 0,
        failed: 0
    };

    _autoRefreshInterval;

    connectedCallback() {
        this.initializeComponent();
        this._autoRefreshInterval = setInterval(() => {
            if (!this.creating && !this.loading) {
                this.loadReadiness();
            }
        }, 30000);
    }

    disconnectedCallback() {
        if (this._autoRefreshInterval) {
            clearInterval(this._autoRefreshInterval);
        }
    }

    async initializeComponent() {
        this.resetTransientState();
        await this.loadReadiness();
    }

    resetTransientState() {
        this.errorMessage = '';
        this.successMessage = '';
        this.debugMessage = '';
        this.loanNumber = '';
        this.requestId = '';
        this.transactionId = '';
        this.opportunityId = '';
    }

    get statusLabel() {
        switch (this.componentStatus) {
            case STATUS.LOADING:
                return 'Loading';
            case STATUS.READY:
                return 'Ready';
            case STATUS.NOT_READY:
                return 'Not Ready';
            case STATUS.SUBMITTING:
                return 'Submitting';
            case STATUS.SUCCESS:
                return 'Success';
            case STATUS.ERROR:
                return 'Error';
            default:
                return 'Idle';
        }
    }

    get statusClass() {
        switch (this.componentStatus) {
            case STATUS.READY:
                return 'status-pill status-ready';
            case STATUS.NOT_READY:
                return 'status-pill status-not-ready';
            case STATUS.SUBMITTING:
                return 'status-pill status-submitting';
            case STATUS.SUCCESS:
                return 'status-pill status-success';
            case STATUS.ERROR:
                return 'status-pill status-error';
            case STATUS.LOADING:
                return 'status-pill status-loading';
            default:
                return 'status-pill status-idle';
        }
    }

    get disableCreate() {
        return this.loading || this.creating || !this.overallReady;
    }

    get disableRefresh() {
        return this.loading || this.creating;
    }

    get showErrorBanner() {
        return !!this.errorMessage;
    }

    get showSuccessBanner() {
        return !!this.successMessage;
    }

    get showChecklistSection() {
        return this.showChecklist && this.hasChecklistItems;
    }

    get showMissingSection() {
        return this.missingItems && this.missingItems.length > 0;
    }

    get showSubmissionSection() {
        return this.showSubmissionResult && this.hasSubmissionResult;
    }

    get hasChecklistItems() {
        return Array.isArray(this.readinessItems) && this.readinessItems.length > 0;
    }

    get hasSubmissionResult() {
        return !!(this.loanNumber || this.requestId || this.transactionId || this.opportunityId);
    }

    get passedCount() {
        return this.checklistStats.passed;
    }

    get failedCount() {
        return this.checklistStats.failed;
    }

    get totalCount() {
        return this.checklistStats.total;
    }

    get readinessPercent() {
        if (!this.totalCount) {
            return 0;
        }
        return Math.round((this.passedCount / this.totalCount) * 100);
    }

    get readinessPercentStyle() {
        return `width:${this.readinessPercent}%`;
    }

    get summaryText() {
        if (this.loading) {
            return 'Loading checklist from Apex...';
        }
        if (this.creating) {
            return 'Submitting loan package to UWM...';
        }
        if (this.overallReady) {
            return 'Lead passed all required Create in UWM checks.';
        }
        return 'Lead is missing required items before Create in UWM can run.';
    }

    get actionHelpText() {
        if (this.creating) {
            return 'Submission in progress. Please wait.';
        }
        if (this.loading) {
            return 'Checklist refresh in progress.';
        }
        if (this.overallReady) {
            return 'Everything required for submission is complete.';
        }
        return 'Complete all failed checklist items to enable submission.';
    }

    get refreshLabel() {
        return this.loading ? 'Refreshing...' : 'Refresh Checklist';
    }

    get createLabel() {
        return this.creating ? 'Creating in UWM...' : 'Create in UWM';
    }

    get checklistToggleLabel() {
        return this.showChecklist ? 'Hide Checklist' : 'Show Checklist';
    }

    get summaryToggleLabel() {
        return this.showSummary ? 'Hide Summary' : 'Show Summary';
    }

    get submissionToggleLabel() {
        return this.showSubmissionResult ? 'Hide Submission' : 'Show Submission';
    }

    get debugToggleLabel() {
        return this.showDebug ? 'Hide Debug' : 'Show Debug';
    }

    get hasLastRefreshAt() {
        return !!this.lastRefreshAt;
    }

    get hasLastSubmitAt() {
        return !!this.lastSubmitAt;
    }

    get formattedLastRefreshAt() {
        return this.formatDateTime(this.lastRefreshAt);
    }

    get formattedLastSubmitAt() {
        return this.formatDateTime(this.lastSubmitAt);
    }

    get resultRows() {
        const rows = [];

        if (this.loanNumber) {
            rows.push({key: 'loanNumber', label: 'UWM Loan Number', value: this.loanNumber});
        }
        if (this.requestId) {
            rows.push({key: 'requestId', label: 'Request ID', value: this.requestId});
        }
        if (this.transactionId) {
            rows.push({key: 'transactionId', label: 'Transaction ID', value: this.transactionId});
        }
        if (this.opportunityId) {
            rows.push({key: 'opportunityId', label: 'Opportunity ID', value: this.opportunityId});
        }

        return rows;
    }

    get checklistRows() {
        return (this.readinessItems || []).map((item, index) => {
            const passed = !!item.passed;
            return {
                ...item,
                rowKey: item.key || `row-${index}`,
                statusText: passed ? 'Ready' : 'Missing',
                statusClass: passed ? 'pill ready' : 'pill missing',
                rowClass: passed ? 'row row-passed' : 'row row-failed',
                iconName: passed ? 'utility:success' : 'utility:error',
                iconVariant: passed ? 'success' : 'error'
            };
        });
    }

    get missingRows() {
        return (this.missingItems || []).map((label, index) => ({
            key: `missing-${index}`,
            label
        }));
    }

    handleRefreshChecklist() {
        this.loadReadiness();
    }

    toggleChecklist() {
        this.showChecklist = !this.showChecklist;
    }

    toggleSummary() {
        this.showSummary = !this.showSummary;
    }

    toggleSubmission() {
        this.showSubmissionResult = !this.showSubmissionResult;
    }

    toggleDebug() {
        this.showDebug = !this.showDebug;
    }

    handleDebugModeChange(event) {
        this.debugMode = event.target.checked;
        this.debugMessage = this.debugMode
            ? 'Debug mode enabled. Extra client-side diagnostics are active.'
            : 'Debug mode disabled.';
    }

    async handleCreate() {
        if (this.disableCreate) {
            return;
        }

        this.creating = true;
        this.componentStatus = STATUS.SUBMITTING;
        this.errorMessage = '';
        this.successMessage = '';
        this.debugMessage = '';

        try {
            this.logDebug('Starting Create in UWM submission.');

            const result = await createInUwm({leadId: this.recordId});

            this.logDebug(`Create response: ${JSON.stringify(result)}`);

            if (!result?.success) {
                this.applyFailureResult(result);
                this.showToast('Create in UWM', this.errorMessage || 'Submission failed.', 'error');

                // Even on partial failure, if an Opportunity was created, navigate to it.
                const partialOppId =
                    result?.opportunityId ||
                    result?.combinedIds?.OpportunityId ||
                    '';
                if (partialOppId) {
                    this.opportunityId = partialOppId;
                    setTimeout(() => {
                        this.navigateToRecord(partialOppId, 'Opportunity');
                    }, 1500);
                }
                return;
            }

            this.applySuccessResult(result);
            const toastMsg = result?.loanNumberPendingWebhook
                ? 'UWM import accepted — awaiting loan number via webhook.'
                : result?.uwmLoanId
                    ? `UWM loan created: ${result.uwmLoanId}`
                    : this.successMessage;
            this.showToast('Create in UWM', toastMsg, 'success');

            if (this.opportunityId) {
                setTimeout(() => {
                    this.navigateToRecord(this.opportunityId, 'Opportunity');
                }, 300);
            }
        } catch (error) {
            const msg = this.normalizeError(error, 'Unexpected error while creating in UWM.');
            this.componentStatus = STATUS.ERROR;
            this.errorMessage = msg;
            this.logDebug(`Exception during Create in UWM: ${msg}`);
            this.showToast('Create in UWM', msg, 'error');
        } finally {
            this.creating = false;
            this.lastSubmitAt = new Date().toISOString();
        }
    }

    handleNavigateToOpportunity() {
        if (!this.opportunityId) {
            return;
        }
        this.navigateToRecord(this.opportunityId, 'Opportunity');
    }

    async handleReloadAll() {
        this.resetTransientState();
        await this.loadReadiness();
    }

    async handleCopyLoanNumber() {
        if (!this.loanNumber) {
            return;
        }
        await this.copyToClipboard(this.loanNumber, 'Loan number copied.');
    }

    async handleCopyRequestId() {
        if (!this.requestId) {
            return;
        }
        await this.copyToClipboard(this.requestId, 'Request ID copied.');
    }

    async handleCopyTransactionId() {
        if (!this.transactionId) {
            return;
        }
        await this.copyToClipboard(this.transactionId, 'Transaction ID copied.');
    }

    async handleCopyOpportunityId() {
        if (!this.opportunityId) {
            return;
        }
        await this.copyToClipboard(this.opportunityId, 'Opportunity ID copied.');
    }

    async loadReadiness() {
        this.loading = true;
        this.componentStatus = STATUS.LOADING;
        this.errorMessage = '';
        this.successMessage = '';

        try {
            this.logDebug(`Loading readiness for Lead ${this.recordId}`);

            const result = await checkReadiness({leadId: this.recordId});

            this.logDebug(`Readiness response: ${JSON.stringify(result)}`);

            this.readinessItems = result?.checklist || [];
            this.missingItems = result?.missing || [];
            this.overallReady = !!result?.ready;
            this.readinessMessage = result?.message || 'Checklist loaded.';
            this.lastRefreshAt = new Date().toISOString();

            this.calculateChecklistStats();

            this.componentStatus = this.overallReady ? STATUS.READY : STATUS.NOT_READY;
        } catch (error) {
            this.readinessItems = [];
            this.missingItems = [];
            this.overallReady = false;
            this.readinessMessage = 'Checklist failed to load.';
            this.errorMessage = this.normalizeError(error, 'Failed to load readiness checklist.');
            this.calculateChecklistStats();
            this.componentStatus = STATUS.ERROR;
            this.logDebug(`Readiness load failed: ${this.errorMessage}`);
        } finally {
            this.loading = false;
        }
    }

    applySuccessResult(result) {
        this.loanNumber = result?.loanNumber || '';
        this.requestId = result?.requestId || '';
        this.transactionId = result?.transactionId || '';
        this.opportunityId = result?.opportunityId || '';

        this.successMessage = this.buildSuccessMessage(result);
        this.errorMessage = '';
        this.componentStatus = STATUS.SUCCESS;
    }

    applyFailureResult(result) {
        this.readinessItems = result?.checklist || this.readinessItems;
        this.calculateChecklistStats();

        this.errorMessage = result?.message || 'UWM submission failed.';
        this.successMessage = '';
        this.componentStatus = STATUS.ERROR;
    }

    calculateChecklistStats() {
        const items = this.readinessItems || [];
        const passed = items.filter((item) => !!item.passed).length;
        const failed = items.length - passed;

        this.checklistStats = {
            total: items.length,
            passed,
            failed
        };
    }

    buildSuccessMessage(result) {
        const loanNumber = result?.loanNumber || 'Unknown';
        return `Created in UWM successfully. Loan Number: ${loanNumber}`;
    }

    navigateToRecord(recordId, objectApiName) {
        this[NavigationMixin.Navigate]({
            type: 'standard__recordPage',
            attributes: {
                recordId,
                objectApiName,
                actionName: 'view'
            }
        });
    }

    showToast(title, message, variant) {
        this.dispatchEvent(
            new ShowToastEvent({
                title,
                message,
                variant
            })
        );
    }

    normalizeError(error, fallback) {
        return error?.body?.message || error?.message || fallback;
    }

    formatDateTime(value) {
        if (!value) {
            return '';
        }

        try {
            return new Intl.DateTimeFormat('en-US', {
                year: 'numeric',
                month: 'short',
                day: '2-digit',
                hour: 'numeric',
                minute: '2-digit',
                second: '2-digit'
            }).format(new Date(value));
        } catch (e) {
            return value;
        }
    }

    async copyToClipboard(value, successToast) {
        try {
            await navigator.clipboard.writeText(value);
            this.showToast('Copied', successToast, 'success');
        } catch (error) {
            this.showToast('Copy Failed', 'Could not copy value to clipboard.', 'error');
        }
    }

    logDebug(message) {
        if (!this.debugMode) {
            return;
        }

        const now = new Date().toISOString();
        this.debugMessage = `[${now}] ${message}`;
        // eslint-disable-next-line no-console
        console.log(`[CreateInUwm] ${message}`);
    }
}