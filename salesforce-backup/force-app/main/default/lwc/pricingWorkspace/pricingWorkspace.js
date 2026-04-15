import {LightningElement, api, wire} from 'lwc';
import hasPricingAdmin from '@salesforce/customPermission/Pricing_Admin';
import {getRecord, updateRecord} from 'lightning/uiRecordApi';
import {refreshApex} from '@salesforce/apex';
import {ShowToastEvent} from 'lightning/platformShowToastEvent';

import getWorkspace from '@salesforce/apex/PricingWorkspaceController.getWorkspace';
import requestQuote from '@salesforce/apex/PricingWorkspaceController.requestQuote';
import selectBestOption from '@salesforce/apex/PricingWorkspaceController.selectBestOption';
import floatQuote from '@salesforce/apex/PricingWorkspaceController.floatQuote';
import lockQuote from '@salesforce/apex/PricingWorkspaceController.lockQuote';

// Phase 1b: field engine drives the scenario form layout + visibility/
// requiredness rules. The hardcoded form fields below have been replaced
// with a dynamic render loop over engine-returned sections. See
// project_pricing_engine_replica.md memory for architecture details.
import getFieldCatalog from '@salesforce/apex/PricingFieldEngine.getFieldCatalog';
import evaluateFields from '@salesforce/apex/PricingFieldEngine.evaluateFields';

// Opportunity field schema imports — still needed for wiredOpp (to pull
// initial values off the record) and handleSaveScenario (to write back
// via updateRecord). These remain the source of truth for record state;
// the engine only governs layout + requiredness.
import LOAN_PROGRAM from '@salesforce/schema/Opportunity.Loan_Program__c';
import LOAN_TERM from '@salesforce/schema/Opportunity.Loan_Term__c';
import LOAN_AMOUNT from '@salesforce/schema/Opportunity.Loan_Amount__c';
import FICO from '@salesforce/schema/Opportunity.FICO_Score__c';
import LTV from '@salesforce/schema/Opportunity.LTV__c';
import OCCUPANCY from '@salesforce/schema/Opportunity.Occupancy__c';
import PROPERTY_TYPE from '@salesforce/schema/Opportunity.Property_Type__c';

const OPP_FIELDS = [LOAN_PROGRAM, LOAN_TERM, LOAN_AMOUNT, FICO, LTV, OCCUPANCY, PROPERTY_TYPE];

// Fallback picklist options for fields where CMDT seed data doesn't yet
// include picklist values. Phase 1 seeded only loanProgram (5 options)
// into `Pricing_Picklist_Value__mdt`; the rest are here. When Phase 1c
// migrates these to CMDT, the fallback can be removed field-by-field as
// the engine's picklistValues array becomes populated.
const FALLBACK_OPTIONS = {
    loanTerm: [
        {label: '30', value: '30'},
        {label: '25', value: '25'},
        {label: '20', value: '20'},
        {label: '15', value: '15'},
        {label: '10', value: '10'}
    ],
    occupancy: [
        {label: 'Primary', value: 'Primary'},
        {label: 'Second Home', value: 'Second Home'},
        {label: 'Investment', value: 'Investment'}
    ],
    propertyType: [
        {label: 'Single Family', value: 'Single Family'},
        {label: '2-4 Unit', value: '2-4 Unit'},
        {label: 'Condo', value: 'Condo'},
        {label: 'PUD', value: 'PUD'},
        {label: 'Manufactured', value: 'Manufactured'}
    ],
    mortgageInsuranceType: [
        {label: '— Not Required —', value: ''},
        {label: 'BPMI (Borrower Paid Monthly)', value: '1'},
        {label: 'LPMI (Lender Paid)', value: '2'},
        {label: 'Split 50', value: '3'},
        {label: 'Split 100', value: '4'},
        {label: 'Single Premium', value: '5'}
    ],
    // NOTE: VALUE strings must match UWM's V6 API verbatim (spec page 35).
    // Only the display LABEL is shortened per the LO walkthrough request
    // to drop the word "Reduction" from the dropdown.
    refinancePurposeId: [
        {label: '— N/A (Purchase) —', value: ''},
        {label: 'Cash Out / Other', value: 'Cash Out / Other'},
        {label: 'Rate And Term-CONV', value: 'Rate And Term Reduction \u2013 CONV'},
        {label: 'Rate And Term-FHA', value: 'Rate And Term Reduction \u2013 FHA'},
        {label: 'Streamline Refinance', value: 'Streamline Refinance'},
        {label: 'VA Interest Rate', value: 'VA Interest Rate Reduction'},
        {label: 'VA Cash Out - Type I', value: 'VA Cash Out \u2013 Type I'},
        {label: 'VA Cash Out - Type II', value: 'VA Cash Out \u2013 Type II'}
    ]
};

// Section labels for the form headers. Keys match the Section__c values
// in Pricing_Field_Definition__mdt records. Any section not in this map
// renders with its raw key as the label (ugly but non-blocking).
const SECTION_LABELS = {
    scenario_identity: 'Scenario',
    collateral: 'Property & LTV',
    borrower: 'Borrower',
    program_specific: 'Program Overlays',
    output_control: 'Pricing Adjustments'
};

export default class PricingWorkspace extends LightningElement {
    @api recordId;

    wiredWorkspaceResult;
    run = null;
    bestOption = null;
    options = [];
    invalidOptions = [];

    // Individual field state — the Opportunity-aligned source of truth used
    // by handleSaveScenario, handleGetQuote, and the Opp field wire. The
    // engine-driven form reads/writes these via the generic handleFieldChange
    // below. The `scenarioStateForEngine` getter composes them into a map
    // shaped for PricingFieldEngine.evaluateFields.
    // transactionType is now a real form field (was a Phase 1b stub that
    // derived it from refinancePurposeId — which created a chicken-and-egg
    // loop where refinancePurposeId could never become visible because its
    // visibility rule depended on transactionType being 'refinance' but the
    // derivation only set it to 'refinance' when refinancePurposeId was
    // already populated). Default is 'purchase' so the form starts in a
    // valid state on mount.
    transactionType = 'purchase';

    // Phase 4B: multi-select. loanPrograms is the UI array state.
    // loanProgram (singular) is kept as the first selection for backwards
    // compat (Apex + handleSaveScenario + wiredOpp still read it as string).
    loanPrograms = [];     // multi-select UI state: ['Conventional','FHA',...]
    loanProgram = null;    // first selected program, mirrors loanPrograms[0]

    // loanTerms is the UI multi-select; multiple terms are display-only
    // filters (V6 API returns all eligible terms per product automatically).
    // loanTerm (singular) stays as the primary/first term sent to Apex.
    loanTerms = ['30'];    // multi-select UI state: ['30','15',...]
    loanTerm = '30';       // first selected term for Apex override

    loanAmount = null;
    fico = null;
    ltv = null;
    occupancy = null;
    propertyType = null;

    // Phase 2: value-basis inputs for LTV auto-derivation.
    // purchasePrice: contract price (purchase only). Hidden on refi.
    // appraisedValue: appraisal (required on refi, optional on purchase).
    // LTV is computed as baseLoanAmount / valueBasis where valueBasis is
    // lesser-of(PP, AV) on purchase and AV on refi. See recalculateLTV().
    purchasePrice = null;
    appraisedValue = null;

