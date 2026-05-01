// src/shared/response.js

'use strict';

/**
 * Shared response helpers for AWS Lambda + API Gateway style handlers.
 *
 * Goals:
 * - Always return a valid Lambda proxy integration response shape
 * - Normalize JSON responses across all functions
 * - Make CORS easy to enable consistently
 * - Prevent accidental non-string response bodies
 * - Support common response types: success, created, bad request, unauthorized, forbidden, not found, conflict, unprocessable, server error
 *
 * Standard Lambda/API Gateway response shape:
 * {
 *   statusCode: 200,
 *   headers: { 'Content-Type': 'application/json' },
 *   body: '{"ok":true}'
 * }
 */

/**
 * Default headers applied to every response.
 *
 * You can extend or override these per call.
 * We default to JSON because almost every function in this project
 * should return structured JSON to Salesforce or local test runners.
 */
const DEFAULT_HEADERS = {
    'Content-Type': 'application/json; charset=utf-8'
};

/**
 * Default CORS headers.
 *
 * Adjust these later for stricter production use if needed.
 * For local dev and initial API testing, this is a practical default.
 */
const DEFAULT_CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, correlationid, correlation-id, x-requested-with',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
};

/**
 * Safely serializes a value to JSON.
 *
 * Why this exists:
 * - JSON.stringify throws on BigInt
 * - Error objects do not serialize well by default
 * - circular references crash JSON.stringify
 *
 * @param {*} value - Any value to serialize
 * @returns {string} JSON string
 */
function safeJsonStringify(value) {
    // Track seen objects so circular references do not crash serialization.
    const seen = new WeakSet();

    return JSON.stringify(
        value,
        (key, currentValue) => {
            // Convert Error instances into useful plain objects.
            if (currentValue instanceof Error) {
                return {
                    name: currentValue.name,
                    message: currentValue.message,
                    stack: currentValue.stack,
                    code: currentValue.code,
                    status: currentValue.status,
                    statusCode: currentValue.statusCode
                };
            }

            // JSON.stringify cannot handle BigInt directly.
            if (typeof currentValue === 'bigint') {
                return currentValue.toString();
            }

            // Prevent circular reference crashes.
            if (currentValue && typeof currentValue === 'object') {
                if (seen.has(currentValue)) {
                    return '[Circular]';
                }
                seen.add(currentValue);
            }

            return currentValue;
        },
        2
    );
}

/**
 * Returns merged headers for the response.
 *
 * @param {object} [customHeaders={}] - Additional or overriding headers
 * @param {boolean} [includeCors=true] - Whether to include default CORS headers
 * @returns {object}
 */
function buildHeaders(customHeaders = {}, includeCors = true) {
    return {
        ...DEFAULT_HEADERS,
        ...(includeCors ? DEFAULT_CORS_HEADERS : {}),
        ...customHeaders
    };
}

