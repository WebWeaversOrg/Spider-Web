// src/shared/errors.js

'use strict';

/**
 * Base error class for all UWM integration errors.
 */
class UwmError extends Error {
    constructor(message, statusCode = 500, code = 'INTERNAL_ERROR', details = null) {
        super(message);
        this.name = this.constructor.name;
        this.statusCode = statusCode;
        this.code = code;
        this.details = details;
        Error.captureStackTrace(this, this.constructor);
    }
}

/**
 * Thrown when authentication with UWM fails.
 */
class AuthError extends UwmError {
    constructor(message = 'Authentication failed', details = null) {
        super(message, 401, 'AUTH_FAILED', details);
    }
}

/**
 * Thrown when the UWM API returns an error response.
 */
class UwmApiError extends UwmError {
    constructor(message, statusCode, code, details = null) {
        super(message, statusCode, code || 'UWM_API_ERROR', details);
    }
}

/**
 * Thrown when request payload validation fails.
 */
class ValidationError extends UwmError {
    constructor(message = 'Validation failed', details = null) {
        super(message, 400, 'VALIDATION_FAILED', details);
    }
}

/**
 * Thrown when configuration is missing or invalid.
 */
class ConfigError extends UwmError {
    constructor(message = 'Configuration error', details = null) {
        super(message, 500, 'CONFIG_ERROR', details);
    }
}

module.exports = {
    UwmError,
    AuthError,
    UwmApiError,
    ValidationError,
    ConfigError
};
