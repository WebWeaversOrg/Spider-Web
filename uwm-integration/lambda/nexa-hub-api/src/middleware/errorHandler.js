/**
 * middleware/errorHandler.js
 * Global Express error handler — catches anything thrown in routes.
 * In production, never sends raw stack traces to the client.
 */
'use strict';

function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  const isDev = process.env.NODE_ENV !== 'production';

  // Log with enough context to diagnose in CloudWatch
  console.error('[error]', {
    message: err.message,
    stack: isDev ? err.stack : undefined,
    path: req.path,
    method: req.method,
    userId: req.user?.userId,
  });

  const statusCode = err.statusCode || err.status || 500;
  const message = statusCode < 500
    ? err.message
    : (isDev ? err.message : 'An unexpected error occurred. Please try again.');

  res.status(statusCode).json({ error: message });
}

module.exports = { errorHandler };