    controlYourPrice = null;
    mortgageInsuranceType = null;
    refinancePurposeId = null;

    // V8: payoffAmount — required when refinancePurposeId is
    // 'VA Cash Out – Type I' or 'VA Cash Out – Type II'. Minimum ≥ 0.
    payoffAmount = null;

    // HELOC-specific fields — visible only when loanProgram == 'HELOC'.
    // Uses UWM's dedicated /v1/heloc-price-quotes endpoint with a
    // different request schema (no loanTypeIds or purposeTypeId).
    firstLienAmount = null;
    totalLineAmount = null;
    initialDrawAmount = null;

    // Phase 4: First Time Home Buyer — affects product eligibility for
    // affordable programs (HomeReady, Home Possible, etc.). Visible on
    // purchase only (CMDT rule). Hardcoded to false in Apex before;
    // now a real form field that flows through the override path.
    firstTimeHomeBuyer = false;

    // Broker margin in points. Added to UWM's Final Price (finalPrice.percent)
    // to produce "Points Charged to Customer" — the total points the LO is
    // actually charging the borrower. Default 3.500 but editable per-scenario
    // via the margin field in the Pricing Adjustments section. Changing this
    // re-enriches the options list so the table updates immediately.
    margin = 3.5;

    isWorking = false;
    staleAfterProgramChange = false;

    // Phase 5: reprice-on-change. Auto-reprice only activates after the LO
    // has manually clicked Get Price Quote at least once — so the first quote
    // is always intentional. After that, field changes auto-trigger a reprice.
    repricePending = false;
    _repriceTimer = null;
    hasQuotedOnce = false;

    // Phase 8: tracks which rate rows have their adjustments sub-table open.
    // Key = Pricing_Option__c.Id, value = true. Plain object so LWC reactive
    // system picks up changes when we replace the whole reference.
    expandedRows = {};

    // Phase 6: audit trace — snapshots captured at quote-fire time.
    // lastQuoteScenario = the overrides map that was sent to Apex.
    // lastQuoteRules    = frozen copy of fieldDefs (with rule.fired populated)
    //                     at the moment Get Quote was pressed/triggered.
    lastQuoteScenario = null;
    lastQuoteRules = [];

    // First-load guard for wiredOpp. Without this, every time the Opportunity
    // record changes (e.g. the 60s auto-refresh in uwmOpportunityStatus fires
    // a syncStatus that updates Opp fields), wiredOpp re-populates this LWC's
    // form state from the record — blowing away any in-progress edits the LO
    // has made. The guard populates once on initial mount and then leaves the
    // form alone. Mirrors the same pattern in uwmOpportunityStatus.
    hasLoadedOppOnce = false;

    loanStatus = 'Processing';
    uwmStatus = 'Active';
    lastSync = '15 mins ago';

    // Phase 1b: field engine state.
    // `fieldDefs` is the enriched list (with render flags + fallback picklists)
    // returned by PricingFieldEngine.evaluateFields. The template renders by
    // grouping these into sections via the `sections` getter.
    fieldDefs = [];
    wiredFieldCatalogResult;

    // Debug / error surfacing — if the wire fails (permission issue, cached
    // bundle, etc.), we want the LO to SEE it, not silently fall back to a
    // blank form. Any catch block that would otherwise just log to console
    // now sets this and the template renders a red banner above the form.
    fieldEngineError = '';

    // Last quote error detail — populated when handleGetQuote fails so the
    // template can render a dismissible panel showing the full raw UWM
    // response. Toasts cap at ~255 chars and silently truncate, which was
    // hiding the real error body during Cash Out debugging. Panels have no
    // such limit.
    lastQuoteErrorDetail = null;

    // ─── Wires ──────────────────────────────────────────────────────────

    @wire(getFieldCatalog)
    wiredFieldCatalog(result) {
        this.wiredFieldCatalogResult = result;
        if (result && result.data) {
            this.fieldEngineError = '';
            this.fieldDefs = this.enrichFields(result.data.fields);
        } else if (result && result.error) {
            // Surface to the LO via the template banner instead of silently
            // swallowing. Previous versions only logged to console.error which
            // Milad wouldn't see.
            this.fieldEngineError = 'Field engine failed to load: ' + this.reduceError(result.error);
            // eslint-disable-next-line no-console
            console.error('PricingFieldEngine.getFieldCatalog failed', result.error);
        }
    }

    @wire(getRecord, {recordId: '$recordId', fields: OPP_FIELDS})
    wiredOpp(result) {
        const data = result && result.data;
        const error = result && result.error;

        if (data && data.fields) {
            // FIRST-LOAD GUARD: wiredOpp re-fires whenever ANY wired Opp field
            // changes, including when the 60-second uwmOpportunityStatus sync
            // updates the record. Without this guard, the LO's in-progress form
            // edits get silently overwritten by the saved record values every
            // minute. Only populate the form state on the very first wire fire;
            // subsequent fires are ignored (the LO's local state is authoritative
            // until they click Save Scenario).
            if (!this.hasLoadedOppOnce) {
                const prog = (data.fields.Loan_Program__c && data.fields.Loan_Program__c.value) || null;
                this.loanProgram = prog;
                this.loanPrograms = prog ? [prog] : [];  // seed multi-select with single Opp value

                const t = (data.fields.Loan_Term__c && data.fields.Loan_Term__c.value);
                const termStr = t ? String(t) : '30';
                this.loanTerm = termStr;
                this.loanTerms = [termStr];  // seed multi-select with single Opp value

                this.loanAmount = (data.fields.Loan_Amount__c && data.fields.Loan_Amount__c.value) || null;
                this.fico = (data.fields[FICO.fieldApiName] && data.fields[FICO.fieldApiName].value) || null;
                this.ltv = (data.fields.LTV__c && data.fields.LTV__c.value) || null;
                this.occupancy = (data.fields.Occupancy__c && data.fields.Occupancy__c.value) || null;

                const pt = (data.fields.Property_Type__c && data.fields.Property_Type__c.value);
                this.propertyType = pt ? String(pt) : null;

                this.hasLoadedOppOnce = true;

                // Kick off a rule evaluation so the engine sees the initial state
                // from the Opp wire and can hide/show conditional fields.
                this.reevaluateRules();
            }
        } else if (error) {
            this.toast('Error', this.reduceError(error), 'error');
        }
    }

