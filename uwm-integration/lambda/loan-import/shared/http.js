// src/shared/http.js

'use strict';

/**
 * Shared HTTP client wrapping axios with sensible defaults.
 *
 * Every Lambda in this project uses this module for outbound HTTP calls.
 * Centralizing here ensures consistent timeout, error handling, and logging.
 */

const axios = require('axios');
const config = require('./config');

const client = axios.create({
    timeout: config.uwm.timeoutMs || 30000
});

/**
 * Performs an HTTP GET request.
 *
 * @param {string} url
 * @param {import('axios').AxiosRequestConfig} [opts]
 * @returns {Promise<import('axios').AxiosResponse>}
 */
function get(url, opts = {}) {
    return client.get(url, opts);
}

/**
 * Performs an HTTP POST request.
 *
 * @param {string} url
 * @param {*} data - Request body
 * @param {import('axios').AxiosRequestConfig} [opts]
 * @returns {Promise<import('axios').AxiosResponse>}
 */
function post(url, data, opts = {}) {
    return client.post(url, data, opts);
}

/**
 * Performs an HTTP PUT request.
 *
 * @param {string} url
 * @param {*} data - Request body
 * @param {import('axios').AxiosRequestConfig} [opts]
 * @returns {Promise<import('axios').AxiosResponse>}
 */
function put(url, data, opts = {}) {
    return client.put(url, data, opts);
}

/**
 * Performs an HTTP PATCH request.
 *
 * @param {string} url
 * @param {*} data - Request body
 * @param {import('axios').AxiosRequestConfig} [opts]
 * @returns {Promise<import('axios').AxiosResponse>}
 */
function patch(url, data, opts = {}) {
    return client.patch(url, data, opts);
}

module.exports = { get, post, put, patch, client };
