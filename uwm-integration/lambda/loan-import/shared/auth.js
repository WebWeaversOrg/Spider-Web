// src/shared/auth.js

'use strict';

const http = require('./http');
const { getConfig } = require('./config');

/**
 * Creates a new access token using password grant.
 * Reads credentials from Secrets Manager (via config).
 *
 * @returns {Promise<object>} Raw token response (has .access_token etc.)
 */
async function getAccessToken() {
    if (process.env.NODE_ENV === 'development') {
        console.warn('Mocking UWM Access Token for development');
        return {
            accessToken: 'mock-access-token-12345',
            refreshToken: 'mock-refresh-token-67890',
            tokenType: 'bearer',
            expiresIn: 3600
        };
    }

    const cfg = await getConfig();

    const body = new URLSearchParams({
        grant_type: 'password',
        username: cfg.uwm.username,
        password: cfg.uwm.password,
        client_id: cfg.uwm.clientId,
        client_secret: cfg.uwm.clientSecret,
        scope: cfg.uwm.scope
    }).toString();

    const response = await http.post(cfg.uwm.tokenUrl, body, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });

    return response.data;
}

/**
 * Refreshes an access token using a refresh token.
 *
 * @param {string} refreshToken
 * @returns {Promise<object>}
 */
async function refreshAccessToken(refreshToken) {
    const cfg = await getConfig();

    const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: cfg.uwm.clientId,
        client_secret: cfg.uwm.clientSecret
    }).toString();

    const response = await http.post(cfg.uwm.tokenUrl, body, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });

    return response.data;
}

module.exports = { getAccessToken, refreshAccessToken };