    @wire(getWorkspace, {opportunityId: '$recordId'})
    wiredWorkspace(result) {
        this.wiredWorkspaceResult = result;

        const data = result && result.data;
        const error = result && result.error;

        if (data) {
            this.run = data.run;
            this.bestOption = data.bestOption || null;

            var bestId = this.bestOption ? this.bestOption.Id : null;
            // Base enrichment — just the Select button label/variant. Final
            // Price / Points Charged are computed fresh in the groupedOptions
            // getter on every render (and the bestOptionDisplay getter for the
            // Best Quote card).
            this.options = (data.options || []).map(function (o) {
                return Object.assign({}, o, {
                    selectLabel: o.Id === bestId ? 'Selected' : 'Select',
                    selectVariant: o.Id === bestId ? 'brand' : 'neutral'
                });
            });

            this.invalidOptions = (data.invalidOptions || []).map(function (o) {
                var lines = (o.Invalid_Reasons__c || '')
                    .split('\n')
                    .map(function (s) {
                        return s.trim();
                    })
                    .filter(function (s) {
                        return s.length > 0;
                    });
                return Object.assign({}, o, {reasonsLines: lines});
            });

            // Phase 3 effective-* fallbacks from converted Lead. Only populate
            // if the current field is still empty so we don't clobber values
            // the LO has already typed. Each fallback that actually applies
            // triggers a single rule re-evaluation at the end.
            let shouldReevaluate = false;
            if (!this.loanProgram && data.effectiveLoanProgram) {
                this.loanProgram = data.effectiveLoanProgram;
                shouldReevaluate = true;
            }
            if (!this.occupancy && data.effectiveOccupancy) {
                this.occupancy = data.effectiveOccupancy;
                shouldReevaluate = true;
            }
            if (!this.propertyType && data.effectivePropertyType) {
                this.propertyType = data.effectivePropertyType;
                shouldReevaluate = true;
            }
            if (this.appraisedValue == null && data.effectiveAppraisedValue != null) {
                this.appraisedValue = data.effectiveAppraisedValue;
                // Trigger LTV recompute since the value basis just changed.
                this.recalculateLTV();
                shouldReevaluate = true;
            }
            if (shouldReevaluate) {
                this.reevaluateRules();
            }
        } else if (error) {
            this.toast('Error', this.reduceError(error), 'error');
        }
    }

    // ─── Phase 1b: field engine integration ─────────────────────────────

    // Build the scenario state map passed to PricingFieldEngine.evaluateFields.
    // Keys must match the Field_Key__c values in Pricing_Field_Definition__mdt
    // and the field names referenced in rule expressions.
    get scenarioStateForEngine() {
        return {
            transactionType: this.transactionType,
            loanProgram: this.loanProgram,    // single string, rules reference loanProgram
            loanPrograms: this.loanPrograms,  // array, used by dual_listbox widget
            loanTerm: this.loanTerm,          // single string for Apex
            loanTerms: this.loanTerms,        // array for dual_listbox widget
            loanAmount: this.loanAmount,
            creditScore: this.fico,
            ltv: this.ltv,
            occupancy: this.occupancy,
            propertyType: this.propertyType,
            purchasePrice: this.purchasePrice,
            appraisedValue: this.appraisedValue,
            controlYourPrice: this.controlYourPrice,
            mortgageInsuranceType: this.mortgageInsuranceType,
            refinancePurposeId: this.refinancePurposeId,
            payoffAmount: this.payoffAmount,
            firstTimeHomeBuyer: this.firstTimeHomeBuyer,
            margin: this.margin,
            // HELOC-specific
            firstLienAmount: this.firstLienAmount,
            totalLineAmount: this.totalLineAmount,
            initialDrawAmount: this.initialDrawAmount
        };
    }

    // Phase 2: local derived ratios.
    //
    // Computes LTV from the current loanAmount + value basis. Value basis
    // rules (per UWM's pricing logic):
    //   - Purchase: lesser of purchasePrice and appraisedValue. If AV is
    //     blank, use PP. This handles the common case where the LO has a
    //     contract price but no appraisal yet.
    //   - Refinance: appraisedValue only. PP is irrelevant for a refi.
    //
    // Updates this.ltv in place. Does NOT override a value the LO just
    // typed manually — if both the derivation inputs AND a user-entered
    // LTV are present, the derived value wins (LO override support is
    // deferred to Phase 2b).
    recalculateLTV() {
        const la = Number(this.loanAmount);
        if (!la || la <= 0) return; // no loan amount → can't compute

        const valueBasis = this.computeValueBasis();
        if (!valueBasis || valueBasis <= 0) return;

        // Round to 3 decimals for display — matches UWM's LTV bucket precision.
        // (80.00% vs 80.01% is a real pricing-bucket difference.)
        const computedLtv = Math.round((la / valueBasis) * 100 * 1000) / 1000;
        this.ltv = computedLtv;
    }

    // Reverse direction: given the LO typed an LTV, compute the loan amount
    // that would produce it. Formula: loanAmount = (ltv / 100) * valueBasis.
    // Used by the bidirectional LTV ↔ Loan Amount wiring in handleFieldChange.
    // Does NOT call recalculateLTV afterwards (would immediately overwrite
    // the LO's input) — the two methods are deliberately one-way each.
    recalculateLoanAmountFromLTV() {
        const ltvPct = Number(this.ltv);
        if (!ltvPct || ltvPct <= 0) return;

        const valueBasis = this.computeValueBasis();
        if (!valueBasis || valueBasis <= 0) return;

        // Round to whole dollars — loan amounts with cents don't make sense.
        this.loanAmount = Math.round((ltvPct / 100) * valueBasis);
    }

    // Shared value-basis derivation for both LTV → LA and LA → LTV directions.
    // Purchase: lesser of purchasePrice and appraisedValue, with PP fallback
    // if AV blank and vice versa. Refinance: appraisedValue only.
    computeValueBasis() {
        if (this.transactionType === 'refinance') {
            const av = Number(this.appraisedValue);
            return av > 0 ? av : null;
        }
        const pp = Number(this.purchasePrice);
        const av = Number(this.appraisedValue);
        if (pp > 0 && av > 0) return Math.min(pp, av);
        if (pp > 0) return pp;
        if (av > 0) return av;
        return null;
    }

    // Enrich the options list with a per-row "Points Charged to Customer"
    // value = Points (UWM's finalPrice.percent) + margin. Called from
    // wiredWorkspace when options first arrive and again whenever margin
    // changes so the table updates without a Get Quote round-trip.
    enrichOptionsWithPointsCharged(optionsList) {
        const m = Number(this.margin) || 0;
        return (optionsList || []).map((opt) => {
            const fp = opt.Points__c != null ? Number(opt.Points__c) : null;
            const pointsCharged = fp != null ? Math.round((fp + m) * 1000) / 1000 : null;
            return Object.assign({}, opt, {
                finalPriceDisplay: fp != null ? fp.toFixed(3) : '—',
                pointsChargedDisplay: pointsCharged != null ? pointsCharged.toFixed(3) : '—'
            });
        });
    }

