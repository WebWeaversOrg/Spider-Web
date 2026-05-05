// src/shared/secrets.js

'use strict';

const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
const { ConfigError } = require('./errors');

const smClient = new SecretsManagerClient({});
let cachedSecret = null;
let cacheExpiry = 0;
const CACHE_TTL = Number(process.env.SECRET_CACHE_TTL_MS || 300000);

/**
 * Loads a secret from AWS Secrets Manager with caching.
 *
 * @param {string} secretName
 * @returns {Promise<object>}
 */
async function getSecret(secretName) {
    if (!secretName) {
        return {};
    }

    const now = Date.now();
    if (cachedSecret && now < cacheExpiry) {
        return cachedSecret;
    }

    try {
        const cmd = new GetSecretValueCommand({ SecretId: secretName });
        const result = await smClient.send(cmd);
        
        if (!result.SecretString) {
            throw new ConfigError('SecretString is empty in Secrets Manager response');
        }

        cachedSecret = JSON.parse(result.SecretString);
        cacheExpiry = now + CACHE_TTL;
        return cachedSecret;
    } catch (error) {
        if (error instanceof ConfigError) throw error;
        throw new ConfigError(`Failed to load secret "${secretName}" from Secrets Manager`, {
            originalError: error.message,
            code: error.code
        });
    }
}

module.exports = { getSecret };
