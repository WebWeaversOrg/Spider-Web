import {LightningElement, api, wire, track} from 'lwc';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';
import hasOpsPermission from '@salesforce/customPermission/Document_Review_Ops';
import getDecision from '@salesforce/apex/DocumentReviewController.getDecision';
import setDecision from '@salesforce/apex/DocumentReviewController.setDecision';
import getNotes from '@salesforce/apex/DocumentReviewController.getNotes';
import addNote from '@salesforce/apex/DocumentReviewController.addNote';
import {refreshApex} from '@salesforce/apex';

export default class DocumentReview extends LightningElement {
    @api recordId;

    @track decision = 'Pending';
    @track notes = [];
    @track noteText = '';
    submitting = false;

    _wiredNotes;

    get isOps() {
        return hasOpsPermission;
    }

    // ─── Decision toggle ────────────────────────────────────────────────

    get sliderClass() {
        const base = 'tri-slider';
        if (this.decision === 'Denied') return base + ' slider-pos-0 slider-denied';
        if (this.decision === 'Pending') return base + ' slider-pos-1 slider-pending';
        return base + ' slider-pos-2 slider-approved';
    }

    get deniedLabelClass() {
        return 'tri-label' + (this.decision === 'Denied' ? ' tri-label-active' : '');
    }

    get pendingLabelClass() {
        return 'tri-label' + (this.decision === 'Pending' ? ' tri-label-active' : '');
    }

    get approvedLabelClass() {
        return 'tri-label' + (this.decision === 'Approved' ? ' tri-label-active' : '');
    }

    connectedCallback() {
        this._loadDecision();
    }

    async _loadDecision() {
        try {
            const d = await getDecision({contentDocumentId: this.recordId});
            this.decision = d || 'Pending';
        } catch (e) {
            this.decision = 'Pending';
        }
    }

    async handleTriToggle(event) {
        const val = event.currentTarget.dataset.val;
        this.decision = val;
        try {
            await setDecision({contentDocumentId: this.recordId, decision: val});
        } catch (e) {
            this.dispatchEvent(new ShowToastEvent({
                title: 'Error', message: e?.body?.message || 'Failed to save decision.', variant: 'error'
            }));
        }
    }

    // ─── Notes feed ─────────────────────────────────────────────────────

    @wire(getNotes, {contentDocumentId: '$recordId'})
    wiredNotes(result) {
        this._wiredNotes = result;
        if (result.data) {
            this.notes = result.data.map(n => ({
                id: n.Id,
                note: n.Note__c,
                reviewer: n.Reviewer__r?.Name || 'Unknown',
                date: new Date(n.CreatedDate).toLocaleDateString('en-US', {
                    month: 'short', day: 'numeric', year: 'numeric',
                    hour: '2-digit', minute: '2-digit'
                })
            }));
        }
    }

    get hasNotes() {
        return this.notes.length > 0;
    }

    get submitDisabled() {
        return this.submitting || !this.noteText.trim();
    }

    handleNoteChange(event) {
        this.noteText = event.target.value;
    }

    handleKeyDown(event) {
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            this.handleSubmitNote();
        }
    }

    async handleSubmitNote() {
        if (this.submitting || !this.noteText.trim()) return;
        this.submitting = true;
        try {
            await addNote({contentDocumentId: this.recordId, note: this.noteText.trim()});
            this.noteText = '';
            await refreshApex(this._wiredNotes);
        } catch (e) {
            this.dispatchEvent(new ShowToastEvent({
                title: 'Error', message: e?.body?.message || 'Failed to add note.', variant: 'error'
            }));
        } finally {
            this.submitting = false;
        }
    }
}