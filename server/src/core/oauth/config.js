const DEFAULT_ACCESS_TOKEN_TTL = 900;
const DEFAULT_REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60;
const DEFAULT_AUTHORIZATION_CODE_TTL = 300;
const DEFAULT_AUTHORIZATION_REQUEST_TTL = 600;

function parsePositiveInt(value, fallback) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function trimTrailingSlash(value) {
    return String(value).trim().replace(/\/+$/, '');
}

function getIssuer() {
    return trimTrailingSlash(process.env.OAUTH_ISSUER || process.env.APP_URL || 'http://localhost:8080');
}

function getConsentUrl() {
    const fallback = process.env.NODE_ENV === 'production'
        ? 'https://allfinanz.web.app/oauth/authorize'
        : 'http://localhost:5173/oauth/authorize';

    return (process.env.OAUTH_CONSENT_URL || fallback).trim();
}

function getAccessTtlSeconds() {
    return parsePositiveInt(process.env.OAUTH_ACCESS_TOKEN_TTL, DEFAULT_ACCESS_TOKEN_TTL);
}

function getRefreshTtlSeconds() {
    return parsePositiveInt(process.env.OAUTH_REFRESH_TOKEN_TTL, DEFAULT_REFRESH_TOKEN_TTL);
}

function getAuthorizationCodeTtlSeconds() {
    return parsePositiveInt(process.env.OAUTH_CODE_TTL, DEFAULT_AUTHORIZATION_CODE_TTL);
}

function getAuthorizationRequestTtlSeconds() {
    return parsePositiveInt(process.env.OAUTH_REQUEST_TTL, DEFAULT_AUTHORIZATION_REQUEST_TTL);
}

function normalizeResource(value) {
    if (typeof value !== 'string' || !value.trim()) return null;

    const trimmed = value.trim();
    if (trimmed.length > 2048) return null;

    try {
        const url = new URL(trimmed);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        if (url.hash || url.username || url.password) return null;
        return trimmed.replace(/\/+$/, '');
    } catch {
        return null;
    }
}

function getAllowedResources() {
    const issuerResource = normalizeResource(getIssuer());
    const configured = (process.env.OAUTH_ALLOWED_RESOURCES || '')
        .split(',')
        .map(value => normalizeResource(value))
        .filter(Boolean);

    const resources = [];
    for (const resource of [...configured, issuerResource]) {
        if (resource && !resources.includes(resource)) {
            resources.push(resource);
        }
    }

    return resources;
}

function getDefaultResource() {
    return normalizeResource(getIssuer());
}

function defaultScope() {
    return ['allfinanz:read'];
}

module.exports = {
    getIssuer,
    getConsentUrl,
    getAccessTtlSeconds,
    getRefreshTtlSeconds,
    getAuthorizationCodeTtlSeconds,
    getAuthorizationRequestTtlSeconds,
    normalizeResource,
    getAllowedResources,
    getDefaultResource,
    defaultScope
};