    // Enrich engine field data with per-field render flags (for the template's
    // template if:true branches) + merge fallback picklist options where the
    // CMDT seed doesn't yet cover them. Also stamps the current value for each
    // field from scenarioStateForEngine so the template doesn't need to look
    // up values separately.
    enrichFields(fields) {
        if (!fields || !fields.length) return [];
        const state = this.scenarioStateForEngine;
        return fields.map((f) => {
            let picklistValues = f.picklistValues || [];
            if (f.inputType === 'combobox' && picklistValues.length === 0 && FALLBACK_OPTIONS[f.fieldKey]) {
                picklistValues = FALLBACK_OPTIONS[f.fieldKey];
            }
            // Multi-select fields (checkbox_group) need per-option isSelected.
            const isCheckboxGroup = f.inputType === 'checkbox_group';
            const multiKey = f.fieldKey === 'loanProgram' ? 'loanPrograms'
                : f.fieldKey === 'loanTerm' ? 'loanTerms'
                    : null;
            const selectedArr = (isCheckboxGroup || f.inputType === 'dual_listbox') && multiKey
                ? (state[multiKey] || [])
                : [];

            const enrichedPicklist = isCheckboxGroup
                ? picklistValues.map(opt => Object.assign({}, opt, {
                    isSelected: selectedArr.includes(opt.value),
                    uniqueKey: f.fieldKey + '_' + opt.value
                }))
                : picklistValues;

            const currentVal = isCheckboxGroup
                ? selectedArr
                : (f.inputType === 'dual_listbox' && multiKey
                    ? selectedArr
                    : (state[f.fieldKey] == null ? null : state[f.fieldKey]));

            return Object.assign({}, f, {
                picklistValues: enrichedPicklist,
                currentValue: currentVal,
                isCombobox: f.inputType === 'combobox',
                isCheckboxGroup: isCheckboxGroup,
                isDualListbox: f.inputType === 'dual_listbox',
                isInputNumber: f.inputType === 'input_number',
                isInputCurrency: f.inputType === 'input_currency',
                isInputPercent: f.inputType === 'input_percent',
                isInputText: f.inputType === 'input_text',
                isInputDecimal: f.inputType === 'input_decimal',
                isCheckbox: f.inputType === 'checkbox'
            });
        });
    }

    // Group visible fields by section for template rendering. Sections are
    // emitted in the order defined by SECTION_LABELS so the LO sees a
    // consistent form layout across re-renders, regardless of how the CMDT
    // sort order happens to collate them.
    _cachedSections = null;
    _cachedSectionsInput = null;

    get sections() {
        if (!this.fieldDefs || !this.fieldDefs.length) return [];
        // Memoize: skip re-computation if fieldDefs reference hasn't changed
        if (this._cachedSectionsInput === this.fieldDefs && this._cachedSections) return this._cachedSections;
        this._cachedSectionsInput = this.fieldDefs;
        const bySection = new Map();
        for (const f of this.fieldDefs) {
            if (!f.isVisible) continue;
            // controlYourPrice (BPS) is admin-only — hide unless user has Pricing_Admin permission
            if (f.fieldKey === 'controlYourPrice' && !hasPricingAdmin) continue;
            if (!bySection.has(f.section)) {
                bySection.set(f.section, {
                    key: f.section,
                    label: SECTION_LABELS[f.section] || f.section,
                    fields: []
                });
            }
            bySection.get(f.section).fields.push(f);
        }
        // Sort fields within each section by their engine-returned sortOrder.
        for (const section of bySection.values()) {
            section.fields.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
        }
        // Emit sections in SECTION_LABELS order; append any unknown sections last.
        const known = Object.keys(SECTION_LABELS);
        const ordered = [];
        for (const k of known) {
            if (bySection.has(k)) ordered.push(bySection.get(k));
        }
        for (const k of bySection.keys()) {
            if (!known.includes(k)) ordered.push(bySection.get(k));
        }
        this._cachedSections = ordered;
        return ordered;
    }

    // Phase 5: schedule a debounced background reprice 1.5s after the last
    // driver-field change. Collapses rapid edits into a single UWM API call.
    // Does nothing if required fields are still blank or Cash Out is selected
    // (same guard as the manual Get Quote button).
    scheduleReprice() {
        // Only auto-reprice after the LO has clicked Get Price Quote at least once.
        // Before the first manual quote, changes are not auto-sent to UWM.
        if (!this.hasQuotedOnce) return;
        if (this._repriceTimer) {
            clearTimeout(this._repriceTimer);
            this._repriceTimer = null;
        }
        // Don't auto-reprice if form isn't ready — same logic as quoteDisabled.
        if (this.quoteDisabled) {
            this.repricePending = false;
            return;
        }
        this.repricePending = true;
        // eslint-disable-next-line @lwc/lwc/no-async-operation
        this._repriceTimer = setTimeout(() => {
            this._repriceTimer = null;
            this.repricePending = false;
            this.handleGetQuote();
        }, 1500);
    }

    // Re-run rule evaluation against the current scenario state. Called on
    // every driver-field change and after initial data loads. Swallows engine
    // errors so a transient failure doesn't crash the form.
    async reevaluateRules() {
        try {
            const result = await evaluateFields({scenarioState: this.scenarioStateForEngine});
            if (result && result.fields) {
                this.fieldEngineError = '';
                this.fieldDefs = this.enrichFields(result.fields);
            }
        } catch (e) {
            this.fieldEngineError = 'Rule evaluation failed: ' + this.reduceError(e);
            // eslint-disable-next-line no-console
            console.error('PricingFieldEngine.evaluateFields failed', e);
        }
    }

    // Debug banner label — visible at the top of the form so we can tell at
    // a glance whether the engine loaded. Phase 1b safety net; can be removed
    // once the form is stable in production.
    get fieldEngineDebugLabel() {
        if (this.fieldEngineError) return this.fieldEngineError;
        if (!this.fieldDefs || this.fieldDefs.length === 0) {
            return 'Field engine: loading…';
        }
        const visible = this.fieldDefs.filter((f) => f.isVisible).length;
        return 'Field engine: ' + this.fieldDefs.length + ' fields loaded (' + visible + ' visible)';
    }

    get hasFieldEngineError() {
        return !!this.fieldEngineError;
    }

    get debugBannerClass() {
        if (this.fieldEngineError) return 'debug-banner debug-banner-error';
        if (!this.fieldDefs || this.fieldDefs.length === 0) return 'debug-banner debug-banner-loading';
        return 'debug-banner debug-banner-ok';
    }

    get debugBannerIcon() {
        if (this.fieldEngineError) return 'utility:error';
        if (!this.fieldDefs || this.fieldDefs.length === 0) return 'utility:spinner';
        return 'utility:success';
    }

