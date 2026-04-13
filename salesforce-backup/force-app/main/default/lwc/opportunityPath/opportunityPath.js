import { LightningElement, api, wire } from 'lwc';
import { getRecord, getFieldValue } from 'lightning/uiRecordApi';
import { getPicklistValues, getObjectInfo } from 'lightning/uiObjectInfoApi';
import OPPORTUNITY_OBJECT from '@salesforce/schema/Opportunity';
import STAGE_NAME_FIELD  from '@salesforce/schema/Opportunity.StageName';

export default class OpportunityPath extends LightningElement {
    @api recordId;

    _stages    = [];
    _current   = null;
    _rtId      = null;

    @wire(getObjectInfo, { objectApiName: OPPORTUNITY_OBJECT })
    wiredObjInfo({ data }) {
        if (data) this._rtId = data.defaultRecordTypeId;
    }

    @wire(getPicklistValues, {
        recordTypeId: '$_rtId',
        fieldApiName: STAGE_NAME_FIELD
    })
    wiredPicklist({ data }) {
        if (data) {
            this._stages = data.values.map(v => ({ label: v.label, value: v.value }));
        }
    }

    @wire(getRecord, { recordId: '$recordId', fields: [STAGE_NAME_FIELD] })
    wiredRecord({ data }) {
        if (data) this._current = getFieldValue(data, STAGE_NAME_FIELD);
    }

    get stageItems() {
        if (!this._stages.length) return [];
        const idx = this._stages.findIndex(s => s.value === this._current);
        return this._stages.map((s, i) => ({
            key:       s.value,
            label:     s.label,
            cls:       i < idx  ? 'stage done'
                     : i === idx ? 'stage current'
                     :             'stage future',
            connCls:   i < idx  ? 'conn done'
                     : i === idx ? 'conn current'
                     :             'conn future',
            isLast:    i === this._stages.length - 1
        }));
    }
}