/**
 * Builds the raw Lambda/API Gateway proxy response object.
 *
 * @param {number} statusCode - HTTP status code
 * @param {string} body - Already-stringified response body
 * @param {object} [headers={}] - Response headers
 * @param {boolean} [isBase64Encoded=false] - Whether body is base64 encoded
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function response(statusCode, body, headers = {}, isBase64Encoded = false) {
    return {
        statusCode: Number(statusCode) || 500,
        headers,
        body: typeof body === 'string' ? body : String(body ?? ''),
        isBase64Encoded: Boolean(isBase64Encoded)
    };
}

/**
 * Returns a JSON response in Lambda/API Gateway format.
 *
 * Example:
 *   return json(200, { ok: true, loanNumber: '12345' });
 *
 * @param {number} statusCode - HTTP status code
 * @param {*} payload - Any JSON-serializable value
 * @param {object} [options={}] - Optional configuration
 * @param {object} [options.headers={}] - Extra headers
 * @param {boolean} [options.cors=true] - Include default CORS headers
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function json(statusCode, payload, options = {}) {
    const {
        headers = {},
        cors = true
    } = options;

    return response(
        statusCode,
        safeJsonStringify(payload),
        buildHeaders(headers, cors),
        false
    );
}

/**
 * Returns a plain text response.
 *
 * Useful for lightweight health checks or very simple debug endpoints.
 *
 * @param {number} statusCode - HTTP status code
 * @param {string} text - Plain text body
 * @param {object} [options={}] - Optional configuration
 * @param {object} [options.headers={}] - Extra headers
 * @param {boolean} [options.cors=true] - Include default CORS headers
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function text(statusCode, text, options = {}) {
    const {
        headers = {},
        cors = true
    } = options;

    return response(
        statusCode,
        String(text ?? ''),
        buildHeaders(
            {
                'Content-Type': 'text/plain; charset=utf-8',
                ...headers
            },
            cors
        ),
        false
    );
}

/**
 * Returns an empty response with headers only.
 *
 * Commonly used for OPTIONS preflight responses.
 *
 * @param {number} [statusCode=204] - HTTP status code
 * @param {object} [options={}] - Optional configuration
 * @param {object} [options.headers={}] - Extra headers
 * @param {boolean} [options.cors=true] - Include default CORS headers
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function empty(statusCode = 204, options = {}) {
    const {
        headers = {},
        cors = true
    } = options;

    return response(
        statusCode,
        '',
        buildHeaders(headers, cors),
        false
    );
}

/**
 * Convenience helper for standard success responses.
 *
 * @param {*} payload - Response JSON payload
 * @param {object} [options={}] - Optional config
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function ok(payload, options = {}) {
    return json(200, payload, options);
}

/**
 * Convenience helper for resource creation responses.
 *
 * @param {*} payload - Response JSON payload
 * @param {object} [options={}] - Optional config
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function created(payload, options = {}) {
    return json(201, payload, options);
}

/**
 * Convenience helper for bad request responses.
 *
 * @param {string} message - Human-readable error message
 * @param {object} [details={}] - Optional extra details
 * @param {object} [options={}] - Optional config
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function badRequest(message = 'Bad request', details = {}, options = {}) {
    return json(
        400,
        {
            ok: false,
            message,
            ...details
        },
        options
    );
}

/**
 * Convenience helper for unauthorized responses.
 *
 * @param {string} message - Human-readable error message
 * @param {object} [details={}] - Optional extra details
 * @param {object} [options={}] - Optional config
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function unauthorized(message = 'Unauthorized', details = {}, options = {}) {
    return json(
        401,
        {
            ok: false,
            message,
            ...details
        },
        options
    );
}

/**
 * Convenience helper for forbidden responses.
 *
 * @param {string} message - Human-readable error message
 * @param {object} [details={}] - Optional extra details
 * @param {object} [options={}] - Optional config
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function forbidden(message = 'Forbidden', details = {}, options = {}) {
    return json(
        403,
        {
            ok: false,
            message,
            ...details
        },
        options
    );
}

/**
 * Convenience helper for not found responses.
 *
 * @param {string} message - Human-readable error message
 * @param {object} [details={}] - Optional extra details
 * @param {object} [options={}] - Optional config
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function notFound(message = 'Not found', details = {}, options = {}) {
    return json(
        404,
        {
            ok: false,
            message,
            ...details
        },
        options
    );
}

/**
 * Convenience helper for conflict responses.
 *
 * @param {string} message - Human-readable error message
 * @param {object} [details={}] - Optional extra details
 * @param {object} [options={}] - Optional config
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function conflict(message = 'Conflict', details = {}, options = {}) {
    return json(
        409,
        {
            ok: false,
            message,
            ...details
        },
        options
    );
}

/**
 * Convenience helper for validation-style responses.
 *
 * @param {string} message - Human-readable error message
 * @param {object} [details={}] - Optional extra details
 * @param {object} [options={}] - Optional config
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function unprocessable(message = 'Unprocessable entity', details = {}, options = {}) {
    return json(
        422,
        {
            ok: false,
            message,
            ...details
        },
        options
    );
}

/**
 * Convenience helper for internal server error responses.
 *
 * @param {string} message - Human-readable error message
 * @param {object} [details={}] - Optional extra details
 * @param {object} [options={}] - Optional config
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function serverError(message = 'Internal server error', details = {}, options = {}) {
    return json(
        500,
        {
            ok: false,
            message,
            ...details
        },
        options
    );
}

/**
 * Returns a standard CORS preflight response.
 *
 * Use this in handlers for OPTIONS requests if needed.
 *
 * @param {object} [options={}] - Optional config
 * @param {object} [options.headers={}] - Extra headers
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function cors(options = {}) {
    const { headers = {} } = options;
    return empty(204, { headers, cors: true });
}

/**
 * Returns an XML response with a downloadable file attachment.
 *
 * @param {number} statusCode - HTTP status code
 * @param {string} xml - XML body
 * @param {string} fileName - Filename for the attachment
 * @param {object} [options={}] - Optional config
 * @param {object} [options.headers={}] - Extra headers
 * @param {boolean} [options.cors=true] - Include default CORS headers
 * @returns {{statusCode:number, headers:object, body:string, isBase64Encoded:boolean}}
 */
function xml(statusCode, xml, fileName, options = {}) {
    const {
        headers = {},
        cors = true
    } = options;

    return response(
        statusCode,
        String(xml ?? ''),
        buildHeaders(
            {
                'Content-Type': 'application/xml; charset=utf-8',
                'Content-Disposition': `attachment; filename="${fileName}"`,
                ...headers
            },
            cors
        ),
        false
    );
}

module.exports = {
    // Core builders
    response,
    json,
    text,
    xml,
    empty,

    // Common HTTP helpers
    ok,
    created,
    badRequest,
    unauthorized,
    forbidden,
    notFound,
    conflict,
    unprocessable,
    serverError,
    cors,

    // Exported for reuse/testing
    buildHeaders,
    safeJsonStringify
};