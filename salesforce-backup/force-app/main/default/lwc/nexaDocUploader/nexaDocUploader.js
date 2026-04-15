import {LightningElement, api, track, wire} from 'lwc';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';
import {refreshApex} from '@salesforce/apex';
import uploadAndConvert from '@salesforce/apex/NexaDocUploaderController.uploadAndConvert';
import getLinkedFiles from '@salesforce/apex/NexaDocUploaderController.getLinkedFiles';
import updateFileDetails from '@salesforce/apex/NexaDocUploaderController.updateFileDetails';

const ICON_MAP = {
    pdf: 'doctype:pdf',
    doc: 'doctype:word',
    docx: 'doctype:word',
    xls: 'doctype:excel',
    xlsx: 'doctype:excel',
    png: 'doctype:image',
    jpg: 'doctype:image',
    jpeg: 'doctype:image',
    tiff: 'doctype:image',
};

const MAX_FILE_SIZE_MB = 25;
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;
const CHUNK_SIZE = 2500000;
const BASE64_CHUNK = Math.floor(CHUNK_SIZE / 3) * 4;

export default class NexaDocUploader extends LightningElement {
    @api recordId;
    @api recordType = 'auto';

    @track fileQueue = [];
    @track errorMessage = '';
    @track isUploading = false;
    @track isDragOver = false;
    @track uploadedFiles = [];

    _fileCounter = 0;
    _editingFileId = null;
    _wiredFilesResult;

    @wire(getLinkedFiles, {recordId: '$recordId'})
    wiredFiles(result) {
        this._wiredFilesResult = result;
        if (result.data) {
            this.uploadedFiles = result.data.map(cv => {
                const decision = cv.decision || null;
                let rowClass = 'uploaded-row';
                if (decision != null && decision === 'Approved') rowClass += ' row-approved';
                else if (decision != null && decision === 'Denied') rowClass += ' row-denied';
                return {
                    id: cv.Id,
                    contentDocId: cv.ContentDocumentId,
                    title: cv.Title || '',
                    url: `/lightning/r/ContentDocument/${cv.ContentDocumentId}/view`,
                    createdDate: new Date(cv.CreatedDate).toLocaleDateString('en-US', {
                        month: 'short', day: 'numeric', year: 'numeric'
                    }),
                    fileType: cv.FileType,
                    decision,
                    rowClass,
                };
            });
        }
    }

    handleEditKeyDown(event) {
        if (event.key === 'Enter') {
            event.preventDefault();
            // Walk up from the input to find the .uploaded-edit div with data-cvid
            let el = event.target;
            while (el && !el.dataset?.cvid) el = el.parentElement;
            if (el) {
                this._autoSaveUploaded(el);
            }
        }
    }

    handleOverlayClick() {
        const editDiv = this.template.querySelector('.uploaded-edit');
        if (editDiv) {
            this._autoSaveUploaded(editDiv);
        }
    }

    async _autoSaveUploaded(editDiv) {
        const cvId = editDiv.dataset.cvid;
        const titleInput = editDiv.querySelector('.edit-title');
        const noteInput = editDiv.querySelector('.edit-note');
        try {
            await updateFileDetails({
                contentVersionId: cvId,
                title: titleInput ? titleInput.value.trim() : null,
                description: noteInput ? noteInput.value.trim() : null,
            });
            this._editingFileId = null;
            await refreshApex(this._wiredFilesResult);
        } catch (e) {
            this.dispatchEvent(new ShowToastEvent({
                title: 'Error',
                message: e?.body?.message || 'Failed to update file.',
                variant: 'error',
            }));
        }
    }


    // ─── Computed ─────────────────────────────────────────────────────────────

    get dropZoneClass() {
        return `drop-zone${this.isDragOver ? ' drag-over' : ''}`;
    }

    get hasFiles() {
        return this.fileQueue.length > 0;
    }

    get hasUploadedFiles() {
        return this.uploadedFiles.length > 0;
    }

    get enrichedUploaded() {
        return this.uploadedFiles.map(f => ({
            ...f,
            isEditingThis: this._editingFileId === f.id,
        }));
    }

    // ─── Drag & Drop ──────────────────────────────────────────────────────────

    handleDragOver(event) {
        event.preventDefault();
        this.isDragOver = true;
    }

    handleDragLeave() {
        this.isDragOver = false;
    }

    handleDrop(event) {
        event.preventDefault();
        this.isDragOver = false;
        this._addFiles([...event.dataTransfer.files]);
    }

    handleZoneClick() {
        this.template.querySelector('[data-id="fileInput"]').click();
    }

    handleFileChange(event) {
        this._addFiles([...event.target.files]);
        event.target.value = '';
    }

    // ─── File Management ──────────────────────────────────────────────────────

    _addFiles(files) {
        this.errorMessage = '';
        files.forEach(file => {
            if (file.size > MAX_FILE_SIZE_BYTES) {
                this.errorMessage = `"${file.name}" exceeds the ${MAX_FILE_SIZE_MB}MB limit and was skipped.`;
                return;
            }
            const ext = file.name.split('.').pop().toLowerCase();
            this._fileCounter++;
            this.fileQueue = [...this.fileQueue, {
                id: `file_${this._fileCounter}`,
                name: file.name,
                note: '',
                ext,
                icon: ICON_MAP[ext] || 'doctype:unknown',
                sizeLabel: this._formatSize(file.size),
                rawFile: file,
                status: 'pending',
                isPending: true,
                isUploading: false,
                isSuccess: false,
                isError: false,
                errorMsg: '',
                isEditing: false,
                rowClass: 'file-row',
            }];
        });
    }

