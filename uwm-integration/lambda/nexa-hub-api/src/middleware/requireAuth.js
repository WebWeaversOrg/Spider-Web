'use strict';

const jwt = require('jsonwebtoken');
const { getSecret } = require('../lib/secrets');

async function requireAuth(req, res, next) {
  const header = req.headers['authorization'] || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) return res.status(401).json({ error: 'Authentication required.' });

  try {
    const secret = await getSecret('nexa/portal/jwtSecret');
    const payload = jwt.verify(token, secret, {
      issuer: 'nexa-doc-hub',
      audience: 'nexa-portal',
    });
    req.user = payload;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token.' });
  }
}

module.exports = { requireAuth };