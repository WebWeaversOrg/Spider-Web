import { LightningElement, api, wire } from 'lwc';
import { getRecord, getFieldValue } from 'lightning/uiRecordApi';

import UWM_LOAN_NUMBER from '@salesforce/schema/Opportunity.UWM_Loan_Number__c';
import UWM_LOAN_ID from '@salesforce/schema/Opportunity.UWM_Loan_ID__c';
import LATEST_LENDER_DB from '@salesforce/schema/Opportunity.Latest_UWM_Lender_Database_Id__c';
import LATEST_LOAN_REC from '@salesforce/schema/Opportunity.Latest_UWM_Loan_Id__c';

const FIELDS = [UWM_LOAN_NUMBER, UWM_LOAN_ID, LATEST_LENDER_DB, LATEST_LOAN_REC];

// UWM EASE Hub deep-link base. Matches the format used by UwmEaseHubController
// server-side for consistency — if that controller's EASE_BASE_URL ever
// changes, update here too.
const EASE_BASE_URL = 'https://ease.uwm.com';

/**
 * Loan Info
 *
 * Compact Loan Info panel for the Opportunity record page. Uses
 * lightning-record-view-form for most fields (free FLS enforcement,
 * locale-aware formatting, auto re-render on record updates), with a
 * custom section on top that displays the UWM loan number as a clickable
 * hyperlink deep-linking to the loan in UWM's EASE Hub.
 *
 * The hyperlink replaces the previously-present uwmOpportunityStatus LWC
 * on the Opportunity page — the walkthrough on 2026-04-08 deprecated that
 * component in favor of this simpler in-context link.
 */
export default class LoanInfo extends LightningElement {
    @api recordId;

    objectApiName = 'Opportunity';

    _loanNumber = '';
    _lenderDbId = '';
    _loanRecordId = '';

    @wire(getRecord, { recordId: '$recordId', fields: FIELDS })
    wiredOpp({ data }) {
        if (!data) return;
        // Prefer UWM_Loan_Number__c (the legacy display field), fall back
        // to UWM_Loan_ID__c (the newer field populated by the createInUwm
        // import webhook). Mirrors the fallback chain in uwmOpportunityStatus
        // so the same display value flows through.
        this._loanNumber =
            getFieldValue(data, UWM_LOAN_NUMBER) ||
            getFieldValue(data, UWM_LOAN_ID) ||
            '';
        this._lenderDbId = getFieldValue(data, LATEST_LENDER_DB) || '';
        this._loanRecordId = getFieldValue(data, LATEST_LOAN_REC) || '';
    }

    get hasLoanNumber() {
        return !!this._loanNumber;
    }

    get loanNumberDisplay() {
        return this._loanNumber || '—';
    }

    // Build the EASE Hub deep-link URL. If both obfuscated IDs are present,
    // link directly to the loan application page. Otherwise fall back to
    // the EASE landing page (LO can search manually).
    get easeUrl() {
        if (this._lenderDbId && this._loanRecordId) {
            return (
                EASE_BASE_URL +
                '/Lending/Origination/Loan/' +
                encodeURIComponent(this._lenderDbId) +
                '/' +
                encodeURIComponent(this._loanRecordId) +
                '/LoanApplication'
            );
        }
        return EASE_BASE_URL + '/';
    }

    get hasDeepLink() {
        return !!(this._lenderDbId && this._loanRecordId);
    }
}
