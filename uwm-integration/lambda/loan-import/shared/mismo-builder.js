// src/shared/mismo-builder.js

'use strict';

const { create } = require('xmlbuilder2');

/**
 * Builds MISMO 3.4 loan-import XML from the JSON payload sent by
 * the Salesforce UwmLoanCreateController.
 *
 * IMPORTANT: MISMO 3.4 XSD enforces strict child element ordering.
 * Within DEAL the order is: COLLATERALS → LOANS → PARTIES → SERVICES
 */
function buildMismoLoanXml(body) {
    const p = body.payload || body;
    const borrower    = p.borrower    || {};
    const property    = p.property    || {};
    const loan        = p.loan        || {};
    const lo          = p.loanOfficer || {};
    const company     = p.company     || {};

    const root = create({ version: '1.0', encoding: 'UTF-8' })
        .ele('MESSAGE', {
            xmlns: 'http://www.mismo.org/residential/2009/schemas',
            'xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
            MISMOReferenceModelIdentifier: '3.4.032420160128'
        });

    // ── ABOUT_VERSIONS ───────────────────────────────────────────────
    root.ele('ABOUT_VERSIONS')
        .ele('ABOUT_VERSION')
            .ele('CreatedDatetime').txt(new Date().toISOString()).up()
        .up()
    .up();

    const deal = root
        .ele('DEAL_SETS').ele('DEAL_SET').ele('DEALS').ele('DEAL');

    // ══════════════════════════════════════════════════════════════════
    // 1. COLLATERALS  (must come before LOANS and PARTIES per XSD)
    // ══════════════════════════════════════════════════════════════════
    const collateral = deal.ele('COLLATERALS').ele('COLLATERAL', { SequenceNumber: '1' });
    const subjectProperty = collateral.ele('SUBJECT_PROPERTY');

    const addr = subjectProperty.ele('ADDRESS');
    if (property.street) addr.ele('AddressLineText').txt(property.street);
    if (property.city)   addr.ele('CityName').txt(property.city);
    if (property.state)  addr.ele('StateCode').txt(property.state);
    if (property.zip)    addr.ele('PostalCode').txt(property.zip);
    addr.up();

    const propDetail = subjectProperty.ele('PROPERTY_DETAIL');
    propDetail.ele('PropertyUsageType').txt(property.occupancyType || 'PrimaryResidence');
    if (property.propertyType) propDetail.ele('PropertyEstateType').txt(property.propertyType);
    if (property.yearBuilt)    propDetail.ele('PropertyStructureBuiltYear').txt(property.yearBuilt);
    propDetail.up();

    if (property.originalPurchasePrice) {
        subjectProperty.ele('SALES_CONTRACTS').ele('SALES_CONTRACT')
            .ele('SALES_CONTRACT_DETAIL')
                .ele('SalesContractAmount').txt(property.originalPurchasePrice).up()
            .up()
        .up().up();
    }

    subjectProperty.up();
    collateral.up().up();

    // ══════════════════════════════════════════════════════════════════
    // 2. LOANS  (must come after COLLATERALS, before PARTIES per XSD)
    // MISMO 3.4 XSD child order: CLOSING_INFORMATION, LOAN_DETAIL,
    // LOAN_IDENTIFIERS, LOAN_LEVEL_CREDIT, TERMS_OF_LOAN
    // ══════════════════════════════════════════════════════════════════
    const loanElem = deal.ele('LOANS').ele('LOAN', { LoanRoleType: 'SubjectLoan', SequenceNumber: '1' });

    // A. CLOSING_INFORMATION (must come first)
    if (loan.estimatedClosingDate) {
        loanElem.ele('CLOSING_INFORMATION')
            .ele('CLOSING_INFORMATION_DETAIL')
                .ele('ClosingDate').txt(loan.estimatedClosingDate).up()
            .up()
        .up();
    }

    // B. LOAN_DETAIL
    loanElem.ele('LOAN_DETAIL')
        .ele('BorrowerCount').txt('1').up()
        .ele('ApplicationReceivedDate').txt(loan.applicationReceivedDate || new Date().toISOString().split('T')[0]).up()
    .up();

    // C. LOAN_IDENTIFIERS (required per UWM)
    loanElem.ele('LOAN_IDENTIFIERS')
        .ele('LOAN_IDENTIFIER')
            .ele('LOAN_IDENTIFIER_DETAIL')
                .ele('LoanIdentifierType').txt('LenderLoan').up()
            .up()
        .up()
    .up();

    // D. LOAN_LEVEL_CREDIT
    if (loan.creditScore) {
        loanElem.ele('LOAN_LEVEL_CREDIT')
            .ele('LOAN_LEVEL_CREDIT_DETAIL')
                .ele('CreditScoreValue').txt(String(loan.creditScore)).up()
            .up()
        .up();
    }

    // E. TERMS_OF_LOAN (must come last)
    const terms = loanElem.ele('TERMS_OF_LOAN');
    if (loan.baseLoanAmount) terms.ele('BaseLoanAmount').txt(loan.baseLoanAmount);
    terms.ele('LoanPurposeType').txt(loan.purpose || 'Purchase');
    terms.ele('MortgageType').txt(loan.mortgageType || 'Conventional');
    if (loan.noteRatePercent) terms.ele('NoteRatePercent').txt(loan.noteRatePercent);
    terms.up();

    loanElem.up().up();

    // ══════════════════════════════════════════════════════════════════
    // 3. PARTIES  (must come after LOANS per XSD)
    // ══════════════════════════════════════════════════════════════════
    const parties = deal.ele('PARTIES');

    // Party 1: Borrower
    const borrowerParty = parties.ele('PARTY', { SequenceNumber: '1' });

    const individual = borrowerParty.ele('INDIVIDUAL');

    // CONTACT_POINTS must come before NAME per MISMO 3.4 XSD
    const contacts = individual.ele('CONTACT_POINTS');
    if (borrower.email) {
        contacts.ele('CONTACT_POINT')
            .ele('CONTACT_POINT_EMAIL')
                .ele('ContactPointEmailValue').txt(borrower.email).up()
            .up()
        .up();
    }
    if (borrower.phone) {
        contacts.ele('CONTACT_POINT')
            .ele('CONTACT_POINT_TELEPHONE')
                .ele('ContactPointTelephoneValue').txt(borrower.phone).up()
            .up()
        .up();
    }
    contacts.up();

    const name = individual.ele('NAME');
    if (borrower.firstName) name.ele('FirstName').txt(borrower.firstName);
    if (borrower.lastName)  name.ele('LastName').txt(borrower.lastName);
    name.up();

    individual.up();

    const borrowerRoles = borrowerParty.ele('ROLES').ele('ROLE');
    const borrowerDetail = borrowerRoles.ele('BORROWER').ele('BORROWER_DETAIL');
    if (borrower.dob) borrowerDetail.ele('BorrowerBirthDate').txt(borrower.dob);
    borrowerDetail.up().up();
    borrowerRoles.ele('ROLE_DETAIL').ele('PartyRoleType').txt('Borrower').up().up();
    borrowerRoles.up().up();

    if (borrower.ssn) {
        borrowerParty.ele('TAXPAYER_IDENTIFIERS')
            .ele('TAXPAYER_IDENTIFIER')
                .ele('TaxpayerIdentifierType').txt('SocialSecurityNumber').up()
                .ele('TaxpayerIdentifierValue').txt(borrower.ssn).up()
            .up()
        .up();
    }
    borrowerParty.up();

    // Party 2: Loan Originator (LO)
    if (lo.firstName || lo.nmlsId) {
        const loParty = parties.ele('PARTY', { SequenceNumber: '2' });
        const loIndividual = loParty.ele('INDIVIDUAL').ele('NAME');
        if (lo.firstName) loIndividual.ele('FirstName').txt(lo.firstName);
        if (lo.lastName)  loIndividual.ele('LastName').txt(lo.lastName);
        loIndividual.up().up();

        const loRole = loParty.ele('ROLES').ele('ROLE');
        if (lo.nmlsId) {
            loRole.ele('LICENSES').ele('LICENSE')
                .ele('LICENSE_DETAIL')
                    .ele('LicenseIdentifier').txt(lo.nmlsId).up()
                .up()
            .up().up();
        }
        loRole.ele('ROLE_DETAIL').ele('PartyRoleType').txt('LoanOriginator').up().up();
        loRole.up().up();
        loParty.up();
    }

    // Party 3: Loan Origination Company
    if (company.name || company.nmlsId) {
        const coParty = parties.ele('PARTY', { SequenceNumber: '3' });
        const legalEntity = coParty.ele('LEGAL_ENTITY').ele('LEGAL_ENTITY_DETAIL');
        if (company.name) legalEntity.ele('FullName').txt(company.name);
        legalEntity.up().up();

        const coRole = coParty.ele('ROLES').ele('ROLE');
        if (company.nmlsId) {
            coRole.ele('LICENSES').ele('LICENSE')
                .ele('LICENSE_DETAIL')
                    .ele('LicenseIdentifier').txt(company.nmlsId).up()
                .up()
            .up().up();
        }
        coRole.ele('ROLE_DETAIL').ele('PartyRoleType').txt('LoanOriginationCompany').up().up();
        coRole.up().up();
        coParty.up();
    }

    parties.up();

    // Close DEAL > DEALS > DEAL_SET > DEAL_SETS
    deal.up().up().up().up();

    return root.end({ prettyPrint: true });
}

module.exports = { buildMismoLoanXml };
