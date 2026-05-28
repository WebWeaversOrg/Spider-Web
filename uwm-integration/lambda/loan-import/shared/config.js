// src/shared/config.js

'use strict';

require('dotenv').config();
const { getSecret } = require('./secrets');

/**
 * Static config from env vars. Secrets Manager values override at runtime.
 */
const config = {
    // Priority: UWM_ENV (runtime) > NODE_ENV (env file) > default
    env: process.env.UWM_ENV || process.env.NODE_ENV || 'development',
    uwm: {
        tokenUrl: process.env.UWM_TOKEN_URL || 'https://sso.uwm.com/adfs/oauth2/token',
        clientId: process.env.UWM_CLIENT_ID,
        clientSecret: process.env.UWM_CLIENT_SECRET,
        username: process.env.UWM_USERNAME,
        password: process.env.UWM_PASSWORD,
        scope: process.env.UWM_SCOPE || process.env.UWM_EXPECTED_SCOPE || 'https://api.uwm.com/loanorigination',
        loanImportUrl: null,
        brokerInfoUrl: null,
        loanStatusUrl: null,
        apiBaseUrl: process.env.UWM_API_BASE_URL || 'https://api.uwm.com',
        timeoutMs: Number(process.env.HTTP_TIMEOUT_MS || 30000)
    }
};

/**
 * Returns fully-resolved config by merging Secrets Manager values
 * over the static env-var config.
 */
async function getConfig() {
    const currentEnv = process.env.UWM_ENV || config.env;
    const defaultSecretName = 'uwm/prod/public-apis';
    const secretName = process.env.LOAN_IMPORT_SECRET_NAME || defaultSecretName;
    
    const secret = await getSecret(secretName);

    return {
        ...config,
        env: currentEnv,
        uwm: {
            ...config.uwm,
            clientId: secret.client_id || config.uwm.clientId,
            clientSecret: secret.client_secret || config.uwm.clientSecret,
            username: secret.username || config.uwm.username,
            password: secret.password || config.uwm.password,
            scope: secret.scope || config.uwm.scope,
            tokenUrl: secret.token_url || config.uwm.tokenUrl,
            loanImportUrl: secret.loan_import_url || config.uwm.loanImportUrl
                || (config.uwm.apiBaseUrl + '/loanOrigination/import'),
            brokerInfoUrl: secret.broker_info_url || config.uwm.brokerInfoUrl
                || (config.uwm.apiBaseUrl + '/rolodex/shops/user'),
            loanStatusUrl: secret.loan_status_url || config.uwm.loanStatusUrl
        }
    };
}

module.exports = config;
module.exports.getConfig = getConfig;
