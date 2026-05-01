// src/shared/logger.js

'use strict';

/**
 * Structured JSON logger for AWS Lambda-style applications.
 *
 * Goals:
 * - Emit one JSON object per log line for clean CloudWatch parsing
 * - Keep output safe when metadata contains Error objects, BigInt, or circular references
 * - Include useful execution context like AWS request ID and correlation ID
 * - Allow child loggers for function/module-level context
 *
 * Usage:
 *   const logger = require('./logger');
 *
 *   logger.info('Function started');
 *   logger.warn('Missing optional field', { field: 'middleName' });
 *   logger.error('Loan import failed', { error, loanNumber });
 *
 *   const requestLogger = logger.child({
 *     functionName: 'loan-import',
 *     correlationId: 'abc-123'
 *   });
 *
 *   requestLogger.info('Calling UWM');
 */

const os = require('os');

/**
 * Allowed log levels in ascending severity order.
 * Used both for normalization and optional filtering.
 */
const LOG_LEVELS = {
    DEBUG: 10,
    INFO: 20,
    WARN: 30,
    ERROR: 40
};

/**
 * Reads the configured minimum log level from env.
 * Defaults to INFO.
 */
function getConfiguredLogLevel() {
    const rawLevel = String(process.env.LOG_LEVEL || 'INFO').toUpperCase();
    return LOG_LEVELS[rawLevel] ? rawLevel : 'INFO';
}

/**
 * Returns true if the current log level should be emitted.
 *
 * @param {string} level - Incoming log level
 * @returns {boolean}
 */
function shouldLog(level) {
    const configured = getConfiguredLogLevel();
    return LOG_LEVELS[level] >= LOG_LEVELS[configured];
}

/**
 * Safely checks whether a value is a plain object.
 *
 * @param {*} value
 * @returns {boolean}
 */
function isPlainObject(value) {
    return Object.prototype.toString.call(value) === '[object Object]';
}

/**
 * Converts Error instances into JSON-safe objects with useful fields.
 *
 * @param {Error} error
 * @returns {object}
 */
function serializeError(error) {
    if (!(error instanceof Error)) {
        return error;
    }

    return {
        name: error.name,
        message: error.message,
        stack: error.stack,
        code: error.code,
        status: error.status,
        statusCode: error.statusCode,
        cause: error.cause instanceof Error ? serializeError(error.cause) : error.cause
    };
}

/**
 * Safely serializes any value for logging:
 * - handles Error
 * - handles BigInt
 * - handles circular references
 * - avoids crashing JSON.stringify
 *
 * @param {*} value
 * @returns {*}
 */
function safeSerialize(value) {
    const seen = new WeakSet();

    return JSON.parse(
        JSON.stringify(value, function replacer(key, currentValue) {
            // Handle Error objects explicitly
            if (currentValue instanceof Error) {
                return serializeError(currentValue);
            }

            // Handle BigInt values that JSON.stringify cannot process
            if (typeof currentValue === 'bigint') {
                return currentValue.toString();
            }

            // Handle circular references
            if (currentValue && typeof currentValue === 'object') {
                if (seen.has(currentValue)) {
                    return '[Circular]';
                }
                seen.add(currentValue);
            }

            return currentValue;
        })
    );
}

/**
 * Returns a best-effort correlation ID from common header names or direct input.
 *
 * @param {object} meta
 * @returns {string|null}
 */
function extractCorrelationId(meta = {}) {
    if (!meta || typeof meta !== 'object') {
        return null;
    }

    // Direct field first
    if (meta.correlationId) {
        return String(meta.correlationId);
    }

    // Support common event/header patterns
    const headers = meta.headers || meta.event?.headers || {};
    if (headers && typeof headers === 'object') {
        return (
            headers['correlationid'] ||
            headers['correlation-id'] ||
            headers['CorrelationId'] ||
            headers['Correlation-Id'] ||
            null
        );
    }

    return null;
}

/**
 * Returns request context values if present.
 *
 * @param {object} meta
 * @returns {{ awsRequestId: string|null, functionName: string|null }}
 */
function extractAwsContext(meta = {}) {
    const context = meta.context || {};
    return {
        awsRequestId: context.awsRequestId || null,
        functionName: context.functionName || process.env.AWS_LAMBDA_FUNCTION_NAME || null
    };
}

