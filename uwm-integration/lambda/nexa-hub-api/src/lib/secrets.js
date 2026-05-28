/**
 * lib/secrets.js  —  AWS Secrets Manager with in-process cache
 */

'use strict';

const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');

const sm = new SecretsManagerClient({ region: process.env.AWS_REGION || 'us-east-1' });
const _cache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

async function getSecret(secretId) {
  const cached = _cache.get(secretId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const resp = await sm.send(new GetSecretValueCommand({ SecretId: secretId }));
  const value = resp.SecretString || Buffer.from(resp.SecretBinary, 'base64').toString();

  _cache.set(secretId, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}

module.exports = { getSecret };
