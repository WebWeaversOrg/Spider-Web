/**
 * middleware/asyncWrap.js
 * Wraps async route handlers so unhandled promise rejections flow to errorHandler.
 */
'use strict';
const asyncWrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
module.exports = { asyncWrap };

// ─────────────────────────────────────────────────────────────────────────────
// Save each of the below as separate files in src/middleware/ if preferred.
// They are combined here for brevity.
// ─────────────────────────────────────────────────────────────────────────────
