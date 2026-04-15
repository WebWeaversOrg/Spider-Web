import {LightningElement, api, wire} from 'lwc';
import {getRecord, getFieldValue} from 'lightning/uiRecordApi';
import {refreshApex} from '@salesforce/apex';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';
import syncStatus from '@salesforce/apex/LoanStatusController.syncStatus';

import TXN_FIELD from '@salesforce/schema/Opportunity.UWM_Transaction_Id__c';
import LOAN_ID_FIELD from '@salesforce/schema/Opportunity.UWM_Loan_ID__c';
import EASE_FIELD from '@salesforce/schema/Opportunity.EASE_Loan_Info__c';
import LOAN_NUM_FIELD from '@salesforce/schema/Opportunity.UWM_Loan_Number__c';
import STATUS_FIELD from '@salesforce/schema/Opportunity.UWM_Status__c';
import SYNC_FIELD from '@salesforce/schema/Opportunity.UWM_Last_Sync__c';
import MODIFIED_FIELD from '@salesforce/schema/Opportunity.LastModifiedDate';

const FIELDS = [TXN_FIELD, LOAN_ID_FIELD, EASE_FIELD, LOAN_NUM_FIELD, STATUS_FIELD, SYNC_FIELD, MODIFIED_FIELD];

// Auto-refresh interval. 60s is the sweet spot — slow enough not to chew
// through API limits or feel jittery, fast enough that the LO sees status
// changes within the lifecycle of looking at one loan. Don't drop this below
// 30s without considering Apex governor / UWM rate limit impact at scale.
const POLL_INTERVAL_MS = 120000;

export default class UwmOpportunityStatus extends LightningElement {
    @api recordId;

    wiredResult;
    transactionId = '';
    loanNumber = '';
    loanUrl = '';
    uwmLoanNumber = '';
    uwmStatus = '';
    uwmLastSync = '';
    lastModifiedDate = '';
    wireErrorMessage = '';
    isFirstLoad = true;
    isRefreshing = false;
    isSyncing = false;
    syncResultMessage = '';

    // Auto-refresh state. The HTML already had an `if:true={isPolling}` slot
    // and a `{lastError}` slot waiting for these to be wired up — adding the
    // backing JS lights up the existing template hooks rather than introducing
    // new markup. Polling is started lazily inside wiredOpp once we know the
    // Opp actually has a UWM loan number to sync against (no point hammering
    // syncStatus on Opps that haven't been imported to UWM yet).
    pollIntervalId = null;
    isPolling = false;
    lastError = '';

    @wire(getRecord, {recordId: '$recordId', fields: FIELDS})
    wiredOpp(result) {
        this.wiredResult = result;
        const {data, error} = result;
        if (data) {
            this.isFirstLoad = false;
            this.wireErrorMessage = '';
            this.transactionId = getFieldValue(data, TXN_FIELD) || '';
            this.loanNumber = getFieldValue(data, LOAN_ID_FIELD) || '';
            this.loanUrl = getFieldValue(data, EASE_FIELD) || '';
            // UWM_Loan_Number__c is a legacy field that's always blank on
            // createInUwm-imported loans (the real number lands in
            // UWM_Loan_ID__c via the webhook). Fall back so the display and
            // the Sync button's disable logic see the real value.
            this.uwmLoanNumber = getFieldValue(data, LOAN_NUM_FIELD)
                || getFieldValue(data, LOAN_ID_FIELD)
                || '';
            this.uwmStatus = getFieldValue(data, STATUS_FIELD) || '';
            this.uwmLastSync = getFieldValue(data, SYNC_FIELD) || '';
            this.lastModifiedDate = getFieldValue(data, MODIFIED_FIELD) || '';

            // Kick off auto-polling once we know there's a loan number to
            // sync. We check `pollIntervalId` to ensure we only start once,
            // even though wiredOpp can re-fire whenever any tracked field
            // changes. If the loan number arrives later (via a webhook
            // landing while the LO is on the page), this will pick it up
            // on the next wire fire and start polling at that point.
            if (this.uwmLoanNumber && !this.pollIntervalId) {
                this.startAutoSync();
            }
        }
        if (error) {
            this.isFirstLoad = false;
            this.wireErrorMessage = error?.body?.message || 'Failed to load UWM status.';
        }
    }

    disconnectedCallback() {
        // Critical: clearing the interval prevents a leaked timer if the LO
        // navigates away from the Opportunity page. Without this, the
        // setInterval keeps firing forever and the component reference can't
        // be GC'd, causing memory growth across navigation.
        this.stopAutoSync();
    }

    startAutoSync() {
        if (this.pollIntervalId) return; // already polling
        this.isPolling = true;
        // Fire one sync immediately so the LO sees fresh data on page load
        // instead of waiting a full minute for the first interval tick.
        this.silentSyncFromUwm();
        this.pollIntervalId = setInterval(() => this.silentSyncFromUwm(), POLL_INTERVAL_MS);
    }

    stopAutoSync() {
        this.isPolling = false;
        if (this.pollIntervalId) {
            clearInterval(this.pollIntervalId);
            this.pollIntervalId = null;
        }
    }