    handleStartRename(event) {
        const id = event.currentTarget.dataset.id;
        this.fileQueue = this.fileQueue.map(f =>
            f.id === id ? {...f, isEditing: true} : f
        );
        Promise.resolve().then(() => {
            const input = this.template.querySelector(`input.file-name-input[data-id="${id}"]`);
            if (input) {
                input.focus();
                const dotIdx = input.value.lastIndexOf('.');
                if (dotIdx > 0) input.setSelectionRange(0, dotIdx);
            }
        });
    }

    handleRenameFile(event) {
        const id = event.currentTarget.dataset.id;
        const newName = event.target.value.trim();
        if (!newName) return;
        this.fileQueue = this.fileQueue.map(f => {
            if (f.id !== id) return f;
            const ext = f.name.split('.').pop().toLowerCase();
            const finalName = newName.includes('.') ? newName : `${newName}.${ext}`;
            return {...f, name: finalName};
        });
    }

    handleRenameBlur(event) {
        const id = event.currentTarget.dataset.id;
        this.fileQueue = this.fileQueue.map(f =>
            f.id === id ? {...f, isEditing: false} : f
        );
    }

    handleRenameKey(event) {
        if (event.key === 'Enter' || event.key === 'Escape') {
            event.target.blur();
        }
    }

    handleNoteChange(event) {
        const id = event.currentTarget.dataset.id;
        const note = event.target.value;
        this.fileQueue = this.fileQueue.map(f =>
            f.id === id ? {...f, note} : f
        );
    }

    handleRemoveFile(event) {
        const id = event.currentTarget.dataset.id;
        this.fileQueue = this.fileQueue.filter(f => f.id !== id);
    }

    handleClearQueue() {
        this.fileQueue = this.fileQueue.filter(f => !f.isPending);
    }

    // ─── Upload ───────────────────────────────────────────────────────────────

    async handleUploadAll() {
        const pending = this.fileQueue.filter(f => f.isPending);
        if (!pending.length) return;

        this.isUploading = true;
        this.errorMessage = '';

        const CONCURRENCY = 3;
        for (let i = 0; i < pending.length; i += CONCURRENCY) {
            const batch = pending.slice(i, i + CONCURRENCY);
            await Promise.all(batch.map(f => this._uploadFile(f)));
        }

        this.isUploading = false;
        await refreshApex(this._wiredFilesResult);

        const successCount = this.fileQueue.filter(f => f.isSuccess).length;
        if (successCount > 0) {
            this.dispatchEvent(new ShowToastEvent({
                title: 'Upload Complete',
                message: `${successCount} file(s) converted to PDF and linked to this record.`,
                variant: 'success',
            }));
        }
    }

    async _uploadFile(fileEntry) {
        this._setStatus(fileEntry.id, 'uploading');

        try {
            const base64 = await this._readAsBase64(fileEntry.rawFile);
            const desc = fileEntry.note || null;

            if (base64.length > BASE64_CHUNK) {
                await this._chunkedUpload(fileEntry, base64, desc);
            } else {
                await uploadAndConvert({
                    recordId: this.recordId,
                    fileName: fileEntry.name,
                    base64Data: base64,
                    contentType: fileEntry.rawFile.type,
                    isLastChunk: true,
                    chunkNumber: 0,
                    attachId: null,
                    description: desc,
                });
            }

            this._setStatus(fileEntry.id, 'success');
        } catch (err) {
            const msg = err?.body?.message || err?.message || 'Upload failed';
            this._setStatus(fileEntry.id, 'error', msg);
        }
    }

    async _chunkedUpload(fileEntry, base64Full, desc) {
        const chunks = [];
        for (let i = 0; i < base64Full.length; i += BASE64_CHUNK) {
            chunks.push(base64Full.slice(i, i + BASE64_CHUNK));
        }

        let attachId = null;
        for (let i = 0; i < chunks.length; i++) {
            const result = await uploadAndConvert({
                recordId: this.recordId,
                fileName: fileEntry.name,
                base64Data: chunks[i],
                contentType: fileEntry.rawFile.type,
                isLastChunk: i === chunks.length - 1,
                chunkNumber: i,
                attachId,
                description: i === 0 ? desc : null,
            });
            if (result) attachId = result;
        }
    }

    // ─── Post-upload inline editing ───────────────────────────────────────────

    handleEditUploaded(event) {
        event.preventDefault();
        this._editingFileId = event.currentTarget.dataset.cvid;
    }


    // ─── Helpers ──────────────────────────────────────────────────────────────

    _readAsBase64(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result.split(',')[1]);
            reader.onerror = () => reject(new Error('File read failed'));
            reader.readAsDataURL(file);
        });
    }

    _setStatus(id, status, errorMsg = '') {
        this.fileQueue = this.fileQueue.map(f => {
            if (f.id !== id) return f;
            return {
                ...f,
                status,
                isPending: status === 'pending',
                isUploading: status === 'uploading',
                isSuccess: status === 'success',
                isError: status === 'error',
                errorMsg,
                rowClass: `file-row file-row--${status}`,
            };
        });
    }

    _formatSize(bytes) {
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }
}