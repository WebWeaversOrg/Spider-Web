/**
 * Salesforce Lightning Web Component: nexaSendPortalButton
 *
 * Placement: Lead and Opportunity Lightning record pages
 *
 * Behavior:
 *   1. Reads the record's Email field
 *   2. Validates email is present (blocks send if not)
 *   3. Calls Apex → makes callout to Nexa Hub API via Named Credential
 *   4. Shows success toast + updates Stage/Status field to "Docs Requested"
 *
 * Files in this component:
 *   nexaSendPortalButton.js
 *   nexaSendPortalButton.html
 *   nexaSendPortalButton.js-meta.xml
 */

// ─────────────────────────────────────────────────────────────────────────────
// nexaSendPortalButton.js
// ─────────────────────────────────────────────────────────────────────────────

import {LightningElement, api, wire, track} from 'lwc';
import {getRecord, getFieldValue} from 'lightning/uiRecordApi';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';
import {refreshApex} from '@salesforce/apex';
import sendPortalInvite from '@salesforce/apex/NexaDocHubController.sendPortalInvite';

// Fields to pull from the record — adjust API names to match your org
import LEAD_EMAIL_FIELD from '@salesforce/schema/Lead.Email';
import LEAD_FIRSTNAME_FIELD from '@salesforce/schema/Lead.FirstName';
import LEAD_LASTNAME_FIELD from '@salesforce/schema/Lead.LastName';
import OPP_EMAIL_FIELD from '@salesforce/schema/Opportunity.Primary_Email__c';  // custom field
import OPP_FIRSTNAME_FIELD from '@salesforce/schema/Opportunity.Primary_First_Name__c'; // custom field
import OPP_LASTNAME_FIELD from '@salesforce/schema/Opportunity.Primary_Last_Name__c';   // custom field

export default class NexaSendPortalButton extends LightningElement {
    @api recordId;
    @api objectApiName; // 'Lead' or 'Opportunity' — injected by platform

    @track isLoading = false;
    @track portalSent = false;
    @track sentAt = null;
    @track errorMessage = null;

    // Wire to get record fields
    _wiredRecord;

    get fields() {
        return this.objectApiName === 'Lead'
            ? [LEAD_EMAIL_FIELD, LEAD_FIRSTNAME_FIELD, LEAD_LASTNAME_FIELD]
            : [OPP_EMAIL_FIELD, OPP_FIRSTNAME_FIELD, OPP_LASTNAME_FIELD];
    }

    @wire(getRecord, {recordId: '$recordId', fields: '$fields'})
    wiredRecord(result) {
        this._wiredRecord = result;
        this.processRecord(result);
    }

    processRecord({data, error}) {
        if (data) {
            if (this.objectApiName === 'Lead') {
                this.email = getFieldValue(data, LEAD_EMAIL_FIELD);
                this.firstName = getFieldValue(data, LEAD_FIRSTNAME_FIELD);
                this.lastName = getFieldValue(data, LEAD_LASTNAME_FIELD);
            } else {
                this.email = getFieldValue(data, OPP_EMAIL_FIELD);
                this.firstName = getFieldValue(data, OPP_FIRSTNAME_FIELD);
                this.lastName = getFieldValue(data, OPP_LASTNAME_FIELD);
            }
        }
        if (error) {
            console.error('[NexaSendPortal] wire error', error);
        }
    }

    get hasEmail() {
        return !!(this.email && this.email.trim().length > 0);
    }

    get buttonLabel() {
        if (this.isLoading) return 'Sending...';
        if (this.portalSent) return 'Resend portal link';
        return 'Send document portal';
    }

    get buttonVariant() {
        return this.portalSent ? 'neutral' : 'brand';
    }

    async handleSendPortal() {
        if (this.isLoading) return;

        // Guard: email must be present
        if (!this.hasEmail) {
            this.dispatchEvent(new ShowToastEvent({
                title: 'Email required',
                message: 'Please add an email address to this record before sending the portal link.',
                variant: 'error',
            }));
            return;
        }

        this.isLoading = true;
        this.errorMessage = null;

        try {
            const result = await sendPortalInvite({
                recordId: this.recordId,
                recordType: this.objectApiName,
                email: this.email,
                firstName: this.firstName || '',
                lastName: this.lastName || '',
            });

            this.portalSent = true;
            this.sentAt = new Date().toLocaleString();

            this.dispatchEvent(new ShowToastEvent({
                title: 'Portal link sent!',
                message: `Document portal invitation sent to ${this.email}`,
                variant: 'success',
            }));

            // Refresh the record so Stage/Status field update is reflected
            await refreshApex(this._wiredRecord);

        } catch (err) {
            const msg = err?.body?.message || err?.message || 'An unexpected error occurred.';
            this.errorMessage = msg;
            this.dispatchEvent(new ShowToastEvent({
                title: 'Failed to send portal link',
                message: msg,
                variant: 'error',
                mode: 'sticky',
            }));
        } finally {
            this.isLoading = false;
        }
    }
}