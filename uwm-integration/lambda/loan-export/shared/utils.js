// src/shared/utils.js

'use strict';

const crypto = require('crypto');

/**
 * Safely trim string values.
 */
function safeTrim(value) {
  return typeof value === 'string' ? value.trim() : value;
}

/**
 * Convert a value to boolean with a default.
 */
function coerceBoolean(value, defaultValue = false) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }

  if (typeof value === 'boolean') {
    return value;
  }

  const normalized = String(value).trim().toLowerCase();

  if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) {
    return true;
  }

  if (['false', '0', 'no', 'n', 'off'].includes(normalized)) {
    return false;
  }

  return defaultValue;
}

/**
 * Convert a value to integer with a default.
 */
function toInteger(value, defaultValue) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

/**
 * Promise-based sleep helper.
 */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Truncate long strings for safe responses and logs.
 */
function truncate(value, maxChars) {
  const text = String(value ?? '');
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}...[truncated]`
    : text;
}

/**
 * Lower-case headers for case-insensitive access.
 */
function lowerCaseHeaders(headers) {
  const result = {};

  Object.entries(headers || {}).forEach(([key, value]) => {
    result[String(key).toLowerCase()] = value;
  });

  return result;
}

/**
 * Mask a loan number for logs.
 */
function maskLoanNumber(loanNumber) {
  const text = String(loanNumber ?? '');
  if (!text) {
    return null;
  }

  if (text.length <= 4) {
    return '*'.repeat(text.length);
  }

  return `${'*'.repeat(Math.max(0, text.length - 4))}${text.slice(-4)}`;
}

/**
 * Pull or generate a correlation ID.
 */
function getCorrelationId(event) {
  const headers = lowerCaseHeaders(event?.headers || {});

  return (
    headers.correlationid ||
    headers['correlation-id'] ||
    headers['x-correlation-id'] ||
    `cid-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
  );
}

/**
 * Parse direct Lambda events and API Gateway payloads.
 */
function parseEvent(event, createError) {
  if (!event) {
    return {};
  }

  if (typeof event.body === 'string') {
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body;

    if (!rawBody.trim()) {
      return {};
    }

    try {
      return JSON.parse(rawBody);
    } catch {
      throw createError(400, 'Request body is not valid JSON.', 'INVALID_JSON');
    }
  }

  if (event.body && typeof event.body === 'object') {
    return event.body;
  }

  return event;
}

/**
 * Safely parse JSON without throwing.
 */
function tryParseJson(value) {
  if (typeof value !== 'string') {
    return null;
  }

  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * Require a non-empty string.
 */
function requireNonEmptyString(value, fieldName, createError) {
  const trimmed = safeTrim(value);

  if (!trimmed || typeof trimmed !== 'string') {
    throw createError(
      400,
      `${fieldName} is required.`,
      'MISSING_REQUIRED_FIELD'
    );
  }

  return trimmed;
}

/**
 * Determine whether a value is a positive integer.
 */
function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

/**
 * Recursively redact common sensitive object keys.
 */
function redactObject(value) {
  if (value === null || value === undefined) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(redactObject);
  }

  if (typeof value === 'object') {
    const out = {};

    for (const [key, item] of Object.entries(value)) {
      const lower = key.toLowerCase();

      if (
        [
          'accesstoken',
          'access_token',
          'refreshtoken',
          'refresh_token',
          'password',
          'clientsecret',
          'client_secret',
          'authorization',
          'ssn',
          'socialsecuritynumber'
        ].includes(lower)
      ) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactObject(item);
      }
    }

    return out;
  }

  if (typeof value === 'string') {
    return redactSensitiveString(value);
  }

  return value;
}

/**
 * Redact sensitive strings.
 */
function redactSensitiveString(value) {
  if (value === undefined || value === null) {
    return value;
  }

  let cleaned = String(value);

  cleaned = cleaned.replace(
    /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
    'Bearer [REDACTED]'
  );
  cleaned = cleaned.replace(
    /"accessToken"\s*:\s*"[^"]*"/gi,
    '"accessToken":"[REDACTED]"'
  );
  cleaned = cleaned.replace(
    /"access_token"\s*:\s*"[^"]*"/gi,
    '"access_token":"[REDACTED]"'
  );
  cleaned = cleaned.replace(
    /"refresh_token"\s*:\s*"[^"]*"/gi,
    '"refresh_token":"[REDACTED]"'
  );
  cleaned = cleaned.replace(
    /"password"\s*:\s*"[^"]*"/gi,
    '"password":"[REDACTED]"'
  );
  cleaned = cleaned.replace(
    /"client_secret"\s*:\s*"[^"]*"/gi,
    '"client_secret":"[REDACTED]"'
  );
  cleaned = cleaned.replace(/\b\d{3}-?\d{2}-?\d{4}\b/g, '[REDACTED-SSN]');

  return cleaned;
}

module.exports = {
  safeTrim,
  coerceBoolean,
  toInteger,
  wait,
  truncate,
  lowerCaseHeaders,
  maskLoanNumber,
  getCorrelationId,
  parseEvent,
  tryParseJson,
  requireNonEmptyString,
  isPositiveInteger,
  redactObject,
  redactSensitiveString
};
