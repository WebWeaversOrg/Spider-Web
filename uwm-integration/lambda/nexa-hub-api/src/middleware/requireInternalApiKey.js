'use strict';

const { getSecret } = require('../lib/secrets');

async function requireInternalApiKey(req, res, next) {
  try {
    const expectedKey = await getSecret('nexa/portal/internalApiKey');
    const providedKey = req.headers['x-api-key'];

    console.log('[apikey] checking key', {
      provided: providedKey ? providedKey.slice(0, 6) + '...' : 'none',
      expected: expectedKey ? expectedKey.slice(0, 6) + '...' : 'none',
      match: providedKey === expectedKey,
    });

    if (!providedKey || providedKey !== expectedKey) {
      return res.status(401).json({ error: 'Unauthorized.' });
    }

    next();
  } catch (err) {
    console.error('[apikey] failed to load secret:', err.message);
    return res.status(500).json({ error: 'Internal error.' });
  }
}

module.exports = { requireInternalApiKey };