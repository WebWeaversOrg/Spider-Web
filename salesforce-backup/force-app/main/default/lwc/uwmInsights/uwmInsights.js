import { LightningElement, api, wire } from 'lwc';
import { ShowToastEvent } from 'lightning/platformShowToastEvent';
import getQueryOptions from '@salesforce/apex/InsightsController.getQueryOptions';
import runQuery from '@salesforce/apex/InsightsController.runQuery';

export default class UwmInsights extends LightningElement {
    @api recordId;

    queryOptions = [];
    selectedQuery = 'loan_officers';
    customQuery = '';
    loading = false;
    result = null;
    errorMessage = null;

    @wire(getQueryOptions)
    wiredOptions({ data, error }) {
        if (data) {
            this.queryOptions = data.map(opt => ({
                label: opt.label,
                value: opt.value
            }));
        }
        if (error) {
            this.errorMessage = error?.body?.message || 'Failed to load query options';
        }
    }

    handleQueryChange(event) {
        this.selectedQuery = event.detail.value;
    }

    handleCustomQueryChange(event) {
        this.customQuery = event.detail.value;
    }

    async handleRunQuery() {
        this.loading = true;
        this.errorMessage = null;
        this.result = null;

        try {
            const r = await runQuery({
                opportunityId: this.recordId,
                queryType: this.selectedQuery,
                customQuery: this.customQuery
            });

            if (r.success) {
                this.result = r;
                if (r.hasGraphQLErrors) {
                    this.dispatchEvent(new ShowToastEvent({
                        title: 'Query returned with errors',
                        message: `${r.errorCount} GraphQL error(s) in response`,
                        variant: 'warning'
                    }));
                }
            } else {
                this.errorMessage = r.errorMessage;
            }
        } catch (error) {
            this.errorMessage = error?.body?.message || error?.message || 'Query failed';
        } finally {
            this.loading = false;
        }
    }

    get isCustom() {
        return this.selectedQuery === 'custom';
    }

    get runDisabled() {
        return this.loading || (this.isCustom && !this.customQuery.trim());
    }

    get buttonLabel() {
        return this.loading ? 'Running...' : 'Run Query';
    }

    get hasResult() {
        return this.result && this.result.success && this.result.rawData;
    }
}