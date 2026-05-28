'use strict';

const crypto = require('crypto');

/*
===============================================================================
uwmMismoXmlGeneratorLambda.js  (patched — 5 schema fixes)
===============================================================================

Fixes applied to pass UWM schema validation:
1. PropertyOriginalCostAmount moved before PropertyPreviouslyOccupiedIndicator
2. REFINANCE moved before TERMS_OF_LOAN inside LOAN
3. LANGUAGES moved from inside INDIVIDUAL to under PARTY
4. LICENSE_DETAIL: LicenseIdentifier before LicenseIssuingAuthorityName
5. PartyRoleType: LoanOriginatorCompany → LoanOriginationCompany
*/

/* -------------------------------------------------------------------------- */
/* Defaults / configuration                                                   */
/* -------------------------------------------------------------------------- */

const DEFAULT_ALLOWED_ORIGIN = '*';
const DEFAULT_ALLOWED_HEADERS =
  'Content-Type,Authorization,correlationid,correlation-id';
const DEFAULT_ALLOWED_METHODS = 'POST,OPTIONS';
const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024;

const DEFAULT_MISMO_REFERENCE_MODEL_IDENTIFIER = '3.4.032420160128';
const DEFAULT_SCHEMA_LOCATION =
  'http://www.mismo.org/residential/2009/schemas DU_Wrapper_3.4.0_B324.xsd';

const MISMO_NAMESPACE = 'http://www.mismo.org/residential/2009/schemas';
const DU_NAMESPACE = 'http://www.datamodelextension.org/Schema/DU';
const ULAD_NAMESPACE = 'http://www.datamodelextension.org/Schema/ULAD';
const XLINK_NAMESPACE = 'http://www.w3.org/1999/xlink';
const XSI_NAMESPACE = 'http://www.w3.org/2001/XMLSchema-instance';
const UWMC_NAMESPACE = 'http://www.datamodelextension.org/Schema/UWMC';

const LOAN_ORIGINATOR_TYPES = new Set([
  'Broker',
  'Correspondent',
  'Lender',
  'Other'
]);

const CORRESPONDENT_REASON_TYPES = new Set([
  'BranchNotCorrespondent',
  'CorrespondentNotFHAApproved',
  'NotLicensedInPropertyType',
  'TransitioningToCorrespondent',
  'WarehouseLineProductTypeNotAllowed',
  'WarehouseLineMaxedOut'
]);

const PROPERTY_USAGE_TYPES = new Set([
  'PrimaryResidence',
  'SecondHome',
  'Investment'
]);

const REFINANCE_PRIMARY_PURPOSE_TYPES = new Set([
  'AssetAcquisition',
  'Cash',
  'Convenience',
  'DebtConsolidation',
  'Education',
  'HomeImprovement',
  'InterestRateReduction',
  'Medical',
  'MortgageTermReduction',
  'Other',
  'Unspecified'
]);

const MORTGAGE_TYPES = new Set([
  'Conventional',
  'FHA',
  'LocalAgency',
  'Other',
  'PublicAndIndianHousing',
  'StateAgency',
  'USDARuralDevelopment',
  'VA'
]);

const CORRESPONDENT_REASON_ALIAS_MAP = new Map([
  ['branchnotcorrespondent', 'BranchNotCorrespondent'],
  ['correspondentnotfhaapproved', 'CorrespondentNotFHAApproved'],
  ['notlicensedinpropertytype', 'NotLicensedInPropertyType'],
  ['transitioningtocorrespondent', 'TransitioningToCorrespondent'],
  ['warehouselineproducttypenotallowed', 'WarehouseLineProductTypeNotAllowed'],
  ['warehouselinemaxedout', 'WarehouseLineMaxedOut'],
  ['warehouseproducttypenotallowed', 'WarehouseLineProductTypeNotAllowed'],
  ['producttypenotallowed', 'WarehouseLineProductTypeNotAllowed'],
  [
    'thewarehousedoesnotallowthistypeofproduct',
    'WarehouseLineProductTypeNotAllowed'
  ]
]);

/* -------------------------------------------------------------------------- */
/* Response helpers                                                           */
/* -------------------------------------------------------------------------- */

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin':
        process.env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN,
      'Access-Control-Allow-Headers':
        process.env.ALLOWED_HEADERS || DEFAULT_ALLOWED_HEADERS,
      'Access-Control-Allow-Methods':
        process.env.ALLOWED_METHODS || DEFAULT_ALLOWED_METHODS
    },
    body: JSON.stringify(payload, null, 2)
  };
}

function createError(statusCode, message, code, details = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  error.details = details;
  return error;
}

/* -------------------------------------------------------------------------- */
/* Generic utilities                                                          */
/* -------------------------------------------------------------------------- */

function trimString(value) {
  return typeof value === 'string' ? value.trim() : value;
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function digitsOnly(value) {
  return String(value || '').replace(/\D+/g, '');
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value === undefined || value === null) {
      continue;
    }

    if (typeof value === 'string' && value.trim() === '') {
      continue;
    }

    return value;
  }

  return null;
}

function coerceBoolean(value, defaultValue = false) {
  if (
    value === true ||
    value === 'true' ||
    value === 'TRUE' ||
    value === '1' ||
    value === 1
  ) {
    return true;
  }

  if (
    value === false ||
    value === 'false' ||
    value === 'FALSE' ||
    value === '0' ||
    value === 0
  ) {
    return false;
  }

  return defaultValue;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function maskValue(value, visibleTrailing = 4, maskChar = '*') {
  const text = String(value || '');

  if (!text) {
    return null;
  }

  if (text.length <= visibleTrailing) {
    return maskChar.repeat(text.length);
  }

  return `${maskChar.repeat(text.length - visibleTrailing)}${text.slice(-visibleTrailing)}`;
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }

  const lower = String(name).toLowerCase();

  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === lower) {
      return value;
    }
  }

  return undefined;
}

