/**
 * middleware/requestLogger.js
 * Structured request logging — masks sensitive fields.
 */
'use strict';

const SENSITIVE_FIELDS = new Set(['password', 'code', 'token', 'refreshToken', 'passwordHash']);

function requestLogger(req, res, next) {
  const start = Date.now();
  res.on('finish', () => {
    console.log(JSON.stringify({
      ts: new Date().toISOString(),
      method: req.method,
      path: req.path,
      status: res.statusCode,
      ms: Date.now() - start,
      userId: req.user?.userId || null,
    }));
  });
  next();
}

module.exports = { requestLogger };
