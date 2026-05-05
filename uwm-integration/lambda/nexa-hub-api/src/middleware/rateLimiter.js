/**
 * middleware/rateLimiter.js
 * Thin wrapper around express-rate-limit with per-key support.
 * Usage: rateLimiter({ windowMs, max, key: (req) => req.body.email })
 */
'use strict';

const rateLimit = require('express-rate-limit');

function rateLimiter({ windowMs, max, key }) {
  return rateLimit({
    windowMs,
    max,
    keyGenerator: key || ((req) => req.ip),
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      res.status(429).json({ error: 'Too many requests. Please wait and try again.' });
    },
  });
}

module.exports = { rateLimiter };