function getCorrelationId(event, request) {
  return (
    getHeader(event?.headers, 'correlationid') ||
    getHeader(event?.headers, 'correlation-id') ||
    request?.correlationId ||
    request?.correlationID ||
    `mismo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
}

function getPath(source, path) {
  if (!source || typeof source !== 'object') {
    return undefined;
  }

  const parts = String(path).split('.');
  let current = source;

  for (const part of parts) {
    if (current == null || typeof current !== 'object') {
      return undefined;
    }
    current = current[part];
  }

  return current;
}

function splitPostalCode(value) {
  const digits = digitsOnly(value);

  if (!digits) {
    return { postalCode: null, plusFourZipCode: null };
  }

  return {
    postalCode: digits.slice(0, 5) || null,
    plusFourZipCode: digits.length > 5 ? digits.slice(5, 9) : null
  };
}

function normalizeSsn(value) {
  const digits = digitsOnly(value);
  return digits || null;
}

function normalizeNmls(value) {
  const digits = digitsOnly(value);
  return digits || null;
}

function normalizeMoney(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const numeric = Number(String(value).replace(/[$,]/g, '').trim());
  return Number.isFinite(numeric) ? numeric.toFixed(2) : null;
}

function normalizeRatePercent(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const numeric = Number(String(value).replace(/[%,]/g, '').trim());
  return Number.isFinite(numeric) ? numeric.toFixed(3) : null;
}

function normalizeFico(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.round(numeric) : null;
}

function normalizeStateCode(value) {
  if (!hasText(value)) {
    return null;
  }

  return String(value).trim().toUpperCase().slice(0, 2);
}

function normalizePostalCode(value) {
  return digitsOnly(value) || null;
}

function normalizeDate(value) {
  if (!value) {
    return null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();

    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return trimmed;
    }

    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString().slice(0, 10);
    }

    return null;
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed.toISOString().slice(0, 10);
}

function isTodayOrFuture(dateText) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateText || ''))) {
    return false;
  }

  const today = new Date();
  const todayText = new Date(Date.UTC(
    today.getUTCFullYear(),
    today.getUTCMonth(),
    today.getUTCDate()
  ))
    .toISOString()
    .slice(0, 10);

  return dateText >= todayText;
}

function collapseLoanPurpose(value) {
  const raw = String(value || '').trim().toLowerCase();

  if (!raw) {
    return null;
  }

  return raw
    .replace(/&/g, ' and ')
    .replace(/[\/_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeLoanPurpose(value) {
  const raw = collapseLoanPurpose(value);

  if (!raw || raw === 'none') {
    return null;
  }

  if (raw.includes('purchase')) {
    return 'Purchase';
  }

  if (
    raw.includes('heloc') ||
    raw === 'refinance' ||
    raw === 'refi' ||
    raw.includes('refin') ||
    raw.includes('cash out') ||
    raw.includes('cashout') ||
    raw.includes('rate and term') ||
    raw.includes('rate term')
  ) {
    return 'Refinance';
  }

  return null;
}

function normalizeRefinancePrimaryPurpose(value, mortgageType = null) {
  const raw = collapseLoanPurpose(value);
  const mortgage = String(mortgageType || '').trim().toLowerCase();

  if (!raw) {
    return null;
  }

  if (raw.includes('rate and term') || raw.includes('rate term')) {
    if (mortgage === 'conventional') {
      return 'InterestRateReduction';
    }
    return 'MortgageTermReduction';
  }

  if (raw.includes('cash out') || raw.includes('cashout')) {
    return 'Cash';
  }

  if (raw.includes('heloc')) {
    return 'Other';
  }

  if (raw.includes('college')) {
    return 'Education';
  }

  if (raw.includes('consolid')) {
    return 'DebtConsolidation';
  }

  if (raw.includes('improvement')) {
    return 'HomeImprovement';
  }

  if (raw.includes('medical')) {
    return 'Medical';
  }

  if (raw.includes('refi') || raw.includes('refinance')) {
    return 'Unspecified';
  }

  return null;
}

function normalizeOccupancyType(value) {
  if (!hasText(value)) {
    return null;
  }

  const raw = String(value).trim().toLowerCase();

  if (raw.includes('primary')) {
    return 'PrimaryResidence';
  }

  if (raw.includes('second') || raw.includes('secondary')) {
    return 'SecondHome';
  }

  if (raw.includes('invest')) {
    return 'Investment';
  }

  return null;
}

function normalizeMortgageType(value) {
  if (!hasText(value)) {
    return 'Conventional';
  }

  const raw = String(value).trim().toLowerCase();

  if (raw.includes('conv')) return 'Conventional';
  if (raw.includes('fha')) return 'FHA';
  if (raw.includes('va')) return 'VA';
  if (raw.includes('usda')) return 'USDARuralDevelopment';
  if (raw.includes('state')) return 'StateAgency';
  if (raw.includes('public')) return 'PublicAndIndianHousing';
  if (raw.includes('local')) return 'LocalAgency';
  if (raw.includes('other')) return 'Other';

  return 'Conventional';
}

function normalizeLoanOriginatorType(value) {
  if (!hasText(value)) {
    return null;
  }

  const raw = String(value).trim().toLowerCase();

  if (raw.includes('broker')) return 'Broker';
  if (raw.includes('correspondent')) return 'Correspondent';
  if (raw.includes('lender')) return 'Lender';
  if (raw.includes('other')) return 'Other';

  return null;
}

function normalizeCorrespondentReasonType(value) {
  if (!hasText(value)) {
    return null;
  }

  const raw = String(value).trim();
  const exact = raw.replace(/\s+/g, '');

  if (CORRESPONDENT_REASON_TYPES.has(raw)) {
    return raw;
  }

  if (CORRESPONDENT_REASON_TYPES.has(exact)) {
    return exact;
  }

  const mapped = CORRESPONDENT_REASON_ALIAS_MAP.get(
    raw.toLowerCase().replace(/[^a-z0-9]/g, '')
  );

  return mapped || null;
}

function parseFullName(value) {
  const text = trimString(value);

  if (!text) {
    return { firstName: null, lastName: null };
  }

  const parts = text.split(/\s+/).filter(Boolean);

  if (parts.length === 1) {
    return {
      firstName: parts[0],
      lastName: null
    };
  }

  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' ')
  };
}

/* -------------------------------------------------------------------------- */
/* Request parsing                                                            */
/* -------------------------------------------------------------------------- */

function parseRequestBody(event) {
  if (event == null) {
    return {};
  }

  if (typeof event.body === 'undefined') {
    return typeof event === 'object' ? event : {};
  }

  let rawBody = event.body;

  if (event.isBase64Encoded) {
    rawBody = Buffer.from(String(rawBody || ''), 'base64').toString('utf8');
  }

  if (typeof rawBody !== 'string') {
    return typeof rawBody === 'object' && rawBody !== null ? rawBody : {};
  }

  if (Buffer.byteLength(rawBody, 'utf8') > DEFAULT_MAX_REQUEST_BYTES) {
    throw createError(
      413,
      'Request body is too large.',
      'REQUEST_TOO_LARGE',
      { maxBytes: DEFAULT_MAX_REQUEST_BYTES }
    );
  }

  const trimmed = rawBody.trim();
  if (!trimmed) {
    return {};
  }

  try {
    return JSON.parse(trimmed);
  } catch (error) {
    throw createError(
      400,
      'Request body must be valid JSON.',
      'INVALID_JSON',
      { parseError: error.message }
    );
  }
}

function normalizeAction(value) {
  const raw = String(value || 'buildxml').trim().toLowerCase();

  if (['buildxml', 'build', 'xml'].includes(raw)) return 'buildxml';
  if (['validate', 'validation'].includes(raw)) return 'validate';
  if (['selftest', 'self-test', 'test', 'tests'].includes(raw)) return 'selftest';

  return 'buildxml';
}

function buildRequestContext(event) {
  const request = parseRequestBody(event);
  const payload =
    request && typeof request.payload === 'object' && request.payload !== null
      ? request.payload
      : request;

  return {
    request,
    payload
  };
}

/* -------------------------------------------------------------------------- */
/* Config                                                                     */
/* -------------------------------------------------------------------------- */

function buildConfig() {
  return {
    strictValidation: coerceBoolean(process.env.STRICT_VALIDATION, true),
    uwmEnv: trimString(process.env.UWM_ENV) || 'stage',
    mismoReferenceModelIdentifier:
      trimString(process.env.MISMO_REFERENCE_MODEL_IDENTIFIER) ||
      DEFAULT_MISMO_REFERENCE_MODEL_IDENTIFIER,
    schemaLocation:
      trimString(process.env.MISMO_SCHEMA_LOCATION) || DEFAULT_SCHEMA_LOCATION,
    defaults: {
      loanOriginatorFirstName:
        trimString(process.env.DEFAULT_LOAN_ORIGINATOR_FIRST_NAME) || null,
      loanOriginatorLastName:
        trimString(process.env.DEFAULT_LOAN_ORIGINATOR_LAST_NAME) || null,
      loanOriginatorNmls:
        normalizeNmls(process.env.DEFAULT_LOAN_ORIGINATOR_NMLS),
      loanOriginatorCompanyName:
        trimString(process.env.DEFAULT_LOAN_ORIGINATOR_COMPANY_NAME) || null,
      loanOriginatorCompanyNmls:
        normalizeNmls(process.env.DEFAULT_LOAN_ORIGINATOR_COMPANY_NMLS),
      loanOriginatorType:
        normalizeLoanOriginatorType(process.env.DEFAULT_LOAN_ORIGINATOR_TYPE) ||
        'Correspondent',
      losName: trimString(process.env.DEFAULT_LOS_NAME) || 'Salesforce',
      losVendorIdentifier:
        trimString(process.env.DEFAULT_LOS_VENDOR_IDENTIFIER) || 'SALESFORCE',
      losVersionIdentifier:
        trimString(process.env.DEFAULT_LOS_VERSION_IDENTIFIER) || '1.0.0',
      applicationTakenMethodType:
        trimString(process.env.DEFAULT_APPLICATION_TAKEN_METHOD_TYPE) ||
        'Internet',
      propertyUsageType:
        normalizeOccupancyType(process.env.DEFAULT_PROPERTY_USAGE_TYPE) ||
        'PrimaryResidence',
      attachmentType: trimString(process.env.DEFAULT_ATTACHMENT_TYPE) || 'Detached',
      constructionMethodType:
        trimString(process.env.DEFAULT_CONSTRUCTION_METHOD_TYPE) || 'SiteBuilt',
      propertyEstateType:
        trimString(process.env.DEFAULT_PROPERTY_ESTATE_TYPE) || 'FeeSimple',
      countryCode: trimString(process.env.DEFAULT_COUNTRY_CODE) || 'US',
      countyName: trimString(process.env.DEFAULT_COUNTY_NAME) || null,
      financedUnitCount:
        Number(process.env.DEFAULT_FINANCED_UNIT_COUNT || 1) > 0
          ? String(Math.trunc(Number(process.env.DEFAULT_FINANCED_UNIT_COUNT || 1)))
          : '1',
      amortizationType:
        trimString(process.env.DEFAULT_AMORTIZATION_TYPE) || 'Fixed',
      amortizationMonths:
        Number(process.env.DEFAULT_AMORTIZATION_MONTHS || 360) > 0
          ? String(Math.trunc(Number(process.env.DEFAULT_AMORTIZATION_MONTHS || 360)))
          : '360',
      maritalStatusType:
        trimString(process.env.DEFAULT_MARITAL_STATUS_TYPE) || 'Unmarried'
    }
  };
}

/* -------------------------------------------------------------------------- */
/* Field resolution                                                           */
/* -------------------------------------------------------------------------- */

function resolveField(sources, candidatePaths, normalizer, options = {}) {
  const fallback = Object.prototype.hasOwnProperty.call(options, 'fallback')
    ? options.fallback
    : null;

  for (const path of candidatePaths) {
    for (const source of sources) {
      const rawValue = getPath(source.value, path);

      if (rawValue === undefined || rawValue === null || rawValue === '') {
        continue;
      }

      const normalizedValue = normalizer ? normalizer(rawValue) : rawValue;

      if (normalizedValue === null || normalizedValue === undefined || normalizedValue === '') {
        continue;
      }

      return {
        value: normalizedValue,
        rawValue,
        sourcePath: `${source.label}.${path}`
      };
    }
  }

  return {
    value: fallback,
    rawValue: fallback,
    sourcePath: fallback !== null && fallback !== undefined ? 'config.default' : null
  };
}

function normalizeImportContext(request, payload, config) {
  const topLevelLoanOriginatorType = firstNonEmpty(
    request?.loanOriginatorType,
    request?.LoanOriginatorType
  );

  const payloadLoanOriginatorType = firstNonEmpty(
    payload?.loanOriginatorType,
    payload?.LoanOriginatorType,
    payload?.loan?.loanOriginatorType,
    payload?.loan?.LoanOriginatorType,
    payload?.import?.loanOriginatorType
  );

  const topLevelCorrespondentReason = firstNonEmpty(
    request?.correspondentReason,
    request?.CorrespondentReason,
    request?.correspondentReasonType,
    request?.CorrespondentReasonType
  );

  const payloadCorrespondentReason = firstNonEmpty(
    payload?.correspondentReason,
    payload?.CorrespondentReason,
    payload?.correspondentReasonType,
    payload?.CorrespondentReasonType,
    payload?.loan?.correspondentReason,
    payload?.loan?.correspondentReasonType,
    payload?.import?.correspondentReason,
    payload?.import?.correspondentReasonType
  );

  const rawPurposeSelection = firstNonEmpty(
    payload?.loan?.sourceLoanPurposeSelection,
    payload?.loan?.rawLoanPurposeSelection,
    payload?.sourceLoanPurposeSelection,
    payload?.rawLoanPurposeSelection,
    payload?.Loan_Req_Type__c,
    payload?.LoanPurpose__c,
    payload?.Loan_Purpose__c,
    payload?.Purpose__c,
    payload?.loan?.purpose
  );

  const explicitHelocFlag = coerceBoolean(
    firstNonEmpty(
      payload?.loan?.isHelocSelection,
      payload?.isHelocSelection,
      request?.isHelocSelection
    ),
    false
  );

  const inferredHeloc = collapseLoanPurpose(rawPurposeSelection || '')?.includes('heloc') || false;
  const isHelocSelection = explicitHelocFlag || inferredHeloc;

  let correspondentReasonType =
    normalizeCorrespondentReasonType(topLevelCorrespondentReason) ||
    normalizeCorrespondentReasonType(payloadCorrespondentReason) ||
    (isHelocSelection ? 'WarehouseLineProductTypeNotAllowed' : null);

  const loanOriginatorType =
    normalizeLoanOriginatorType(topLevelLoanOriginatorType) ||
    normalizeLoanOriginatorType(payloadLoanOriginatorType) ||
    (correspondentReasonType ? 'Broker' : null) ||
    (isHelocSelection ? 'Broker' : null) ||
    config.defaults.loanOriginatorType;

  // correspondentReason is required for Correspondent (validateNormalizedLoan enforces this)
  // and allowed for Broker per UWM V3 (Broker+WarehouseLineProductTypeNotAllowed = HELOC).
  // Only null it for Lender/Other where the field has no semantic meaning.
  if (loanOriginatorType !== 'Broker' && loanOriginatorType !== 'Correspondent') {
    correspondentReasonType = null;
  }

  return {
    loanOriginatorType,
    correspondentReasonType,
    isHelocSelection
  };
}

function normalizeSalesforceLead1003(payload, request, config) {
  const sources = [
    { label: 'payload', value: payload || {} },
    { label: 'request', value: request || {} }
  ];

  const fallbackLoanOfficerName = resolveField(
    sources,
    [
      'loanOfficer.name',
      'loanOfficer.fullName',
      'loanOfficerName',
      'LoanOfficerName__c',
      'Loan_Officer_Name__c',
      'MLO_Name__c'
    ],
    (value) => trimString(value)
  );

  const parsedFallbackLoanOfficerName = parseFullName(fallbackLoanOfficerName.value);

  const borrowerFirstName = resolveField(sources, ['borrower.firstName', 'borrowerFirstName', 'BorrowerFirstName__c', 'Borrower_First_Name__c', 'ApplicantFirstName__c', 'Applicant_First_Name__c', 'PrimaryBorrowerFirstName__c', 'Primary_Borrower_First_Name__c', 'App_FName__c', 'FirstName', 'firstName'], (v) => trimString(v));
  const borrowerLastName = resolveField(sources, ['borrower.lastName', 'borrowerLastName', 'BorrowerLastName__c', 'Borrower_Last_Name__c', 'ApplicantLastName__c', 'Applicant_Last_Name__c', 'PrimaryBorrowerLastName__c', 'Primary_Borrower_Last_Name__c', 'App_LName__c', 'LastName', 'lastName'], (v) => trimString(v));
  const borrowerSsn = resolveField(sources, ['borrower.ssn', 'borrowerSsn', 'BorrowerSSN__c', 'Borrower_SSN__c', 'SSN__c', 'SocialSecurityNumber__c', 'Social_Security_Number__c', 'BorrowerTaxpayerIdentifier__c', 'Borrower_Taxpayer_Identifier__c', 'App_Social_Security__c', 'ssn'], normalizeSsn);
  const borrowerDob = resolveField(sources, ['borrower.dob', 'borrower.dateOfBirth', 'BorrowerDOB__c', 'Borrower_DOB__c', 'BorrowerDateOfBirth__c', 'Borrower_Date_Of_Birth__c', 'App_Date_Of_Birth__c', 'DOB__c'], normalizeDate);
  const borrowerEmail = resolveField(sources, ['borrower.email', 'borrower.emailAddress', 'BorrowerEmail__c', 'Borrower_Email__c', 'App_Email_Address__c', 'Email'], (v) => trimString(v));
  const borrowerPhone = resolveField(sources, ['borrower.phone', 'borrower.phoneNumber', 'BorrowerPhone__c', 'Borrower_Phone__c', 'App_Phone_Number__c', 'Phone'], digitsOnly);

  const loanOriginatorFirstName = resolveField(sources, ['loanOfficer.firstName', 'loanOfficerFirstName', 'LoanOfficerFirstName__c', 'Loan_Officer_First_Name__c', 'MLOFirstName__c', 'MLO_First_Name__c'], (v) => trimString(v), { fallback: parsedFallbackLoanOfficerName.firstName || config.defaults.loanOriginatorFirstName });
  const loanOriginatorLastName = resolveField(sources, ['loanOfficer.lastName', 'loanOfficerLastName', 'LoanOfficerLastName__c', 'Loan_Officer_Last_Name__c', 'MLOLastName__c', 'MLO_Last_Name__c'], (v) => trimString(v), { fallback: parsedFallbackLoanOfficerName.lastName || config.defaults.loanOriginatorLastName });
  const loanOriginatorNmls = resolveField(sources, ['loanOfficer.nmlsId', 'loanOfficer.nmls', 'loanOfficerNmls', 'LoanOfficerNMLS__c', 'Loan_Officer_NMLS__c', 'MLO_NMLS__c', 'LoanOfficerLicenseNumber__c', 'Loan_Officer_License_Number__c', 'NMLS__c'], normalizeNmls, { fallback: config.defaults.loanOriginatorNmls });
  const companyName = resolveField(sources, ['company.name', 'companyName', 'CompanyName__c', 'Company_Name__c', 'BrokerCompanyName__c', 'Broker_Company_Name__c', 'BrokerName__c', 'Broker_Name__c'], (v) => trimString(v), { fallback: config.defaults.loanOriginatorCompanyName });
  const companyNmls = resolveField(sources, ['company.nmlsId', 'company.nmls', 'companyNmls', 'CompanyNMLS__c', 'Company_NMLS__c', 'BrokerCompanyNMLS__c', 'Broker_Company_NMLS__c', 'CompanyNmls__c'], normalizeNmls, { fallback: config.defaults.loanOriginatorCompanyNmls });

  const subjectStreet = resolveField(sources, ['property.street', 'property.address1', 'subjectProperty.address1', 'subjectProperty.street', 'SubjectPropertyStreet__c', 'Subject_Property_Street__c', 'PropertyStreet__c', 'Property_Street__c', 'Subject_Street_Address__c', 'AddressStreet__c', 'Street', 'street'], (v) => trimString(v));
  const subjectCity = resolveField(sources, ['property.city', 'subjectProperty.city', 'SubjectPropertyCity__c', 'Subject_Property_City__c', 'PropertyCity__c', 'Property_City__c', 'Subject_City__c', 'City', 'city'], (v) => trimString(v));
  const subjectState = resolveField(sources, ['property.state', 'subjectProperty.state', 'SubjectPropertyState__c', 'Subject_Property_State__c', 'PropertyState__c', 'Property_State__c', 'State__c', 'State', 'state'], normalizeStateCode);
  const subjectPostalCode = resolveField(sources, ['property.zip', 'property.postalCode', 'subjectProperty.zip', 'subjectProperty.postalCode', 'SubjectPropertyPostalCode__c', 'Subject_Property_Postal_Code__c', 'PropertyPostalCode__c', 'Property_Postal_Code__c', 'postal_code__c', 'Zip', 'zip', 'PostalCode', 'postalCode'], normalizePostalCode);
  const occupancyType = resolveField(sources, ['property.occupancyType', 'subjectProperty.occupancyType', 'Occupancy_Type__c', 'OccupancyType__c', 'Subject_Property_Occupancy__c'], normalizeOccupancyType, { fallback: config.defaults.propertyUsageType });
  const mortgageType = resolveField(sources, ['loan.mortgageType', 'loan.loanType', 'MortgageType__c', 'Mortgage_Type__c', 'LoanType__c', 'Loan_Type__c'], normalizeMortgageType, { fallback: 'Conventional' });
  const rawLoanPurpose = resolveField(sources, ['loan.sourceLoanPurposeSelection', 'loan.rawLoanPurposeSelection', 'sourceLoanPurposeSelection', 'rawLoanPurposeSelection', 'Loan_Req_Type__c', 'LoanPurposeType__c', 'Loan_Purpose_Type__c', 'LoanPurpose__c', 'Loan_Purpose__c', 'Purpose__c', 'Purpose', 'MortgagePurpose__c', 'Mortgage_Purpose__c', 'loanPurpose', 'purpose', 'loan.purpose'], (v) => trimString(v));
  const loanFico = resolveField(sources, ['loan.creditScore', 'creditScore', 'fico', 'loan.fico', 'LoanFICO__c', 'Loan_FICO__c', 'FICO__c', 'Credit_Score__c', 'CreditScore__c', 'Credit_Score', 'App_Credit_Score__c', 'MiddleFico__c', 'Middle_Fico__c', 'MiddleCreditScore__c', 'Middle_Credit_Score__c', 'RepresentativeCreditScore__c', 'Representative_Credit_Score__c', 'MedianCreditScore__c', 'Median_Credit_Score__c'], normalizeFico);
  const loanEstimatedClosingDate = resolveField(sources, ['loan.estimatedClosingDate', 'estimatedClosingDate', 'closingDate', 'LoanEstimatedClosingDate__c', 'Loan_Estimated_Closing_Date__c', 'EstimatedClosingDate__c', 'Estimated_Closing_Date__c', 'EstimatedCloseDate__c', 'Estimated_Close_Date__c', 'CloseDate__c', 'LoanMustCloseByDate__c', 'MustCloseByDate__c'], normalizeDate);
  const applicationReceivedDate = resolveField(sources, ['loan.applicationReceivedDate', 'applicationReceivedDate', 'ApplicationReceivedDate__c', 'Application_Received_Date__c', 'AppReceivedDate__c', 'App_Received_Date__c', 'CreatedDate', 'createdDate'], normalizeDate);
  const baseLoanAmount = resolveField(sources, ['loan.baseLoanAmount', 'loan.loanAmount', 'BaseLoanAmount__c', 'Base_Loan_Amount__c', 'LoanAmount__c', 'Loan_Amount__c'], normalizeMoney);
  const noteAmount = resolveField(sources, ['loan.noteAmount', 'NoteAmount__c', 'Note_Amount__c'], normalizeMoney, { fallback: baseLoanAmount.value });
  const noteRatePercent = resolveField(sources, ['loan.noteRatePercent', 'loan.interestRate', 'NoteRatePercent__c', 'Note_Rate_Percent__c', 'InterestRate__c', 'Interest_Rate__c'], normalizeRatePercent);
  const propertyOriginalCostAmount = resolveField(sources, ['property.originalPurchasePrice', 'property.purchasePrice', 'subjectProperty.originalPurchasePrice', 'subjectProperty.purchasePrice', 'OriginalPurchasePrice__c', 'Original_Purchase_Price__c', 'PurchasePrice__c', 'Purchase_Price__c', 'SalesPrice__c', 'Sales_Price__c'], normalizeMoney);
  const propertyEstimatedValueAmount = resolveField(sources, ['property.estimatedValue', 'property.appraisedValue', 'subjectProperty.estimatedValue', 'subjectProperty.appraisedValue', 'EstimatedValue__c', 'Estimated_Value__c', 'AppraisedValue__c', 'Appraised_Value__c'], normalizeMoney);
  const subjectCounty = resolveField(sources, ['property.county', 'subjectProperty.county', 'County__c', 'PropertyCounty__c', 'SubjectPropertyCounty__c'], (v) => trimString(v), { fallback: config.defaults.countyName });
  const currentResidenceStreet = resolveField(sources, ['borrower.currentResidence.street', 'borrower.currentAddress.street', 'CurrentResidenceStreet__c', 'Current_Address_Street__c'], (v) => trimString(v));
  const currentResidenceCity = resolveField(sources, ['borrower.currentResidence.city', 'borrower.currentAddress.city', 'CurrentResidenceCity__c', 'Current_Address_City__c'], (v) => trimString(v));
  const currentResidenceState = resolveField(sources, ['borrower.currentResidence.state', 'borrower.currentAddress.state', 'CurrentResidenceState__c', 'Current_Address_State__c'], normalizeStateCode);
  const currentResidenceZip = resolveField(sources, ['borrower.currentResidence.zip', 'borrower.currentAddress.zip', 'CurrentResidenceZip__c', 'Current_Address_Zip__c'], normalizePostalCode);
  const currentResidenceMonths = resolveField(sources, ['borrower.currentResidence.months', 'borrower.currentAddress.months', 'CurrentResidenceMonths__c', 'Current_Address_Months__c'], (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? String(Math.trunc(n)) : null; }, { fallback: '36' });

  const postalSplit = splitPostalCode(subjectPostalCode.value);
  const currentResidencePostalSplit = splitPostalCode(currentResidenceZip.value);
  const importContext = normalizeImportContext(request, payload, config);

  return {
    borrower: {
      firstName: borrowerFirstName.value,
      lastName: borrowerLastName.value,
      ssn: borrowerSsn.value,
      dob: borrowerDob.value,
      email: borrowerEmail.value,
      phone: borrowerPhone.value,
      currentResidence: {
        street: currentResidenceStreet.value,
        city: currentResidenceCity.value,
        state: currentResidenceState.value,
        postalCode: currentResidencePostalSplit.postalCode,
        plusFourZipCode: currentResidencePostalSplit.plusFourZipCode,
        months: currentResidenceMonths.value
      }
    },
    loanOriginator: {
      firstName: loanOriginatorFirstName.value,
      lastName: loanOriginatorLastName.value,
      nmls: loanOriginatorNmls.value
    },
    loanOriginatorCompany: {
      name: companyName.value,
      nmls: companyNmls.value
    },
    subjectProperty: {
      addressLineText: subjectStreet.value,
      cityName: subjectCity.value,
      stateCode: subjectState.value,
      postalCode: postalSplit.postalCode,
      plusFourZipCode: postalSplit.plusFourZipCode,
      countyName: subjectCounty.value,
      countryCode: config.defaults.countryCode,
      propertyUsageType: occupancyType.value,
      propertyOriginalCostAmount: propertyOriginalCostAmount.value,
      propertyEstimatedValueAmount: propertyEstimatedValueAmount.value,
      salesContractAmount: propertyOriginalCostAmount.value,
      attachmentType: config.defaults.attachmentType,
      constructionMethodType: config.defaults.constructionMethodType,
      propertyEstateType: config.defaults.propertyEstateType,
      financedUnitCount: config.defaults.financedUnitCount
    },
    loan: {
      rawLoanPurposeSelection: rawLoanPurpose.value,
      loanPurposeType: normalizeLoanPurpose(rawLoanPurpose.value),
      refinancePrimaryPurposeType: normalizeRefinancePrimaryPurpose(rawLoanPurpose.value, mortgageType.value),
      fico: loanFico.value,
      loanEstimatedClosingDate: loanEstimatedClosingDate.value,
      applicationReceivedDate: applicationReceivedDate.value,
      applicationTakenMethodType: config.defaults.applicationTakenMethodType,
      mortgageType: mortgageType.value,
      baseLoanAmount: baseLoanAmount.value,
      noteAmount: noteAmount.value,
      noteRatePercent: noteRatePercent.value,
      amortizationType: config.defaults.amortizationType,
      amortizationMonths: config.defaults.amortizationMonths,
      lienPriorityType: 'FirstLien',
      loanIdentifier: null,
      loanOriginationSystemName: config.defaults.losName,
      loanOriginationSystemVendorIdentifier: config.defaults.losVendorIdentifier,
      loanOriginationSystemVersionIdentifier: config.defaults.losVersionIdentifier,
      loanOriginationSystemLoanIdentifier: null
    },
    importContext,
    diagnostics: {
      fieldSources: {
        borrowerFirstName, borrowerLastName,
        borrowerSsn: { value: borrowerSsn.value, rawValue: borrowerSsn.rawValue ? maskValue(digitsOnly(borrowerSsn.rawValue), 4) : null, sourcePath: borrowerSsn.sourcePath },
        borrowerDob, borrowerEmail, borrowerPhone,
        loanOriginatorFirstName, loanOriginatorLastName, loanOriginatorNmls,
        companyName, companyNmls,
        subjectStreet, subjectCity, subjectState, subjectPostalCode, occupancyType,
        rawLoanPurpose, loanFico, loanEstimatedClosingDate, applicationReceivedDate,
        mortgageType, baseLoanAmount, noteAmount, noteRatePercent,
        propertyOriginalCostAmount, propertyEstimatedValueAmount, subjectCounty,
        currentResidenceStreet, currentResidenceCity, currentResidenceState,
        currentResidenceZip, currentResidenceMonths, fallbackLoanOfficerName
      }
    }
  };
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

function validateNormalizedLoan(normalized) {
  const errors = [];
  const warnings = [];

  const requiredChecks = [
    ['borrower.firstName', normalized.borrower.firstName],
    ['borrower.lastName', normalized.borrower.lastName],
    ['borrower.ssn', normalized.borrower.ssn],
    ['loanOriginator.firstName', normalized.loanOriginator.firstName],
    ['loanOriginator.lastName', normalized.loanOriginator.lastName],
    ['loanOriginator.nmls', normalized.loanOriginator.nmls],
    ['loanOriginatorCompany.name', normalized.loanOriginatorCompany.name],
    ['loanOriginatorCompany.nmls', normalized.loanOriginatorCompany.nmls],
    ['subjectProperty.addressLineText', normalized.subjectProperty.addressLineText],
    ['subjectProperty.cityName', normalized.subjectProperty.cityName],
    ['subjectProperty.stateCode', normalized.subjectProperty.stateCode],
    ['subjectProperty.postalCode', normalized.subjectProperty.postalCode],
    ['loan.loanPurposeType', normalized.loan.loanPurposeType],
    ['loan.fico', normalized.loan.fico],
    ['loan.loanEstimatedClosingDate', normalized.loan.loanEstimatedClosingDate],
    ['importContext.loanOriginatorType', normalized.importContext.loanOriginatorType]
  ];

  for (const [field, value] of requiredChecks) {
    if (value === null || value === undefined || value === '') {
      errors.push({ field, code: 'MISSING_REQUIRED_FIELD', message: `${field} is required.` });
    }
  }

  if (normalized.loan.loanPurposeType && !['Purchase', 'Refinance'].includes(normalized.loan.loanPurposeType)) {
    errors.push({ field: 'loan.loanPurposeType', code: 'INVALID_LOAN_PURPOSE', message: 'Loan purpose must normalize to Purchase or Refinance.' });
  }
  if (normalized.loan.fico !== null && (normalized.loan.fico < 300 || normalized.loan.fico > 850)) {
    errors.push({ field: 'loan.fico', code: 'INVALID_FICO_RANGE', message: 'FICO must be between 300 and 850.' });
  }
  if (normalized.borrower.ssn && normalized.borrower.ssn.length !== 9) {
    errors.push({ field: 'borrower.ssn', code: 'INVALID_SSN', message: 'Borrower SSN must normalize to 9 digits.' });
  }
  if (normalized.subjectProperty.stateCode && !/^[A-Z]{2}$/.test(normalized.subjectProperty.stateCode)) {
    errors.push({ field: 'subjectProperty.stateCode', code: 'INVALID_STATE_CODE', message: 'Subject property state must be a 2-letter code.' });
  }
  if (normalized.subjectProperty.postalCode && !/^\d{5}$/.test(normalized.subjectProperty.postalCode)) {
    errors.push({ field: 'subjectProperty.postalCode', code: 'INVALID_POSTAL_CODE', message: 'Subject property ZIP must normalize to 5 digits.' });
  }
  if (normalized.subjectProperty.plusFourZipCode && !/^\d{4}$/.test(normalized.subjectProperty.plusFourZipCode)) {
    errors.push({ field: 'subjectProperty.plusFourZipCode', code: 'INVALID_PLUS_FOUR_ZIP_CODE', message: 'PlusFourZipCode must normalize to 4 digits when present.' });
  }
  if (normalized.loanOriginator.nmls && !/^\d{1,100}$/.test(normalized.loanOriginator.nmls)) {
    errors.push({ field: 'loanOriginator.nmls', code: 'INVALID_LOAN_ORIGINATOR_NMLS', message: 'Loan originator NMLS must contain digits only.' });
  }
  if (normalized.loanOriginatorCompany.nmls && !/^\d{1,100}$/.test(normalized.loanOriginatorCompany.nmls)) {
    errors.push({ field: 'loanOriginatorCompany.nmls', code: 'INVALID_LOAN_ORIGINATOR_COMPANY_NMLS', message: 'Loan origination company NMLS must contain digits only.' });
  }
  if (normalized.loan.loanEstimatedClosingDate && !isTodayOrFuture(normalized.loan.loanEstimatedClosingDate)) {
    errors.push({ field: 'loan.loanEstimatedClosingDate', code: 'INVALID_CLOSING_DATE', message: 'LoanEstimatedClosingDate must be today or later.' });
  }
  if (normalized.importContext.loanOriginatorType && !LOAN_ORIGINATOR_TYPES.has(normalized.importContext.loanOriginatorType)) {
    errors.push({ field: 'importContext.loanOriginatorType', code: 'INVALID_LOAN_ORIGINATOR_TYPE', message: 'LoanOriginatorType must be Broker, Correspondent, Lender, or Other.' });
  }
  if (normalized.importContext.correspondentReasonType && !CORRESPONDENT_REASON_TYPES.has(normalized.importContext.correspondentReasonType)) {
    errors.push({ field: 'importContext.correspondentReasonType', code: 'INVALID_CORRESPONDENT_REASON_TYPE', message: 'CorrespondentReasonType must be a supported UWM enum.' });
  }
  if (normalized.importContext.loanOriginatorType === 'Correspondent' && !normalized.importContext.correspondentReasonType) {
    errors.push({ field: 'importContext.correspondentReasonType', code: 'CORRESPONDENT_REASON_REQUIRED', message: 'CorrespondentReasonType is required when LoanOriginatorType is Correspondent.' });
  }
  if (normalized.loan.loanPurposeType === 'Refinance' && !normalized.subjectProperty.propertyOriginalCostAmount) {
    errors.push({ field: 'subjectProperty.propertyOriginalCostAmount', code: 'REFINANCE_REQUIRES_PROPERTY_ORIGINAL_COST_AMOUNT', message: 'PropertyOriginalCostAmount is required when LoanPurposeType is Refinance.' });
  }

  if (normalized.subjectProperty.propertyUsageType && !PROPERTY_USAGE_TYPES.has(normalized.subjectProperty.propertyUsageType)) {
    warnings.push({ field: 'subjectProperty.propertyUsageType', code: 'UNKNOWN_PROPERTY_USAGE_TYPE', message: 'PropertyUsageType could not be normalized and will be omitted.' });
  }
  if (normalized.loan.refinancePrimaryPurposeType && !REFINANCE_PRIMARY_PURPOSE_TYPES.has(normalized.loan.refinancePrimaryPurposeType)) {
    warnings.push({ field: 'loan.refinancePrimaryPurposeType', code: 'UNKNOWN_REFINANCE_PRIMARY_PURPOSE_TYPE', message: 'RefinancePrimaryPurposeType is not in the supported enum set and will be omitted.' });
  }
  if (normalized.loan.mortgageType && !MORTGAGE_TYPES.has(normalized.loan.mortgageType)) {
    warnings.push({ field: 'loan.mortgageType', code: 'UNKNOWN_MORTGAGE_TYPE', message: 'MortgageType is not recognized and will default to Conventional.' });
  }
  if (!normalized.loan.applicationReceivedDate) {
    warnings.push({ field: 'loan.applicationReceivedDate', code: 'MISSING_APPLICATION_RECEIVED_DATE', message: 'ApplicationReceivedDate is not present and will be omitted from LOAN_DETAIL.' });
  }

  return { isValid: errors.length === 0, errorCount: errors.length, warningCount: warnings.length, errors, warnings };
}

function maskNormalized(normalized) {
  return {
    borrower: {
      firstName: normalized.borrower.firstName,
      lastName: normalized.borrower.lastName,
      ssn: normalized.borrower.ssn ? maskValue(normalized.borrower.ssn, 4) : null,
      dob: normalized.borrower.dob,
      email: normalized.borrower.email,
      phone: normalized.borrower.phone ? maskValue(normalized.borrower.phone, 4) : null
    },
    loanOriginator: normalized.loanOriginator,
    loanOriginatorCompany: normalized.loanOriginatorCompany,
    subjectProperty: normalized.subjectProperty,
    loan: normalized.loan,
    importContext: normalized.importContext,
    diagnostics: normalized.diagnostics ? {
      fieldSources: Object.fromEntries(
        Object.entries(normalized.diagnostics.fieldSources || {}).map(([key, value]) => {
          if (!value || typeof value !== 'object') return [key, value];
          return [key, {
            sourcePath: value.sourcePath || null,
            rawValue: key.toLowerCase().includes('ssn') && value.rawValue ? maskValue(digitsOnly(value.rawValue), 4) : value.rawValue ?? null,
            normalizedValue: key.toLowerCase().includes('phone') && value.value ? maskValue(digitsOnly(value.value), 4) : value.value ?? null
          }];
        })
      )
    } : undefined
  };
}

/* -------------------------------------------------------------------------- */
/* XML builders                                                               */
/* -------------------------------------------------------------------------- */

function joinXml(lines) {
  return lines.filter(Boolean).join('\n');
}

function buildAddressXml(indent, address) {
  return joinXml([
    `${indent}<ADDRESS>`,
    address.addressLineText ? `${indent}  <AddressLineText>${xmlEscape(address.addressLineText)}</AddressLineText>` : null,
    address.cityName ? `${indent}  <CityName>${xmlEscape(address.cityName)}</CityName>` : null,
    address.countryCode ? `${indent}  <CountryCode>${xmlEscape(address.countryCode)}</CountryCode>` : null,
    address.countyName ? `${indent}  <CountyName>${xmlEscape(address.countyName)}</CountyName>` : null,
    address.plusFourZipCode ? `${indent}  <PlusFourZipCode>${xmlEscape(address.plusFourZipCode)}</PlusFourZipCode>` : null,
    address.postalCode ? `${indent}  <PostalCode>${xmlEscape(address.postalCode)}</PostalCode>` : null,
    address.stateCode ? `${indent}  <StateCode>${xmlEscape(address.stateCode)}</StateCode>` : null,
    address.addressType ? `${indent}  <AddressType>${xmlEscape(address.addressType)}</AddressType>` : null,
    `${indent}</ADDRESS>`
  ]);
}

/* FIX 1: PropertyOriginalCostAmount moved before PropertyPreviouslyOccupiedIndicator */
function buildSubjectPropertyXml(normalized) {
  const addressXml = buildAddressXml('                ', {
    addressLineText: normalized.subjectProperty.addressLineText,
    cityName: normalized.subjectProperty.cityName,
    countryCode: normalized.subjectProperty.countryCode || 'US',
    countyName: normalized.subjectProperty.countyName,
    postalCode: normalized.subjectProperty.postalCode,
    plusFourZipCode: normalized.subjectProperty.plusFourZipCode,
    stateCode: normalized.subjectProperty.stateCode
  });

  const propertyDetailXml = joinXml([
    '                <PROPERTY_DETAIL>',
    normalized.subjectProperty.attachmentType
      ? `                  <AttachmentType>${xmlEscape(normalized.subjectProperty.attachmentType)}</AttachmentType>` : null,
    normalized.subjectProperty.constructionMethodType
      ? `                  <ConstructionMethodType>${xmlEscape(normalized.subjectProperty.constructionMethodType)}</ConstructionMethodType>` : null,
    normalized.subjectProperty.financedUnitCount
      ? `                  <FinancedUnitCount>${xmlEscape(normalized.subjectProperty.financedUnitCount)}</FinancedUnitCount>` : null,
    normalized.subjectProperty.propertyEstateType
      ? `                  <PropertyEstateType>${xmlEscape(normalized.subjectProperty.propertyEstateType)}</PropertyEstateType>` : null,
    normalized.subjectProperty.propertyEstimatedValueAmount
      ? `                  <PropertyEstimatedValueAmount>${xmlEscape(normalized.subjectProperty.propertyEstimatedValueAmount)}</PropertyEstimatedValueAmount>` : null,
    '                  <PropertyExistingCleanEnergyLienIndicator>false</PropertyExistingCleanEnergyLienIndicator>',
    '                  <PropertyInProjectIndicator>false</PropertyInProjectIndicator>',
    '                  <PropertyMixedUsageIndicator>false</PropertyMixedUsageIndicator>',
    /* FIX 1: PropertyOriginalCostAmount BEFORE PropertyPreviouslyOccupiedIndicator */
    normalized.loan.loanPurposeType === 'Refinance' && normalized.subjectProperty.propertyOriginalCostAmount
      ? `                  <PropertyOriginalCostAmount>${xmlEscape(normalized.subjectProperty.propertyOriginalCostAmount)}</PropertyOriginalCostAmount>` : null,
    '                  <PropertyPreviouslyOccupiedIndicator>false</PropertyPreviouslyOccupiedIndicator>',
    normalized.subjectProperty.propertyUsageType
      ? `                  <PropertyUsageType>${xmlEscape(normalized.subjectProperty.propertyUsageType)}</PropertyUsageType>` : null,
    '                  <PUDIndicator>false</PUDIndicator>',
    '                </PROPERTY_DETAIL>'
  ]);

  const valuationXml = normalized.subjectProperty.propertyEstimatedValueAmount
    ? joinXml([
        '                <PROPERTY_VALUATIONS>',
        '                  <PROPERTY_VALUATION>',
        '                    <PROPERTY_VALUATION_DETAIL>',
        `                      <PropertyValuationAmount>${xmlEscape(normalized.subjectProperty.propertyEstimatedValueAmount)}</PropertyValuationAmount>`,
        '                    </PROPERTY_VALUATION_DETAIL>',
        '                  </PROPERTY_VALUATION>',
        '                </PROPERTY_VALUATIONS>'
      ]) : null;

  const salesContractXml = normalized.subjectProperty.salesContractAmount
    ? joinXml([
        '                <SALES_CONTRACTS>',
        '                  <SALES_CONTRACT>',
        '                    <SALES_CONTRACT_DETAIL>',
        `                      <SalesContractAmount>${xmlEscape(normalized.subjectProperty.salesContractAmount)}</SalesContractAmount>`,
        '                    </SALES_CONTRACT_DETAIL>',
        '                  </SALES_CONTRACT>',
        '                </SALES_CONTRACTS>'
      ]) : null;

  return joinXml([
    '              <SUBJECT_PROPERTY SequenceNumber="1">',
    addressXml, propertyDetailXml, valuationXml, salesContractXml,
    '              </SUBJECT_PROPERTY>'
  ]);
}

function buildAmortizationXml(normalized) {
  return joinXml([
    '              <AMORTIZATION>',
    '                <AMORTIZATION_RULE>',
    `                  <AmortizationType>${xmlEscape(normalized.loan.amortizationType || 'Fixed')}</AmortizationType>`,
    `                  <LoanAmortizationPeriodCount>${xmlEscape(normalized.loan.amortizationMonths || '360')}</LoanAmortizationPeriodCount>`,
    '                  <LoanAmortizationPeriodType>Month</LoanAmortizationPeriodType>',
    '                </AMORTIZATION_RULE>',
    '              </AMORTIZATION>'
  ]);
}

function buildClosingInformationXml(normalized) {
  return joinXml([
    '              <CLOSING_INFORMATION>',
    '                <CLOSING_INFORMATION_DETAIL>',
    `                  <LoanEstimatedClosingDate>${xmlEscape(normalized.loan.loanEstimatedClosingDate)}</LoanEstimatedClosingDate>`,
    '                </CLOSING_INFORMATION_DETAIL>',
    '              </CLOSING_INFORMATION>'
  ]);
}

function buildUrlaXml(normalized) {
  return joinXml([
    '              <DOCUMENT_SPECIFIC_DATA_SETS>',
    '                <DOCUMENT_SPECIFIC_DATA_SET SequenceNumber="1">',
    '                  <URLA>',
    '                    <URLA_DETAIL>',
    `                      <ApplicationTakenMethodType>${xmlEscape(normalized.loan.applicationTakenMethodType || 'Internet')}</ApplicationTakenMethodType>`,
    '                    </URLA_DETAIL>',
    '                  </URLA>',
    '                </DOCUMENT_SPECIFIC_DATA_SET>',
    '              </DOCUMENT_SPECIFIC_DATA_SETS>'
  ]);
}

function buildLoanDetailExtensionXml(normalized) {
  const useBrokerExtension =
    normalized.importContext.loanOriginatorType === 'Broker' &&
    hasText(normalized.importContext.correspondentReasonType);

  if (!useBrokerExtension) return null;

  return joinXml([
    '                <EXTENSION>',
    '                  <OTHER>',
    '                    <uwmc:LOAN_DETAIL_EXTENSION>',
    `                      <uwmc:CorrespondentReasonType>${xmlEscape(normalized.importContext.correspondentReasonType)}</uwmc:CorrespondentReasonType>`,
    '                    </uwmc:LOAN_DETAIL_EXTENSION>',
    '                  </OTHER>',
    '                </EXTENSION>'
  ]);
}

function buildLoanDetailXml(normalized) {
  const lines = ['              <LOAN_DETAIL>'];

  if (normalized.loan.applicationReceivedDate) {
    lines.push(`                <ApplicationReceivedDate>${xmlEscape(normalized.loan.applicationReceivedDate)}</ApplicationReceivedDate>`);
  }

  const extensionXml = buildLoanDetailExtensionXml(normalized);
  if (extensionXml) lines.push(extensionXml);

  lines.push('              </LOAN_DETAIL>');
  return lines.join('\n');
}

function buildLoanIdentifiersXml(normalized) {
  const loanIdentifier = normalized.loan.loanIdentifier ||
    sha256Hex([normalized.borrower.ssn, normalized.subjectProperty.addressLineText, normalized.subjectProperty.postalCode, normalized.loan.loanEstimatedClosingDate].filter(Boolean).join('|')).slice(0, 10).toUpperCase();

  return joinXml([
    '              <LOAN_IDENTIFIERS>',
    '                <LOAN_IDENTIFIER SequenceNumber="1">',
    `                  <LoanIdentifier>${xmlEscape(loanIdentifier)}</LoanIdentifier>`,
    '                  <LoanIdentifierType>LenderLoan</LoanIdentifierType>',
    '                </LOAN_IDENTIFIER>',
    '              </LOAN_IDENTIFIERS>'
  ]);
}

function buildLoanLevelCreditXml(normalized) {
  return joinXml([
    '              <LOAN_LEVEL_CREDIT>',
    '                <LOAN_LEVEL_CREDIT_DETAIL>',
    `                  <LoanLevelCreditScoreValue>${xmlEscape(normalized.loan.fico)}</LoanLevelCreditScoreValue>`,
    '                </LOAN_LEVEL_CREDIT_DETAIL>',
    '              </LOAN_LEVEL_CREDIT>'
  ]);
}

function buildOriginationSystemsXml(normalized) {
  const losId = normalized.loan.loanOriginationSystemLoanIdentifier ||
    sha256Hex([normalized.loanOriginator.nmls, normalized.loanOriginatorCompany.nmls, normalized.borrower.ssn, normalized.loan.loanEstimatedClosingDate].filter(Boolean).join('|')).slice(0, 36);

  return joinXml([
    '              <ORIGINATION_SYSTEMS>',
    '                <ORIGINATION_SYSTEM>',
    `                  <LoanOriginationSystemLoanIdentifier>${xmlEscape(losId)}</LoanOriginationSystemLoanIdentifier>`,
    `                  <LoanOriginationSystemName>${xmlEscape(normalized.loan.loanOriginationSystemName)}</LoanOriginationSystemName>`,
    `                  <LoanOriginationSystemVendorIdentifier>${xmlEscape(normalized.loan.loanOriginationSystemVendorIdentifier)}</LoanOriginationSystemVendorIdentifier>`,
    `                  <LoanOriginationSystemVersionIdentifier>${xmlEscape(normalized.loan.loanOriginationSystemVersionIdentifier)}</LoanOriginationSystemVersionIdentifier>`,
    '                </ORIGINATION_SYSTEM>',
    '              </ORIGINATION_SYSTEMS>'
  ]);
}

function buildRefinanceXml(normalized) {
  if (normalized.loan.loanPurposeType !== 'Refinance' || !normalized.loan.refinancePrimaryPurposeType || !REFINANCE_PRIMARY_PURPOSE_TYPES.has(normalized.loan.refinancePrimaryPurposeType)) {
    return null;
  }
  return joinXml([
    '              <REFINANCE>',
    `                <RefinancePrimaryPurposeType>${xmlEscape(normalized.loan.refinancePrimaryPurposeType)}</RefinancePrimaryPurposeType>`,
    '              </REFINANCE>'
  ]);
}

function buildTermsOfLoanXml(normalized) {
  return joinXml([
    '              <TERMS_OF_LOAN>',
    normalized.loan.baseLoanAmount ? `                <BaseLoanAmount>${xmlEscape(normalized.loan.baseLoanAmount)}</BaseLoanAmount>` : null,
    `                <LienPriorityType>${xmlEscape(normalized.loan.lienPriorityType || 'FirstLien')}</LienPriorityType>`,
    `                <LoanPurposeType>${xmlEscape(normalized.loan.loanPurposeType)}</LoanPurposeType>`,
    `                <MortgageType>${xmlEscape(normalized.loan.mortgageType || 'Conventional')}</MortgageType>`,
    normalized.loan.noteAmount ? `                <NoteAmount>${xmlEscape(normalized.loan.noteAmount)}</NoteAmount>` : null,
    normalized.loan.noteRatePercent ? `                <NoteRatePercent>${xmlEscape(normalized.loan.noteRatePercent)}</NoteRatePercent>` : null,
    '              </TERMS_OF_LOAN>'
  ]);
}

function buildBorrowerResidenceXml(normalized) {
  const current = normalized.borrower.currentResidence || {};
  if (!current.street || !current.city || !current.state || !current.postalCode) return null;

  return joinXml([
    '                    <RESIDENCES>',
    '                      <RESIDENCE SequenceNumber="1">',
    buildAddressXml('                        ', { addressLineText: current.street, cityName: current.city, countryCode: 'US', countyName: null, postalCode: current.postalCode, plusFourZipCode: current.plusFourZipCode, stateCode: current.state }),
    '                        <RESIDENCE_DETAIL>',
    '                          <BorrowerResidencyBasisType>LivingRentFree</BorrowerResidencyBasisType>',
    `                          <BorrowerResidencyDurationMonthsCount>${xmlEscape(current.months || '36')}</BorrowerResidencyDurationMonthsCount>`,
    '                          <BorrowerResidencyType>Current</BorrowerResidencyType>',
    '                        </RESIDENCE_DETAIL>',
    '                      </RESIDENCE>',
    '                    </RESIDENCES>'
  ]);
}

/* FIX 3: LANGUAGES moved from inside INDIVIDUAL to under PARTY */
function buildBorrowerPartyXml(normalized) {
  const phoneDigits = digitsOnly(normalized.borrower.phone);
  const borrowerResidenceXml = buildBorrowerResidenceXml(normalized);

  return joinXml([
    '            <PARTY SequenceNumber="1">',
    '              <INDIVIDUAL>',
    normalized.borrower.email || phoneDigits ? '                <CONTACT_POINTS>' : null,
    normalized.borrower.email ? '                  <CONTACT_POINT SequenceNumber="1">' : null,
    normalized.borrower.email ? '                    <CONTACT_POINT_EMAIL>' : null,
    normalized.borrower.email ? `                      <ContactPointEmailValue>${xmlEscape(normalized.borrower.email)}</ContactPointEmailValue>` : null,
    normalized.borrower.email ? '                    </CONTACT_POINT_EMAIL>' : null,
    normalized.borrower.email ? '                  </CONTACT_POINT>' : null,
    phoneDigits ? '                  <CONTACT_POINT SequenceNumber="2">' : null,
    phoneDigits ? '                    <CONTACT_POINT_TELEPHONE>' : null,
    phoneDigits ? `                      <ContactPointTelephoneValue>${xmlEscape(phoneDigits)}</ContactPointTelephoneValue>` : null,
    phoneDigits ? '                    </CONTACT_POINT_TELEPHONE>' : null,
    phoneDigits ? '                    <CONTACT_POINT_DETAIL>' : null,
    phoneDigits ? '                      <ContactPointRoleType>Mobile</ContactPointRoleType>' : null,
    phoneDigits ? '                    </CONTACT_POINT_DETAIL>' : null,
    phoneDigits ? '                  </CONTACT_POINT>' : null,
    normalized.borrower.email || phoneDigits ? '                </CONTACT_POINTS>' : null,
    '                <NAME>',
    `                  <FirstName>${xmlEscape(normalized.borrower.firstName)}</FirstName>`,
    `                  <LastName>${xmlEscape(normalized.borrower.lastName)}</LastName>`,
    '                </NAME>',
    '              </INDIVIDUAL>',
    /* FIX 3: LANGUAGES is now under PARTY, not inside INDIVIDUAL */
    '              <LANGUAGES>',
    '                <LANGUAGE>',
    '                  <LanguageCode>eng</LanguageCode>',
    '                </LANGUAGE>',
    '              </LANGUAGES>',
    '              <ROLES>',
    '                <ROLE SequenceNumber="1" xlink:label="BORROWER_1">',
    '                  <BORROWER>',
    '                    <BORROWER_DETAIL>',
    normalized.borrower.dob ? `                      <BorrowerBirthDate>${xmlEscape(normalized.borrower.dob)}</BorrowerBirthDate>` : null,
    '                      <BorrowerClassificationType>Primary</BorrowerClassificationType>',
    '                      <CommunityPropertyStateResidentIndicator>false</CommunityPropertyStateResidentIndicator>',
    '                      <DependentCount>0</DependentCount>',
    '                      <DomesticRelationshipIndicator>false</DomesticRelationshipIndicator>',
    `                      <MaritalStatusType>${xmlEscape(normalized.loan.maritalStatusType || 'Unmarried')}</MaritalStatusType>`,
    '                    </BORROWER_DETAIL>',
    borrowerResidenceXml,
    '                  </BORROWER>',
    '                  <ROLE_DETAIL>',
    '                    <PartyRoleType>Borrower</PartyRoleType>',
    '                  </ROLE_DETAIL>',
    '                </ROLE>',
    '              </ROLES>',
    '              <TAXPAYER_IDENTIFIERS>',
    '                <TAXPAYER_IDENTIFIER SequenceNumber="1">',
    '                  <TaxpayerIdentifierType>SocialSecurityNumber</TaxpayerIdentifierType>',
    `                  <TaxpayerIdentifierValue>${xmlEscape(normalized.borrower.ssn)}</TaxpayerIdentifierValue>`,
    '                </TAXPAYER_IDENTIFIER>',
    '              </TAXPAYER_IDENTIFIERS>',
    '            </PARTY>'
  ]);
}

/* FIX 4: LicenseIdentifier before LicenseIssuingAuthorityName */
function buildLoanOriginatorPartyXml(normalized) {
  return joinXml([
    '            <PARTY SequenceNumber="2">',
    '              <INDIVIDUAL>',
    '                <NAME>',
    `                  <FirstName>${xmlEscape(normalized.loanOriginator.firstName)}</FirstName>`,
    `                  <LastName>${xmlEscape(normalized.loanOriginator.lastName)}</LastName>`,
    '                </NAME>',
    '              </INDIVIDUAL>',
    '              <ROLES>',
    '                <ROLE SequenceNumber="1" xlink:label="LOAN_ORIGINATOR_1">',
    '                  <LICENSES>',
    '                    <LICENSE SequenceNumber="1">',
    '                      <LICENSE_DETAIL>',
    /* FIX 4: LicenseIdentifier BEFORE LicenseIssuingAuthorityName */
    `                        <LicenseIdentifier>${xmlEscape(normalized.loanOriginator.nmls)}</LicenseIdentifier>`,
    '                        <LicenseIssuingAuthorityName>NationwideMortgageLicensingSystemAndRegistry</LicenseIssuingAuthorityName>',
    '                      </LICENSE_DETAIL>',
    '                    </LICENSE>',
    '                  </LICENSES>',
    '                  <ROLE_DETAIL>',
    '                    <PartyRoleType>LoanOriginator</PartyRoleType>',
    '                  </ROLE_DETAIL>',
    '                </ROLE>',
    '              </ROLES>',
    '            </PARTY>'
  ]);
}

/* FIX 4 + FIX 5: LicenseIdentifier order + LoanOriginationCompany */
function buildLoanOriginatorCompanyPartyXml(normalized) {
  return joinXml([
    '            <PARTY SequenceNumber="3">',
    '              <LEGAL_ENTITY>',
    '                <LEGAL_ENTITY_DETAIL>',
    `                  <FullName>${xmlEscape(normalized.loanOriginatorCompany.name)}</FullName>`,
    '                </LEGAL_ENTITY_DETAIL>',
    '              </LEGAL_ENTITY>',
    '              <ROLES>',
    '                <ROLE SequenceNumber="1" xlink:label="LOAN_ORIGINATION_COMPANY_1">',
    '                  <LICENSES>',
    '                    <LICENSE SequenceNumber="1">',
    '                      <LICENSE_DETAIL>',
    /* FIX 4: LicenseIdentifier BEFORE LicenseIssuingAuthorityName */
    `                        <LicenseIdentifier>${xmlEscape(normalized.loanOriginatorCompany.nmls)}</LicenseIdentifier>`,
    '                        <LicenseIssuingAuthorityName>NationwideMortgageLicensingSystemAndRegistry</LicenseIssuingAuthorityName>',
    '                      </LICENSE_DETAIL>',
    '                    </LICENSE>',
    '                  </LICENSES>',
    '                  <ROLE_DETAIL>',
    /* FIX 5: LoanOriginationCompany (not LoanOriginatorCompany) */
    '                    <PartyRoleType>LoanOriginationCompany</PartyRoleType>',
    '                  </ROLE_DETAIL>',
    '                </ROLE>',
    '              </ROLES>',
    '            </PARTY>'
  ]);
}

/* FIX 2: REFINANCE before TERMS_OF_LOAN in assembly */
function buildMismoXml(normalized, config) {
  const createdDatetime = new Date().toISOString();

  const useUwmcNamespace =
    normalized.importContext.loanOriginatorType === 'Broker' &&
    hasText(normalized.importContext.correspondentReasonType);

  return joinXml([
    '<?xml version="1.0" encoding="utf-8"?>',
    `<MESSAGE MISMOReferenceModelIdentifier="${xmlEscape(config.mismoReferenceModelIdentifier)}" xmlns="${MISMO_NAMESPACE}" xmlns:DU="${DU_NAMESPACE}" xmlns:ULAD="${ULAD_NAMESPACE}" xmlns:xlink="${XLINK_NAMESPACE}" xmlns:xsi="${XSI_NAMESPACE}"${useUwmcNamespace ? ` xmlns:uwmc="${UWMC_NAMESPACE}"` : ''} xsi:schemaLocation="${xmlEscape(config.schemaLocation)}">`,
    '    <ABOUT_VERSIONS>',
    '        <ABOUT_VERSION>',
    `            <CreatedDatetime>${xmlEscape(createdDatetime)}</CreatedDatetime>`,
    '        </ABOUT_VERSION>',
    '    </ABOUT_VERSIONS>',
    '    <DEAL_SETS>',
    '        <DEAL_SET>',
    '            <DEALS>',
    '                <DEAL>',
    '                    <COLLATERALS>',
    '                        <COLLATERAL>',
    buildSubjectPropertyXml(normalized),
    '                        </COLLATERAL>',
    '                    </COLLATERALS>',
    '                    <LOANS>',
    '                        <LOAN LoanRoleType="SubjectLoan" xlink:label="LOAN_1" SequenceNumber="1">',
    buildAmortizationXml(normalized),
    buildClosingInformationXml(normalized),
    buildUrlaXml(normalized),
    buildLoanDetailXml(normalized),
    buildLoanIdentifiersXml(normalized),
    buildLoanLevelCreditXml(normalized),
    buildOriginationSystemsXml(normalized),
    /* FIX 2: REFINANCE before TERMS_OF_LOAN */
    buildRefinanceXml(normalized),
    buildTermsOfLoanXml(normalized),
    '                        </LOAN>',
    '                    </LOANS>',
    '                    <PARTIES>',
    buildBorrowerPartyXml(normalized),
    buildLoanOriginatorPartyXml(normalized),
    buildLoanOriginatorCompanyPartyXml(normalized),
    '                    </PARTIES>',
    '                </DEAL>',
    '            </DEALS>',
    '        </DEAL_SET>',
    '    </DEAL_SETS>',
    '</MESSAGE>'
  ]);
}

/* -------------------------------------------------------------------------- */
/* Metadata                                                                   */
/* -------------------------------------------------------------------------- */

function buildMetadata(config, xml = null) {
  return {
    uwmEnv: config.uwmEnv,
    mismoReferenceModelIdentifier: config.mismoReferenceModelIdentifier,
    xmlSha256: xml ? sha256Hex(xml) : null,
    xmlLength: xml ? Buffer.byteLength(xml, 'utf8') : null
  };
}

/* -------------------------------------------------------------------------- */
/* Self-tests                                                                 */
/* -------------------------------------------------------------------------- */

function runSelfTests(config) {
  const results = [];

  function assert(condition, message) {
    if (!condition) throw new Error(message);
  }

  function record(name, fn) {
    try { fn(); results.push({ name, passed: true }); }
    catch (error) { results.push({ name, passed: false, message: error.message }); }
  }

  record('purchase payload builds valid borrower party with LANGUAGES under PARTY', () => {
    const request = { payload: { borrower: { firstName: 'John', lastName: 'Homeowner', ssn: '123-45-6789', dob: '1980-01-01', email: 'john@example.com', phone: '2485551212' }, property: { street: '123 Main St', city: 'Pontiac', state: 'MI', zip: '48341', occupancyType: 'Primary' }, loan: { sourceLoanPurposeSelection: 'Purchase', creditScore: 720, estimatedClosingDate: '2099-12-31', applicationReceivedDate: '2099-01-15', mortgageType: 'Conventional', baseLoanAmount: '300000', noteRatePercent: '6.500' }, loanOfficer: { firstName: 'Alice', lastName: 'Originator', nmlsId: '123456' }, company: { name: 'Nexa Mortgage', nmlsId: '987654' } } };
    const normalized = normalizeSalesforceLead1003(request.payload, request, config);
    const validation = validateNormalizedLoan(normalized);
    assert(validation.isValid, 'Expected validation to pass.');
    const xml = buildMismoXml(normalized, config);

    // FIX 3 check: LANGUAGES must be OUTSIDE individual
    const idxIndividualClose = xml.indexOf('</INDIVIDUAL>');
    const idxLanguages = xml.indexOf('<LANGUAGES>');
    assert(idxLanguages > idxIndividualClose, 'LANGUAGES must be after </INDIVIDUAL>, not inside it.');

    // FIX 5 check: PartyRoleType
    assert(xml.includes('<PartyRoleType>LoanOriginationCompany</PartyRoleType>'), 'Expected LoanOriginationCompany (not LoanOriginatorCompany).');
    assert(!xml.includes('<PartyRoleType>LoanOriginatorCompany</PartyRoleType>'), 'Must NOT contain LoanOriginatorCompany.');

    // FIX 4 check: LicenseIdentifier before LicenseIssuingAuthorityName
    const idxLicId = xml.indexOf('<LicenseIdentifier>');
    const idxLicAuth = xml.indexOf('<LicenseIssuingAuthorityName>');
    assert(idxLicId < idxLicAuth, 'LicenseIdentifier must come before LicenseIssuingAuthorityName.');
  });

  record('loan order: REFINANCE before TERMS_OF_LOAN', () => {
    const request = { payload: { borrower: { firstName: 'Jane', lastName: 'Borrower', ssn: '111223333' }, property: { street: '49335 Aulac Drive East', city: 'Chesterfield', state: 'MI', zip: '48051', originalPurchasePrice: '250000' }, loan: { sourceLoanPurposeSelection: 'HELOC', creditScore: 701, estimatedClosingDate: '2099-08-20' }, loanOfficer: { firstName: 'Milad', lastName: 'Romaya', nmlsId: '1585131' }, company: { name: 'NEXA Mortgage', nmlsId: '1660690' } } };
    const normalized = normalizeSalesforceLead1003(request.payload, request, config);
    const xml = buildMismoXml(normalized, config);

    const idxRefinance = xml.indexOf('<REFINANCE>');
    const idxTerms = xml.indexOf('<TERMS_OF_LOAN>');
    assert(idxRefinance > -1, 'Expected REFINANCE element.');
    assert(idxRefinance < idxTerms, 'REFINANCE must come before TERMS_OF_LOAN.');
  });

  record('PropertyOriginalCostAmount before PropertyPreviouslyOccupiedIndicator', () => {
    const request = { payload: { borrower: { firstName: 'Test', lastName: 'Refi', ssn: '123456789' }, property: { street: '123 Main St', city: 'Pontiac', state: 'MI', zip: '48341', originalPurchasePrice: '250000' }, loan: { sourceLoanPurposeSelection: 'Refinance', creditScore: 701, estimatedClosingDate: '2099-08-20' }, loanOfficer: { firstName: 'Milad', lastName: 'Romaya', nmlsId: '1585131' }, company: { name: 'NEXA Mortgage', nmlsId: '1660690' } } };
    const normalized = normalizeSalesforceLead1003(request.payload, request, config);
    const xml = buildMismoXml(normalized, config);

    const idxOrigCost = xml.indexOf('<PropertyOriginalCostAmount>');
    const idxPrevOccupied = xml.indexOf('<PropertyPreviouslyOccupiedIndicator>');
    assert(idxOrigCost > -1, 'Expected PropertyOriginalCostAmount.');
    assert(idxOrigCost < idxPrevOccupied, 'PropertyOriginalCostAmount must come before PropertyPreviouslyOccupiedIndicator.');
  });

  record('broker flow emits uwmc extension', () => {
    const request = { payload: { borrower: { firstName: 'Role', lastName: 'Order', ssn: '123456789' }, property: { street: '123 Main St', city: 'Pontiac', state: 'MI', zip: '48341', originalPurchasePrice: '250000' }, loan: { sourceLoanPurposeSelection: 'HELOC', creditScore: 701, estimatedClosingDate: '2099-08-20' }, loanOfficer: { firstName: 'Milad', lastName: 'Romaya', nmlsId: '1585131' }, company: { name: 'NEXA Mortgage', nmlsId: '1660690' } } };
    const normalized = normalizeSalesforceLead1003(request.payload, request, config);
    const validation = validateNormalizedLoan(normalized);
    assert(validation.isValid, 'Expected broker validation to pass.');
    const xml = buildMismoXml(normalized, config);
    assert(xml.includes('xmlns:uwmc='), 'Expected uwmc namespace.');
    assert(xml.includes('<uwmc:LOAN_DETAIL_EXTENSION>'), 'Expected uwmc LOAN_DETAIL_EXTENSION.');
    assert(xml.includes('<uwmc:CorrespondentReasonType>WarehouseLineProductTypeNotAllowed</uwmc:CorrespondentReasonType>'), 'Expected mapped CorrespondentReasonType.');
  });

  return { passed: results.every((r) => r.passed), total: results.length, failed: results.filter((r) => !r.passed).length, results };
}

/* -------------------------------------------------------------------------- */
/* Handler                                                                    */
/* -------------------------------------------------------------------------- */

exports.handler = async (event) => {
  try {
    const method = event?.httpMethod || event?.requestContext?.http?.method || event?.requestContext?.httpMethod || null;

    if (String(method || '').toUpperCase() === 'OPTIONS') {
      return jsonResponse(200, { ok: true });
    }

    const { request, payload } = buildRequestContext(event || {});
    const correlationId = getCorrelationId(event, request);
    const action = normalizeAction(firstNonEmpty(request?.action, event?.action, 'buildxml'));
    const config = buildConfig();

    if (action === 'selftest') {
      const selftest = runSelfTests(config);
      return jsonResponse(selftest.passed ? 200 : 500, { success: selftest.passed, correlationId, action, selftest });
    }

    const normalized = normalizeSalesforceLead1003(payload, request, config);
    const validation = validateNormalizedLoan(normalized);

    if (action === 'validate') {
      return jsonResponse(validation.isValid ? 200 : 400, { success: validation.isValid, correlationId, action, validation, normalized: maskNormalized(normalized), metadata: buildMetadata(config, null) });
    }

    if (!validation.isValid && config.strictValidation) {
      return jsonResponse(400, { success: false, correlationId, action, message: 'Validation failed. XML was not generated because STRICT_VALIDATION is enabled.', validation, normalized: maskNormalized(normalized), metadata: buildMetadata(config, null) });
    }

    const xml = buildMismoXml(normalized, config);
    return jsonResponse(200, { success: true, correlationId, action, validation, normalized: maskNormalized(normalized), metadata: buildMetadata(config, xml), xml });
  } catch (error) {
    return jsonResponse(error.statusCode || 500, { success: false, error: { code: error.code || 'INTERNAL_ERROR', message: error.message || 'Unhandled error.', details: error.details || null } });
  }
};