    async silentSyncFromUwm() {
        // Silent variant of handleSyncFromUwm — same Apex call, but no toast
        // notifications. Toasts every 60 seconds would spam the LO into a
        // useless habit of dismissing them. Errors land on `lastError` so the
        // existing error panel surfaces them visually instead.
        if (this.isSyncing) return;
        if (!this.recordId || !this.uwmLoanNumber) return;
        this.isSyncing = true;
        try {
            const r = await syncStatus({opportunityId: this.recordId});
            if (r.success) {
                this.lastError = '';
                await refreshApex(this.wiredResult);
            } else {
                this.lastError = r.errorMessage || 'Auto-sync failed';
            }
        } catch (e) {
            this.lastError = e?.body?.message || 'Auto-sync error';
        } finally {
            this.isSyncing = false;
        }
    }

    async handleManualRefresh() {
        if (this.isRefreshing || !this.wiredResult) return;
        this.isRefreshing = true;
        try {
            await refreshApex(this.wiredResult);
            this.showToast('Refreshed', 'UWM status refreshed.', 'success');
        } catch (e) {
            this.showToast('Refresh Failed', e?.body?.message || 'Could not refresh.', 'error');
        } finally {
            this.isRefreshing = false;
        }
    }

    async handleSyncFromUwm() {
        if (this.isSyncing) return;
        this.isSyncing = true;
        this.syncResultMessage = '';
        try {
            const r = await syncStatus({opportunityId: this.recordId});
            if (r.success) {
                const statusText = r.mappedStatus || r.currentStatus || 'Unknown';
                this.showToast('UWM Status Synced', `Current status: ${statusText}`, 'success');
                await refreshApex(this.wiredResult);
            } else {
                this.syncResultMessage = r.errorMessage || 'Sync failed';
                this.showToast('Sync Failed', r.errorMessage, 'error');
            }
        } catch (e) {
            this.syncResultMessage = e?.body?.message || 'Sync error';
            this.showToast('Sync Error', this.syncResultMessage, 'error');
        } finally {
            this.isSyncing = false;
        }
    }

    handleOpenLoanUrl() {
        if (this.loanUrl) window.open(this.loanUrl, '_blank');
    }

    get showSpinner() {
        return this.isFirstLoad;
    }

    get disableRefresh() {
        return this.isRefreshing;
    }

    get disableSync() {
        return this.isSyncing || !this.uwmLoanNumber;
    }

    get syncButtonLabel() {
        return this.isSyncing ? 'Syncing...' : 'Sync from UWM';
    }

    get refreshButtonLabel() {
        return this.isRefreshing ? 'Refreshing...' : 'Refresh Now';
    }

    get hasLoanUrl() {
        return !!this.loanUrl;
    }

    get hasUwmLoanNumber() {
        return !!this.uwmLoanNumber;
    }

    get hasSyncError() {
        return !!this.syncResultMessage;
    }

    // The HTML's "Last Error" panel was already wired to {hasLastError} +
    // {lastError} but the JS never defined them — adding this getter (and
    // the lastError field above) lights up that template region for the
    // background polling errors that silentSyncFromUwm captures.
    get hasLastError() {
        return !!this.lastError;
    }

    get isSuccessStatus() {
        return !!this.loanNumber;
    }

    get isPendingStatus() {
        return !!this.transactionId && !this.loanNumber;
    }

    get statusPillLabel() {
        if (this.wireErrorMessage) return 'Error';
        if (this.isSuccessStatus) return 'Synced';
        if (this.isPendingStatus) return 'Pending';
        return 'Idle';
    }

    get statusPillClass() {
        if (this.wireErrorMessage) return 'status-pill status-error';
        if (this.isSuccessStatus) return 'status-pill status-success';
        if (this.isPendingStatus) return 'status-pill status-pending';
        return 'status-pill status-idle';
    }

    get statusMessage() {
        if (this.wireErrorMessage) return this.wireErrorMessage;
        if (this.isSuccessStatus) return `Loan number synced to Salesforce: ${this.loanNumber}`;
        if (this.isPendingStatus) return 'Waiting for webhook to write the UWM loan number...';
        if (!this.transactionId) return 'No UWM transaction has been recorded on this Opportunity yet.';
        return 'UWM status loaded.';
    }

    get displayTransactionId() {
        return this.transactionId || '—';
    }

    get displayLoanNumber() {
        return this.loanNumber || (this.isPendingStatus ? 'Pending webhook' : '—');
    }

    get displayUwmLoanNumber() {
        return this.uwmLoanNumber || '—';
    }

    get displayUwmStatus() {
        return this.uwmStatus || '—';
    }

    get displayUwmLastSync() {
        return this.formatDateTime(this.uwmLastSync) || '—';
    }

    get displaySubmissionStatus() {
        if (this.isSuccessStatus) return 'Success';
        if (this.isPendingStatus) return 'Pending webhook';
        return '—';
    }

    formatDateTime(value) {
        if (!value) return '';
        try {
            return new Intl.DateTimeFormat('en-US', {
                year: 'numeric', month: 'short', day: '2-digit',
                hour: 'numeric', minute: '2-digit', second: '2-digit'
            }).format(new Date(value));
        } catch {
            return value;
        }
    }

    showToast(title, message, variant) {
        this.dispatchEvent(new ShowToastEvent({title, message, variant}));
    }
}