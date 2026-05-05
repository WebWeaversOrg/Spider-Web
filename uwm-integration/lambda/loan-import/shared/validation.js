// src/shared/validation.js

'use strict';

const { ValidationError } = require('./errors');

/**
 * Validates an object against a set of rules.
 *
 * @param {object} data - Object to validate
 * @param {object} rules - Map of key to validation function
 * @throws {ValidationError}
 */
function validate(data, rules) {
    if (!data || typeof data !== 'object') {
        throw new ValidationError('Invalid data for validation', { received: typeof data });
    }

    const errors = {};
    
    for (const [key, validator] of Object.entries(rules)) {
        try {
            const value = data[key];
            const error = validator(value, data);
            if (error) {
                errors[key] = error;
            }
        } catch (e) {
            errors[key] = e.message;
        }
    }

    if (Object.keys(errors).length > 0) {
        throw new ValidationError('Payload validation failed', errors);
    }

    return true;
}

/**
 * Common validators
 */
const isRequired = (val) => (!val && val !== 0 ? 'Field is required' : null);
const isString = (val) => (val && typeof val !== 'string' ? 'Field must be a string' : null);
const isNumber = (val) => (val && typeof val !== 'number' ? 'Field must be a number' : null);
const isLoanNumber = (val) => {
    if (!val) return 'Loan number is required';
    if (!/^\d{10}$/.test(String(val))) return 'Loan number must be exactly 10 digits';
    return null;
};

module.exports = {
    validate,
    rules: {
        isRequired,
        isString,
        isNumber,
        isLoanNumber
    }
};
