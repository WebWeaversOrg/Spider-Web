import {LightningElement, api} from 'lwc';

/**
 * Opportunity / Pricing Split
 *
 * Two-panel wrapper that renders Loan Info on the left and Pricing Workspace
 * on the right. Built specifically because native FlexiPage tabs render only
 * the active tab — there's no built-in "preview the inactive tab" affordance.
 *
 * Three states:
 *   - activePanel === null:      Both panels visible side-by-side, each at
 *                                50% width. Default on page load. The LO
 *                                gets a glance at both before choosing.
 *   - activePanel === 'opp':     Loan Info expanded to full width, Pricing
 *                                collapsed to a thin "Pricing →" strip.
 *   - activePanel === 'pricing': Pricing expanded to full width, Loan Info
 *                                collapsed to a thin "Loan Info →" strip.
 *
 * Clicking an expanded panel's collapse button returns to the dual-preview
 * state. Clicking a collapsed strip promotes that panel to expanded.
 *
 * Composition: this wrapper renders the existing <c-loan-info> and
 * <c-pricing-workspace> child components. Both children take recordId via
 * @api so the wrapper just passes its own recordId through.
 */
export default class OppPricingSplit extends LightningElement {
    @api recordId;

    activePanel = null; // null | 'opp' | 'pricing'

    // ─── Click handlers ──────────────────────────────────────────────
    expandOpp() {
        this.activePanel = 'opp';
    }

    expandPricing() {
        this.activePanel = 'pricing';
    }

    showBoth() {
        this.activePanel = null;
    }

    // ─── Layout class getters ────────────────────────────────────────
    // The wrapper grid columns shift based on activePanel:
    //   null:      1fr 1fr (both 50%)
    //   'opp':     1fr 60px (opp full, pricing collapsed strip)
    //   'pricing': 60px 1fr (opp collapsed strip, pricing full)
    get gridClass() {
        if (this.activePanel === 'opp') return 'grid grid-opp';
        if (this.activePanel === 'pricing') return 'grid grid-pricing';
        return 'grid grid-both';
    }

    get oppPanelClass() {
        if (this.activePanel === 'opp') return 'panel panel-expanded';
        if (this.activePanel === 'pricing') return 'panel panel-collapsed';
        return 'panel panel-preview';
    }

    get pricingPanelClass() {
        if (this.activePanel === 'pricing') return 'panel panel-expanded';
        if (this.activePanel === 'opp') return 'panel panel-collapsed';
        return 'panel panel-preview';
    }

    // ─── State checks for the template ───────────────────────────────
    get isOppExpanded() {
        return this.activePanel === 'opp';
    }

    get isPricingExpanded() {
        return this.activePanel === 'pricing';
    }

    get isOppCollapsed() {
        return this.activePanel === 'pricing';
    }

    get isPricingCollapsed() {
        return this.activePanel === 'opp';
    }

    get isPreviewMode() {
        return this.activePanel === null;
    }
}