// nexaDocumentViewer.js
import {LightningElement, api, wire, track} from 'lwc';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';
import getDocumentsForRecord from '@salesforce/apex/NexaDocHubController.getDocumentsForRecord';
import getDownloadUrl from '@salesforce/apex/NexaDocHubController.getDownloadUrl';

const COLUMNS = [
    {
        label: 'Document',
        fieldName: 'Name',
        type: 'text',
        sortable: true,
    },
    {
        label: 'Type',
        fieldName: 'Nexa_Document_Type__c',
        type: 'text',
        sortable: true,
        initialWidth: 160,
    },
    {
        label: 'Uploaded by',
        fieldName: 'Nexa_Uploader_Name__c',
        type: 'text',
        initialWidth: 160,
    },
    {
        label: 'Note',
        fieldName: 'Nexa_Document_Note__c',
        type: 'text',
        wrapText: true,
    },
    {
        label: 'Date',
        fieldName: 'Nexa_Uploaded_At__c',
        type: 'date',
        sortable: true,
        initialWidth: 140,
        typeAttributes: {
            year: 'numeric',
            month: 'short',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
        },
    },
    {
        type: 'action',
        typeAttributes: {
            rowActions: [
                {label: 'View / Download', name: 'download'},
            ],
        },
    },
];

export default class NexaDocumentViewer extends LightningElement {
    @api recordId;
    @track documents = [];
    @track isLoading = false;
    @track errorMessage = null;

    columns = COLUMNS;

    connectedCallback() {
        this.loadDocuments();
    }

    async loadDocuments() {
        this.isLoading = true;
        this.errorMessage = null;
        try {
            const result = await getDocumentsForRecord({recordId: this.recordId});
            this.documents = result;
        } catch (err) {
            this.errorMessage = err?.body?.message || 'Failed to load documents.';
        } finally {
            this.isLoading = false;
        }
    }

    handleRefresh() {
        this.loadDocuments();
    }

    async handleRowAction(event) {
        const action = event.detail.action;
        const row = event.detail.row;

        if (action.name === 'download') {
            this.isLoading = true;
            try {
                const url = await getDownloadUrl({
                    documentId: row.Nexa_Portal_Document_Id__c,
                    sfRecordId: this.recordId,
                });
                // Open the presigned S3 URL in a new tab
                window.open(url, '_blank');
            } catch (err) {
                this.dispatchEvent(new ShowToastEvent({
                    title: 'Download error',
                    message: err?.body?.message || 'Could not retrieve download link.',
                    variant: 'error',
                }));
            } finally {
                this.isLoading = false;
            }
        }
    }

    get hasDocuments() {
        return this.documents && this.documents.length > 0;
    }

    get hasNoDocuments() {
        return !this.isLoading && (!this.documents || this.documents.length === 0);
    }

    get borrowerName() {
        if (this.documents?.length > 0) {
            return this.documents[0].Nexa_Uploader_Name__c || 'borrower';
        }
        return 'borrower';
    }
}