    // Generic field change handler — reads the field key from data-field,
    // updates the corresponding class field, and triggers a rule re-eval.
    // Replaces the old handleChange / handlePropertyTypeFieldChange methods.
    async handleFieldChange(evt) {
        const fieldKey = evt.target && evt.target.dataset && evt.target.dataset.field;
        const rawValue = (evt.detail && evt.detail.value !== undefined)
            ? evt.detail.value
            : (evt.target ? evt.target.value : null);
        if (!fieldKey) return;

        // Checkboxes fire differently — use event.target.checked, not detail.value.
        // Override rawValue before the switch if this field is a checkbox.
        const fieldDef = this.fieldDefs.find((f) => f.fieldKey === fieldKey);
        const isCheckbox = fieldDef && fieldDef.isCheckbox;
        if (isCheckbox) {
            const rawBool = evt.target ? !!evt.target.checked : false;
            if (fieldKey === 'firstTimeHomeBuyer') {
                this.firstTimeHomeBuyer = rawBool;
                await this.reevaluateRules();
                return; // handled completely — no LTV recalc needed
            }
        }

        // Track whether LTV needs recomputation after this change. Set true
        // in cases below that affect the derivation. Triggers recalculateLTV
        // at the end of the switch so we only call it once per change.
        let shouldRecalcLTV = false;

        switch (fieldKey) {
            case 'transactionType':
                // Changing from refinance → purchase clears any refi-only state
                // so the LO doesn't end up with an orphaned refinancePurposeId
                // that sends a bad value to UWM. Also triggers LTV recompute
                // because the value basis rules differ between purchase and refi.
                this.transactionType = rawValue || 'purchase';
                if (this.transactionType === 'purchase') {
                    this.refinancePurposeId = null;
                }
                shouldRecalcLTV = true;
                break;
            case 'purchasePrice':
                this.purchasePrice = rawValue !== '' && rawValue != null ? Number(rawValue) : null;
                shouldRecalcLTV = true;
                break;
            case 'appraisedValue':
                this.appraisedValue = rawValue !== '' && rawValue != null ? Number(rawValue) : null;
                shouldRecalcLTV = true;
                break;
            case 'loanProgram': {
                // Phase 4B: dual_listbox fires with an array value.
                // For refi, cap at 1 (V6 spec: loanTypeIds max 1 when purposeTypeId=3).
                const programs = Array.isArray(rawValue) ? rawValue : (rawValue ? [rawValue] : []);
                const capped = this.transactionType === 'refinance' ? programs.slice(0, 1) : programs;
                this.loanPrograms = capped;
                this.loanProgram = capped[0] || null; // first selection, for backwards-compat
                this.options = [];
                this.bestOption = null;
                this.staleAfterProgramChange = true;
                break;
            }
            case 'loanTerm': {
                // Phase 4B: dual_listbox fires with an array value.
                // loanTerm (singular) = first selected term sent to Apex.
                const terms = Array.isArray(rawValue) ? rawValue : (rawValue ? [rawValue] : ['30']);
                this.loanTerms = terms.length > 0 ? terms : ['30'];
                this.loanTerm = this.loanTerms[0] || '30';
                break;
            }
            case 'loanAmount':
                this.loanAmount = rawValue !== '' && rawValue != null ? Number(rawValue) : null;
                shouldRecalcLTV = true;
                break;
            case 'creditScore':
                this.fico = rawValue !== '' && rawValue != null ? Number(rawValue) : null;
                break;
            case 'ltv':
                // Bidirectional LTV ↔ Loan Amount: when the LO types LTV directly,
                // compute the loan amount that would produce it (reverse direction).
                // Do NOT call recalculateLTV afterwards — that would immediately
                // overwrite the LO's typed LTV with a recomputed one (same value
                // but possible rounding drift).
                this.ltv = rawValue !== '' && rawValue != null ? Number(rawValue) : null;
                if (this.ltv != null) {
                    this.recalculateLoanAmountFromLTV();
                }
                break;
            case 'occupancy':
                this.occupancy = rawValue || null;
                break;
            case 'propertyType':
                this.propertyType = rawValue ? String(rawValue) : null;
                break;
            case 'controlYourPrice': {
                let cyp = rawValue !== '' && rawValue != null ? Number(rawValue) : null;
                // UWM caps CYP at 40 bps (V6 spec page 35).
                if (cyp != null && (cyp < 0 || cyp > 40)) cyp = null;
                this.controlYourPrice = cyp;
                break;
            }
            case 'mortgageInsuranceType':
                this.mortgageInsuranceType = rawValue || null;
                break;
            case 'refinancePurposeId':
                this.refinancePurposeId = rawValue || null;
                break;
            case 'payoffAmount':
                // V8: numeric, minimum ≥ 0. Null when cleared.
                this.payoffAmount = rawValue !== '' && rawValue != null ? Math.max(0, Number(rawValue)) : null;
                break;
            case 'margin':
                // Margin change flows through groupedOptions getter on next render
                // (the enrichment lives inside the getter now so every render sees
                // the current margin). Default 3.5 when cleared to blank rather
                // than null, so the formula still produces a valid number.
                this.margin = rawValue !== '' && rawValue != null ? Number(rawValue) : 3.5;
                break;
            default:
                // Unknown field key — ignored gracefully. If a new field is added
                // to the CMDT catalog without a corresponding case here, it'll
                // render in the form but changes won't be captured. Visible via
                // the audit trace (Phase 6) so an admin notices and files a ticket.
                return;
        }

        // Phase 2: re-derive LTV before re-evaluating rules, so the LTV > 80
        // visibility/requiredness rule (for mortgageInsuranceType) sees the
        // freshly-computed LTV in the same render cycle as the input change.
        // Otherwise the rule would evaluate against the stale LTV and the MI
        // field would lag a tick behind the loan amount / value input.
        if (shouldRecalcLTV) {
            this.recalculateLTV();
        }

        await this.reevaluateRules();

        // Phase 5: auto-reprice after first manual quote. margin is local-only,
        // loanTerm is a display filter — neither needs a UWM round-trip.
        if (fieldKey !== 'margin' && fieldKey !== 'loanTerm') {
            this.scheduleReprice();
        }
    }

    // ─── Derived state for the existing pricing table / sidebar ─────────

    _cachedGrouped = null;
    _cachedGroupedOptions = null;
    _cachedGroupedMargin = null;
    _cachedGroupedExpanded = null;

    get groupedOptions() {
        if (!this.options || !this.options.length) return [];
        // Memoize: skip if options, margin, and expandedRows haven't changed
        const m = Number(this.margin) || 0;
        if (this._cachedGroupedOptions === this.options
            && this._cachedGroupedMargin === m
            && this._cachedGroupedExpanded === this.expandedRows
            && this._cachedGrouped) {
            return this._cachedGrouped;
        }
        const groups = new Map();
        for (const opt of this.options) {
            const name = opt.Program_Name__c || 'Unknown Program';
            if (!groups.has(name)) {
                groups.set(name, {programName: name, programKey: name, rates: []});
            }
            // Per-row enrichment: Final Price (UWM wholesale) + margin = Points Charged.
            // Treat 0 as a valid value (some products price at exactly 0 points).
            const fp = (opt.Points__c !== null && opt.Points__c !== undefined)
                ? Number(opt.Points__c)
                : null;
            const pointsCharged = fp !== null ? Math.round((fp + m) * 1000) / 1000 : null;
            // Phase 8: parse the LLPA adjustments JSON for the expand sub-table.
            let adjustments = [];
            if (opt.Adjustments_JSON__c) {
                try {
                    adjustments = JSON.parse(opt.Adjustments_JSON__c);
                } catch (e) { /* malformed JSON — show empty breakdown */
                }
            }
            const isExpanded = !!this.expandedRows[opt.Id];
            const enrichedOpt = Object.assign({}, opt, {
                finalPriceDisplay: fp != null ? fp.toFixed(3) : '—',
                pointsChargedDisplay: pointsCharged != null ? pointsCharged.toFixed(3) : '—',
                adjustments: adjustments,
                hasAdjustments: adjustments.length > 0,
                showBreakdown: adjustments.length > 0 && opt.selectVariant === 'brand',
                isExpanded: isExpanded,
                expandLabel: isExpanded ? '▲ Hide' : '▼ Breakdown'
            });
            groups.get(name).rates.push(enrichedOpt);
        }
        for (const g of groups.values()) {
            g.rates.sort((a, b) => {
                const ar = Number(a.Interest_Rate__c) || 0;
                const br = Number(b.Interest_Rate__c) || 0;
                return ar - br;
            });
            g.rateCount = g.rates.length;
            // Highlights: product-level badges UWM returns (e.g. "Virtual Close
            // Eligible"). All rows in the same program share the same highlights
            // so we read from the first row and expose as a displayable list.
            const rawHL = g.rates[0] && g.rates[0].Product_Highlights__c;
            g.highlights = rawHL
                ? rawHL.split('|').filter(Boolean).map(function (h, i) {
                    return {key: String(i), text: h};
                })
                : [];
            g.hasHighlights = g.highlights.length > 0;
        }
        const result = Array.from(groups.values());
        this._cachedGrouped = result;
        this._cachedGroupedOptions = this.options;
        this._cachedGroupedMargin = m;
        this._cachedGroupedExpanded = this.expandedRows;
        return result;
    }