/**
 * Builds a stable base record for each log line.
 *
 * @param {string} level
 * @param {string} message
 * @param {object} defaultMeta
 * @param {object} runtimeMeta
 * @returns {object}
 */
function buildLogRecord(level, message, defaultMeta = {}, runtimeMeta = {}) {
    const combinedMeta = {
        ...defaultMeta,
        ...runtimeMeta
    };

    const correlationId = extractCorrelationId(combinedMeta);
    const awsInfo = extractAwsContext(combinedMeta);

    // Remove raw event/context from emitted metadata unless explicitly wanted.
    // This avoids giant logs and leaking entire request payloads by accident.
    const sanitizedMeta = { ...combinedMeta };
    delete sanitizedMeta.event;
    delete sanitizedMeta.context;

    return {
        timestamp: new Date().toISOString(),
        level,
        message: String(message),
        service: process.env.SERVICE_NAME || 'uwm-integration',
        environment: process.env.NODE_ENV || process.env.ENVIRONMENT || 'development',
        hostname: os.hostname(),
        functionName: awsInfo.functionName,
        awsRequestId: awsInfo.awsRequestId,
        correlationId,
        ...safeSerialize(sanitizedMeta)
    };
}

/**
 * Emits the log line using the appropriate console method.
 *
 * @param {string} level
 * @param {object} record
 */
function writeLog(level, record) {
    const line = JSON.stringify(record);

    switch (level) {
        case 'ERROR':
            console.error(line);
            break;
        case 'WARN':
            console.warn(line);
            break;
        case 'DEBUG':
            console.debug(line);
            break;
        case 'INFO':
        default:
            console.log(line);
            break;
    }
}

/**
 * Creates a logger instance with optional default metadata.
 *
 * @param {object} [defaultMeta={}]
 * @returns {{
 *   debug: Function,
 *   info: Function,
 *   warn: Function,
 *   error: Function,
 *   child: Function
 * }}
 */
function createLogger(defaultMeta = {}) {
    /**
     * Internal log method.
     *
     * Supports either:
     *   log(level, message)
     *   log(level, message, meta)
     *   log(level, message, error)
     *
     * @param {string} level
     * @param {string} message
     * @param {object|Error} [meta={}]
     */
    function log(level, message, meta = {}) {
        const normalizedLevel = String(level || 'INFO').toUpperCase();

        if (!LOG_LEVELS[normalizedLevel]) {
            throw new Error(`Unsupported log level: ${level}`);
        }

        if (!shouldLog(normalizedLevel)) {
            return;
        }

        let runtimeMeta = meta;

        // If caller passed an Error directly, wrap it cleanly
        if (meta instanceof Error) {
            runtimeMeta = { error: meta };
        }

        // If caller passed something odd, preserve it under "data"
        if (!isPlainObject(runtimeMeta) && !(runtimeMeta instanceof Error)) {
            runtimeMeta = { data: runtimeMeta };
        }

        const record = buildLogRecord(
            normalizedLevel,
            message,
            defaultMeta,
            runtimeMeta
        );

        writeLog(normalizedLevel, record);
    }

    return {
        /**
         * Debug log.
         *
         * @param {string} message
         * @param {object|Error} [meta]
         */
        debug(message, meta) {
            log('DEBUG', message, meta);
        },

        /**
         * Info log.
         *
         * @param {string} message
         * @param {object|Error} [meta]
         */
        info(message, meta) {
            log('INFO', message, meta);
        },

        /**
         * Warning log.
         *
         * @param {string} message
         * @param {object|Error} [meta]
         */
        warn(message, meta) {
            log('WARN', message, meta);
        },

        /**
         * Error log.
         *
         * @param {string} message
         * @param {object|Error} [meta]
         */
        error(message, meta) {
            log('ERROR', message, meta);
        },

        /**
         * Creates a child logger that automatically includes additional metadata.
         *
         * Example:
         *   const child = logger.child({ functionName: 'loan-import' });
         *   child.info('Started');
         *
         * @param {object} childMeta
         * @returns {ReturnType<typeof createLogger>}
         */
        child(childMeta = {}) {
            return createLogger({
                ...defaultMeta,
                ...childMeta
            });
        }
    };
}

/**
 * Export the default root logger.
 * This is what most files should import.
 */
const logger = createLogger();

module.exports = logger;