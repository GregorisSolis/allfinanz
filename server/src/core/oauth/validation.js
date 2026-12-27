const { getAllowedResources, getDefaultResource, normalizeResource, defaultScope } = require('./config');

const SUPPORTED_SCOPES = ['allfinanz:read', 'allfinanz:write'];

function parseScopes(scope, fallback = defaultScope()) {
    if (scope === undefined || scope === null || scope === '') return [...fallback];
    if (typeof scope !== 'string') return null;

    const requested = [...new Set(scope.trim().split(/\s+/).filter(Boolean))];
    if (!requested.length) return [...fallback];
    if (requested.some(value => !SUPPORTED_SCOPES.includes(value))) return null;

    return SUPPORTED_SCOPES.filter(value => requested.includes(value));
}

function isLoopbackHost(hostname) {
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function validateRedirectUri(value) {
    if (typeof value !== 'string' || !value || value.length > 2048) return false;

    try {
        const url = new URL(value);
        if (url.username || url.password || url.hash) return false;
        if (url.protocol === 'https:') return Boolean(url.hostname);
        if (url.protocol === 'http:') return isLoopbackHost(url.hostname);
        return false;
    } catch {
        return false;
    }
}

function isAllowedResource(resource) {
    const normalized = typeof resource === 'string' ? resource : normalizeResource(resource);
    if (!normalized) return false;
    return getAllowedResources().includes(normalized);
}

function resolveResource(value) {
    if (value === undefined || value === null) return getDefaultResource();
    const normalized = normalizeResource(value);
    if (!normalized || !isAllowedResource(normalized)) return null;
    return normalized;
}

function buildRedirectUrl(redirectUri, params) {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
            url.searchParams.set(key, String(value));
        }
    }
    return url.toString();
}

function cleanClientName(value, fallback = 'Cliente MCP') {
    if (typeof value !== 'string') return fallback;
    const cleaned = value.trim().replace(/\s+/g, ' ').slice(0, 120);
    return cleaned || fallback;
}

module.exports = {
    SUPPORTED_SCOPES,
    parseScopes,
    validateRedirectUri,
    isAllowedResource,
    resolveResource,
    buildRedirectUrl,
    cleanClientName,
    normalizeResource
};