    // Same per-row enrichment but for the Best Quote card which displays
    // bestOption directly (not through groupedOptions). Stays a getter so
    // margin changes propagate on next render.
    get bestOptionDisplay() {
        if (!this.bestOption) return null;
        const m = Number(this.margin) || 0;
        const fp = this.bestOption.Points__c != null ? Number(this.bestOption.Points__c) : null;
        const pointsCharged = fp != null ? Math.round((fp + m) * 1000) / 1000 : null;
        let adjustments = [];
        if (this.bestOption.Adjustments_JSON__c) {
            try {
                adjustments = JSON.parse(this.bestOption.Adjustments_JSON__c);
            } catch (e) {
            }
        }
        const isExpanded = !!this.expandedRows[this.bestOption.Id];
        return Object.assign({}, this.bestOption, {
            finalPriceDisplay: fp != null ? fp.toFixed(3) : '—',
            pointsChargedDisplay: pointsCharged != null ? pointsCharged.toFixed(3) : '—',
            adjustments: adjustments,
            hasAdjustments: adjustments.length > 0,
            isExpanded: isExpanded,
            expandLabel: isExpanded ? '▲ Hide Breakdown' : '▼ Breakdown'
        });
    }

    get hasGroupedOptions() {
        return this.groupedOptions.length > 0;
    }

    get hasInvalidOptions() {
        return this.invalidOptions && this.invalidOptions.length > 0;
    }

    get invalidCount() {
        return this.invalidOptions ? this.invalidOptions.length : 0;
    }

    get invalidHeaderLabel() {
        return 'Rejected Products (' + this.invalidCount + ')';
    }

    get openProgramKeys() {
        const first = this.groupedOptions[0];
        return first ? [first.programKey] : [];
    }

    get quoteButtonLabel() {
        return this.isWorking ? 'Working…' : 'Get Price Quote';
    }

    get saveDisabled() {
        return this.isWorking;
    }

    get staleResults() {
        return this.staleAfterProgramChange === true;
    }

    // quoteDisabled asks the engine whether any REQUIRED field is still blank.
    // This lets CMDT rules govern button enablement — e.g. adding a new
    // unconditional Required rule automatically tightens the check.
    get quoteDisabled() {
        if (this.isWorking) return true;
        const state = this.scenarioStateForEngine;
        for (const f of this.fieldDefs) {
            if (!f.isVisible || !f.isRequired) continue;
            const v = state[f.fieldKey];
            if (v == null || v === '') return true;
        }
        return false;
    }

    get loanAmountDisplay() {
        if (!this.loanAmount) return '—';
        try {
            return new Intl.NumberFormat('en-US', {
                style: 'currency',
                currency: 'USD',
                maximumFractionDigits: 0
            }).format(this.loanAmount);
        } catch (e) {
            return '$' + this.loanAmount;
        }
    }

    // Scenario hint collects every REQUIRED field from the engine that's
    // currently blank, instead of the old hardcoded list. Same CMDT-driven
    // philosophy as quoteDisabled.
    get scenarioHint() {
        const state = this.scenarioStateForEngine;
        const missing = [];
        for (const f of this.fieldDefs) {
            if (!f.isVisible || !f.isRequired) continue;
            const v = state[f.fieldKey];
            if (v == null || v === '') missing.push(f.label);
        }
        if (missing.length === 0) return '';
        return 'Required: ' + missing.join(', ') + '.';
    }

    // ─── Actions (Save, Get Quote, Select Best) ─────────────────────────

    async handleSaveScenario() {
        if (!this.recordId) return;

        const fields = {Id: this.recordId};
        fields[LOAN_PROGRAM.fieldApiName] = this.loanProgram;
        fields[LOAN_TERM.fieldApiName] = this.loanTerm ? String(this.loanTerm) : '30';
        fields[LOAN_AMOUNT.fieldApiName] = this.loanAmount;
        fields[FICO.fieldApiName] = this.fico;
        fields[LTV.fieldApiName] = this.ltv;
        fields[OCCUPANCY.fieldApiName] = this.occupancy;
        fields[PROPERTY_TYPE.fieldApiName] = this.propertyType;

        try {
            await updateRecord({fields});
            this.toast('Saved', 'Scenario saved to Opportunity.', 'success');
        } catch (e) {
            this.toast('Save Failed', this.reduceError(e), 'error');
        }
    }

    async handleGetQuote() {
        // Cancel any pending auto-reprice so manual click and debounce don't
        // race and fire two back-to-back quotes against UWM.
        if (this._repriceTimer) {
            clearTimeout(this._repriceTimer);
            this._repriceTimer = null;
        }
        this.repricePending = false;
        this.isWorking = true;
        try {
            const scenarioOverrides = {};
            if (this.loanAmount != null) scenarioOverrides.loanAmount = Number(this.loanAmount);
            if (this.fico != null) scenarioOverrides.creditScore = Number(this.fico);
            // Phase 4B: send the full programs array so Apex can build loanTypeIds[].
            // Keep the single loanProgram fallback for the existing Apex refi path.
            if (this.loanPrograms && this.loanPrograms.length > 0) {
                scenarioOverrides.loanPrograms = this.loanPrograms.slice(); // array of program names
            } else if (this.loanProgram) {
                scenarioOverrides.loanPrograms = [String(this.loanProgram)];
            }
            if (this.loanProgram) scenarioOverrides.loanProgram = String(this.loanProgram); // keep for compat
            if (this.controlYourPrice != null) scenarioOverrides.controlYourPrice = Number(this.controlYourPrice);
            if (this.mortgageInsuranceType) scenarioOverrides.mortgageInsuranceType = String(this.mortgageInsuranceType);
            if (this.refinancePurposeId) scenarioOverrides.refinancePurposeId = String(this.refinancePurposeId);
            // V8: payoffAmount — send when present (required for VA Cash Out refi types)
            if (this.payoffAmount != null) scenarioOverrides.payoffAmount = Number(this.payoffAmount);

            // HELOC: send dedicated fields so Apex routes to heloc-price-quotes
            if (this._isHeloc) {
                if (this.firstLienAmount != null) scenarioOverrides.firstLienAmount = Number(this.firstLienAmount);
                if (this.totalLineAmount != null) scenarioOverrides.totalLineAmount = Number(this.totalLineAmount);
                if (this.initialDrawAmount != null) scenarioOverrides.initialDrawAmount = Number(this.initialDrawAmount);
            }
            // Phase 4: FTHB — send explicitly so Apex doesn't default to false
            scenarioOverrides.firstTimeHomeBuyer = this.firstTimeHomeBuyer === true;
            // Phase 3: transactionType + value-basis inputs. Without these,
            // Apex's buildUwmScenario falls back to the converted Lead's
            // Loan_Req_Type__c / Purchase_Price__c / Appraised_Value__c, which
            // is wrong whenever the LO has typed fresh values into the form.
            // Override-first pattern handles it in buildUwmScenario.
            if (this.transactionType) scenarioOverrides.transactionType = String(this.transactionType);
            if (this.purchasePrice != null) scenarioOverrides.purchasePrice = Number(this.purchasePrice);
            if (this.appraisedValue != null) scenarioOverrides.appraisedValue = Number(this.appraisedValue);

            // Phase 6: freeze a snapshot of what we're sending + which rules fired.
            // Attach the locally-derived values too so the LO can see how LTV / value
            // basis was computed alongside the raw overrides.
            this.lastQuoteScenario = Object.assign({}, scenarioOverrides, {
                _derived_ltv: this.ltv,
                _derived_valueBasis: this.computeValueBasis(),
                _derived_margin: this.margin,
                _derived_transactionType: this.transactionType
            });
            this.lastQuoteRules = this.fieldDefs.slice();

            const result = await requestQuote({
                opportunityId: this.recordId,
                scenarioParams: scenarioOverrides
            });

            if (result && result.ok) {
                this.staleAfterProgramChange = false;
                this.hasQuotedOnce = true; // Phase 5: unlock auto-reprice from here on
                await refreshApex(this.wiredWorkspaceResult);
                this.toast('Quote Received', result.message || 'Pricing returned.', 'success');
            } else {
                // Surface the full UWM response body in an in-LWC panel (not
                // the toast — toasts cap at ~255 chars and silently truncate,
                // which was hiding the real error during Cash Out debugging).
                // The panel has no character limit and the LO can copy from it.
                const errs = result && result.errorMessages && result.errorMessages.length > 0
                    ? result.errorMessages.join('; ')
                    : (result && result.message) || 'Quote failed';
                const raw = result && result.rawResponse ? result.rawResponse : '';
                this.lastQuoteErrorDetail = {
                    summary: errs,
                    rawBody: raw || '(empty response body)',
                    timestamp: new Date().toLocaleTimeString()
                };
                // eslint-disable-next-line no-console
                console.error('[pricingWorkspace] Quote failed. Full raw response:', raw);
                this.toast('Quote Failed', errs, 'error');
            }
        } catch (e) {
            this.toast('Error', this.reduceError(e), 'error');
        } finally {
            this.isWorking = false;
        }
    }

    async handleSelectBest(evt) {
        var optionId = evt.currentTarget && evt.currentTarget.dataset && evt.currentTarget.dataset.id;
        this.isWorking = true;
        try {
            await selectBestOption({opportunityId: this.recordId, optionId: optionId});
            await refreshApex(this.wiredWorkspaceResult);
            this.toast('Updated', 'Best option selected.', 'success');
        } catch (e) {
            this.toast('Error', this.reduceError(e), 'error');
        } finally {
            this.isWorking = false;
        }
    }

    // ─── Phase 9: Float / Lock ───────────────────────────────────────────

    // Lock period selection — default 30-day (ID 13).
    lockPeriodId = 13;

    // Lock period options shown in the LWC combobox. IDs per UWM V6 spec.
    get lockPeriodOptions() {
        return [
            {label: '8-Day Lock', value: 21},
            {label: '15-Day Lock', value: 12},
            {label: '22-Day Lock', value: 19},
            {label: '30-Day Lock', value: 13},
            {label: '45-Day Lock', value: 14},
            {label: '60-Day Lock', value: 15},
            {label: '90-Day Lock', value: 16},
            {label: '120-Day Lock', value: 17},
            {label: '180-Day Lock', value: 18}
        ];
    }

    handleLockPeriodChange(evt) {
        this.lockPeriodId = Number(evt.detail.value);
    }

    // Float/Lock are only available at completion Level 3 (priceable + value
    // basis confirmed + not stale). If the form isn't ready, the buttons are
    // disabled — same philosophy as quoteDisabled.
    get floatLockDisabled() {
        // HELOC float/lock not yet implemented — disable until the Lambda
        // handlers and Apex replay logic are built (follow-up work).
        return this.isWorking || this.completionLevel < 3 || this._isHeloc;
    }

    /**
     * True when the LO has selected HELOC as the sole loan program.
     * HELOC cannot be combined with mortgage types — it uses a completely
     * different UWM endpoint and request schema.
     */
    get _isHeloc() {
        return this.loanPrograms.length === 1
            && this.loanPrograms[0] === 'HELOC';
    }

    async handleFloat() {
        this.isWorking = true;
        try {
            const result = await floatQuote({opportunityId: this.recordId});
            if (result && result.ok) {
                await refreshApex(this.wiredWorkspaceResult);
                this.toast('Rate Floated', result.message || 'Rate floated with UWM.', 'success');
            } else {
                const errs = result && result.errorMessages && result.errorMessages.length > 0
                    ? result.errorMessages.join('; ')
                    : (result && result.message) || 'Float failed';
                this.toast('Float Failed', errs, 'error');
            }
        } catch (e) {
            this.toast('Error', this.reduceError(e), 'error');
        } finally {
            this.isWorking = false;
        }
    }

    async handleLock() {
        this.isWorking = true;
        try {
            const result = await lockQuote({
                opportunityId: this.recordId,
                lockPeriodId: this.lockPeriodId
            });
            if (result && result.ok) {
                await refreshApex(this.wiredWorkspaceResult);
                this.toast('Rate Locked', result.message || 'Rate locked with UWM.', 'success');
            } else {
                const errs = result && result.errorMessages && result.errorMessages.length > 0
                    ? result.errorMessages.join('; ')
                    : (result && result.message) || 'Lock failed';
                this.toast('Lock Failed', errs, 'error');
            }
        } catch (e) {
            this.toast('Error', this.reduceError(e), 'error');
        } finally {
            this.isWorking = false;
        }
    }

    // Handle checkbox_group toggle: clicking any item directly adds/removes
    // it from the selection array. No double-click or arrow buttons needed.
    async handleCheckboxGroupChange(evt) {
        const fieldKey = evt.target && evt.target.dataset && evt.target.dataset.field;
        const value = evt.target && evt.target.dataset && evt.target.dataset.value;
        const checked = evt.target ? !!evt.target.checked : false;
        if (!fieldKey || !value) return;

        if (fieldKey === 'loanProgram') {
            let progs = this.loanPrograms.slice();
            if (checked) {
                if (!progs.includes(value)) progs.push(value);
            } else {
                progs = progs.filter(v => v !== value);
            }
            // Refi constraint: max 1 program per V6 spec
            if (this.transactionType === 'refinance' && progs.length > 1) {
                progs = [progs[progs.length - 1]]; // keep the most recently clicked
            }
            // HELOC constraint: HELOC cannot be combined with mortgage types —
            // it uses a completely different UWM API endpoint and request schema.
            if (progs.includes('HELOC') && progs.length > 1) {
                // If HELOC was just checked, keep only HELOC. Otherwise drop HELOC.
                progs = value === 'HELOC' && checked ? ['HELOC'] : progs.filter(v => v !== 'HELOC');
            }
            this.loanPrograms = progs;
            this.loanProgram = progs[0] || null;
            this.options = [];
            this.bestOption = null;
            this.staleAfterProgramChange = true;
        } else if (fieldKey === 'loanTerm') {
            let terms = this.loanTerms.slice();
            if (checked) {
                if (!terms.includes(value)) terms.push(value);
            } else {
                terms = terms.filter(v => v !== value);
                if (terms.length === 0) terms = ['30']; // always keep at least one
            }
            this.loanTerms = terms;
            this.loanTerm = terms[0] || '30';
        }

        await this.reevaluateRules();

        // Phase 5: auto-reprice after first manual quote (loanTerm is display-only filter).
        if (fieldKey !== 'loanTerm') {
            this.scheduleReprice();
        }
    }

    // ─── Phase 7: progressive completion levels ─────────────────────────

    // Returns 0–3.
    //   0 = below indicative (core fields missing)
    //   1 = indicative (core 3 fields present; required fields still missing)
    //   2 = priceable  (all CMDT-required visible fields satisfied)
    //   3 = lock-ready (priceable + value basis confirmed + results not stale)
    get completionLevel() {
        const state = this.scenarioStateForEngine;

        // Level 1 gate: core fields required. For HELOC, totalLineAmount
        // replaces loanAmount (HELOC has no loanAmount — it uses credit line fields).
        const coreKeys = this._isHeloc
            ? ['totalLineAmount', 'loanProgram', 'creditScore']
            : ['loanAmount', 'loanProgram', 'creditScore'];
        const hasCore = coreKeys.every((k) => {
            const v = state[k];
            return v != null && v !== '' && !(Array.isArray(v) && v.length === 0);
        });
        if (!hasCore) return 0;

        // Level 2 gate: all CMDT-required visible fields filled.
        const hasMissingRequired = this.fieldDefs.some((f) => {
            if (!f.isVisible || !f.isRequired) return false;
            const v = state[f.fieldKey];
            return v == null || v === '';
        });
        if (hasMissingRequired) return 1;

        // Level 3 gate: value basis confirmed + results not stale.
        // Value basis = whatever computeValueBasis returns (non-null means the
        // LO has provided enough context to anchor LTV to a real dollar figure).
        const hasValueBasis = this.computeValueBasis() != null;
        if (!hasValueBasis || this.staleAfterProgramChange) return 2;

        return 3;
    }

    // CSS class strings for the three step nodes and two connectors.
    // Each step is either: plain (not yet), step-active (next target),
    // or step-done (achieved). Connectors light up when the step ahead is done.
    get completionStep1Class() {
        const l = this.completionLevel;
        return 'completion-step' + (l >= 1 ? ' step-done' : ' step-active');
    }

    get completionStep2Class() {
        const l = this.completionLevel;
        return 'completion-step' + (l >= 2 ? ' step-done' : l >= 1 ? ' step-active' : '');
    }

    get completionStep3Class() {
        const l = this.completionLevel;
        return 'completion-step' + (l >= 3 ? ' step-done' : l >= 2 ? ' step-active' : '');
    }

    get completionConn1Class() {
        return 'completion-conn' + (this.completionLevel >= 2 ? ' conn-done' : '');
    }

    get completionConn2Class() {
        return 'completion-conn' + (this.completionLevel >= 3 ? ' conn-done' : '');
    }

    // One-line hint telling the LO what to do to reach the next level.
    // Empty string when already at Level 3.
    get completionHint() {
        const level = this.completionLevel;
        if (level >= 3) return '';
        if (level === 0) {
            return 'Enter Loan Amount, Loan Program, and Credit Score to get a quote.';
        }
        if (level === 1) {
            const state = this.scenarioStateForEngine;
            const missing = this.fieldDefs
                .filter((f) => f.isVisible && f.isRequired && (state[f.fieldKey] == null || state[f.fieldKey] === ''))
                .map((f) => f.label);
            return missing.length ? 'To price: fill ' + missing.join(', ') + '.' : '';
        }
        if (level === 2) {
            if (this.computeValueBasis() == null) {
                return this.transactionType === 'refinance'
                    ? 'Add Appraised Value to reach lock-ready.'
                    : 'Add Purchase Price or Appraised Value to reach lock-ready.';
            }
            if (this.staleAfterProgramChange) {
                return 'Re-run Get Price Quote after program change to reach lock-ready.';
            }
        }
        return '';
    }

    get hasCompletionHint() {
        return !!this.completionHint;
    }

    // ─── Phase 6: audit trace getters ───────────────────────────────────

    get hasAuditTrace() {
        return this.lastQuoteScenario !== null;
    }

    // Pretty-printed JSON of the scenario overrides + derived values sent
    // at last quote time. Displayed in the <pre> block of the audit panel.
    get auditScenarioJson() {
        if (!this.lastQuoteScenario) return '';
        try {
            return JSON.stringify(this.lastQuoteScenario, null, 2);
        } catch (e) {
            return '(could not serialize)';
        }
    }

    // Flat list of every rule attached to every field — one row per rule.
    // Includes unfired rules so the LO can see what DIDN'T trigger as well.
    get auditRuleRows() {
        const rows = [];
        for (const f of this.lastQuoteRules) {
            if (!f.rules || !f.rules.length) continue;
            for (const r of f.rules) {
                rows.push({
                    key: f.fieldKey + '_' + r.ruleType + '_' + (r.expression || 'unconditional'),
                    fieldLabel: f.label,
                    ruleType: r.ruleType,
                    expression: r.expression || '(always)',
                    firedLabel: r.fired ? '✓ Fired' : '— No',
                    rowClass: r.fired ? 'audit-row-fired' : ''
                });
            }
        }
        return rows;
    }

    get hasAuditRules() {
        return this.auditRuleRows.length > 0;
    }

    // Phase 8: toggle the adjustments breakdown row for a rate.
    // Replaces the expandedRows object reference so the LWC reactive system
    // re-evaluates groupedOptions (which reads expandedRows per row).
    handleToggleBreakdown(evt) {
        const optId = evt.currentTarget && evt.currentTarget.dataset && evt.currentTarget.dataset.id;
        if (!optId) return;
        const next = Object.assign({}, this.expandedRows);
        if (next[optId]) {
            delete next[optId];
        } else {
            next[optId] = true;
        }
        this.expandedRows = next;
    }

    dismissQuoteError() {
        this.lastQuoteErrorDetail = null;
    }

    toast(title, message, variant) {
        this.dispatchEvent(new ShowToastEvent({title, message, variant}));
    }

    reduceError(err) {
        if (!err) return 'Unknown error';
        if (Array.isArray(err.body)) return err.body.map(function (e) {
            return e.message;
        }).join(', ');
        if (err.body && err.body.message) return err.body.message;
        if (err.message) return err.message;
        try {
            return JSON.stringify(err);
        } catch (e) {
            return 'Unknown error';
        }
    }
}