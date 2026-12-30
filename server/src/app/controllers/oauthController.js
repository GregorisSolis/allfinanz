const express = require('express');
const authMiddleware = require('../middlewares/auth');
const {
    getIssuer,
    getConsentUrl,
    getAccessTtlSeconds,
    getRefreshTtlSeconds,
    getAuthorizationCodeTtlSeconds,
    getAuthorizationRequestTtlSeconds,
    getDefaultResource
} = require('../../core/oauth/config');
const { getJwks, signAccessToken, verifyAccessToken } = require('../../core/oauth/keys');
const {
    randomToken,
    sha256Hex,
    safeEqualStrings,
    isPkceChallengeFormat,
    verifyPkceS256
} = require('../../core/oauth/crypto');
const {
    SUPPORTED_SCOPES,
    parseScopes,
    validateRedirectUri,
    resolveResource,
    buildRedirectUrl,
    cleanClientName
} = require('../../core/oauth/validation');

class OAuthError extends Error {
    constructor(status, error, description) {
        super(description || error);
        this.status = status;
        this.error = error;
        this.description = description;
    }
}

function asyncRoute(handler) {
    return (req, res, next) => {
        Promise.resolve(handler(req, res, next)).catch(error => {
            if (res.headersSent) return next(error);

            if (error instanceof OAuthError) {
                return res.status(error.status).json({
                    error: error.error,
                    error_description: error.description
                });
            }

            console.error(`[oauth] ${req.method} ${req.path}: ${error.message}`);
            return res.status(500).json({
                error: 'server_error',
                error_description: 'Error interno del servidor OAuth.'
            });
        });
    };
}

function stringValue(value) {
    return typeof value === 'string' ? value : undefined;
}

function redirectError(res, redirectUri, state, error, description) {
    try {
        const url = buildRedirectUrl(redirectUri, {
            error,
            error_description: description,
            state,
            iss: getIssuer()
        });
        res.set('Cache-Control', 'no-store');
        return res.redirect(302, url);
    } catch {
        return res.status(400).json({
            error,
            error_description: description
        });
    }
}

function parseBasicAuthorization(header) {
    if (typeof header !== 'string' || !/^Basic\s+/i.test(header)) return null;

    try {
        const decoded = Buffer.from(header.replace(/^Basic\s+/i, ''), 'base64').toString('utf8');
        const separator = decoded.indexOf(':');
        if (separator < 0) return { invalid: true };

        const decodePart = value => {
            try {
                return decodeURIComponent(value.replace(/\+/g, ' '));
            } catch {
                return null;
            }
        };

        const clientId = decodePart(decoded.slice(0, separator));
        const clientSecret = decodePart(decoded.slice(separator + 1));
        if (!clientId || clientSecret === null) return { invalid: true };

        return { clientId, clientSecret };
    } catch {
        return { invalid: true };
    }
}

async function authenticateClient(req, store) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const basic = parseBasicAuthorization(req.headers.authorization);

    if (basic && basic.invalid) {
        throw new OAuthError(401, 'invalid_client', 'Autenticación de cliente inválida.');
    }

    const clientId = basic ? basic.clientId : stringValue(body.client_id);
    const clientSecret = basic ? basic.clientSecret : stringValue(body.client_secret);

    if (!clientId) {
        throw new OAuthError(401, 'invalid_client', 'client_id requerido.');
    }

    const client = await store.findClientById(clientId);
    if (!client) {
        throw new OAuthError(401, 'invalid_client', 'Cliente no registrado.');
    }

    const method = client.tokenEndpointAuthMethod || 'none';

    if (method === 'none') {
        if (clientSecret) {
            throw new OAuthError(401, 'invalid_client', 'Este cliente no usa secreto.');
        }
        return client;
    }

    if (!clientSecret) {
        throw new OAuthError(401, 'invalid_client', 'client_secret requerido.');
    }
    if (method === 'client_secret_basic' && !basic) {
        throw new OAuthError(401, 'invalid_client', 'Usa autenticación Basic.');
    }
    if (method === 'client_secret_post' && basic) {
        throw new OAuthError(401, 'invalid_client', 'Usa client_secret en el cuerpo.');
    }
    if (!client.clientSecretHash || !safeEqualStrings(sha256Hex(clientSecret), client.clientSecretHash)) {
        throw new OAuthError(401, 'invalid_client', 'client_secret inválido.');
    }

    return client;
}

function tokenResponse(accessToken, refreshToken, scopes) {
    return {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: getAccessTtlSeconds(),
        refresh_token: refreshToken,
        scope: scopes.join(' ')
    };
}

async function issueTokenPair({ store, client, userId, scopes, resource }) {
    const refreshToken = randomToken(32);
    const now = new Date();
    const familyId = randomToken(18);

    await store.createRefreshToken({
        tokenHash: sha256Hex(refreshToken),
        familyId,
        clientId: client.clientId,
        userId,
        scopes,
        resource,
        expiresAt: new Date(now.getTime() + getRefreshTtlSeconds() * 1000)
    });

    const accessToken = signAccessToken({
        userId,
        clientId: client.clientId,
        scopes,
        resource: resource || getDefaultResource()
    });
    const access = verifyAccessToken(accessToken);
    if (!access || typeof access.jti !== 'string' || !Number.isFinite(access.expiresAt)) {
        throw new Error('No se pudo registrar el access token emitido.');
    }
    await store.createAccessToken({
        jti: access.jti,
        familyId,
        clientId: client.clientId,
        userId,
        expiresAt: new Date(access.expiresAt * 1000)
    });

    return tokenResponse(accessToken, refreshToken, scopes);
}

async function revokeFamily(store, familyId, now) {
    await store.revokeRefreshFamily(familyId, now);
    await store.revokeAccessTokensByFamily(familyId, now);
}

function metadataHandler(req, res) {
    const issuer = getIssuer();

    res.set('Cache-Control', 'public, max-age=300');
    return res.json({
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        revocation_endpoint: `${issuer}/oauth/revoke`,
        introspection_endpoint: `${issuer}/oauth/introspect`,
        jwks_uri: `${issuer}/.well-known/jwks.json`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
        code_challenge_methods_supported: ['S256'],
        scopes_supported: SUPPORTED_SCOPES,
        authorization_response_iss_parameter_supported: true
    });
}

function jwksHandler(req, res) {
    try {
        res.set('Cache-Control', 'public, max-age=300');
        return res.json(getJwks());
    } catch (error) {
        console.error(`[oauth] GET /.well-known/jwks.json: ${error.message}`);
        return res.status(500).json({
            error: 'server_error',
            error_description: 'JWKS no configurado.'
        });
    }
}

function mountOAuth(app, store) {
    const router = express.Router();

    router.post('/register', asyncRoute(async (req, res) => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};

        if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length < 1 || body.redirect_uris.length > 10) {
            throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uris debe ser una lista de 1 a 10 URLs.');
        }

        const redirectUris = [];
        for (const uri of body.redirect_uris) {
            if (!validateRedirectUri(uri)) {
                throw new OAuthError(400, 'invalid_redirect_uri', 'redirect_uri inválida o no permitida.');
            }
            if (!redirectUris.includes(uri)) redirectUris.push(uri);
        }

        let grantTypes = ['authorization_code', 'refresh_token'];
        if (body.grant_types !== undefined) {
            const allowedGrantTypes = ['authorization_code', 'refresh_token'];
            if (
                !Array.isArray(body.grant_types) ||
                !body.grant_types.length ||
                body.grant_types.some(value => typeof value !== 'string' || !allowedGrantTypes.includes(value)) ||
                !body.grant_types.includes('authorization_code')
            ) {
                throw new OAuthError(400, 'invalid_client_metadata', 'grant_types no soportados.');
            }
            grantTypes = [...new Set(body.grant_types)];
        }

        if (body.response_types !== undefined) {
            if (
                !Array.isArray(body.response_types) ||
                !body.response_types.length ||
                body.response_types.some(value => value !== 'code')
            ) {
                throw new OAuthError(400, 'invalid_client_metadata', 'Solo se soporta response_types=["code"].');
            }
        }

        const authMethod = body.token_endpoint_auth_method === undefined
            ? 'none'
            : body.token_endpoint_auth_method;

        if (!['none', 'client_secret_post', 'client_secret_basic'].includes(authMethod)) {
            throw new OAuthError(400, 'invalid_client_metadata', 'token_endpoint_auth_method no soportado.');
        }

        let scopes = [...SUPPORTED_SCOPES];
        if (body.scope !== undefined) {
            const parsedScopes = parseScopes(body.scope, []);
            if (!parsedScopes || !parsedScopes.length) {
                throw new OAuthError(400, 'invalid_client_metadata', 'scope inválido.');
            }
            scopes = parsedScopes;
        }

        const clientId = randomToken(24);
        const clientSecret = authMethod === 'none' ? null : randomToken(32);

        const client = await store.createClient({
            clientId,
            clientSecretHash: clientSecret ? sha256Hex(clientSecret) : undefined,
            clientName: cleanClientName(body.client_name),
            redirectUris,
            grantTypes,
            responseTypes: ['code'],
            tokenEndpointAuthMethod: authMethod,
            scopes
        });

        const createdAt = client.createdAt ? new Date(client.createdAt) : new Date();

        res.status(201).json({
            client_id: client.clientId,
            client_id_issued_at: Math.floor(createdAt.getTime() / 1000),
            ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
            client_name: client.clientName,
            redirect_uris: client.redirectUris,
            grant_types: client.grantTypes,
            response_types: client.responseTypes,
            token_endpoint_auth_method: client.tokenEndpointAuthMethod,
            scope: client.scopes.join(' ')
        });
    }));

    router.get('/authorize', asyncRoute(async (req, res) => {
        const query = req.query || {};
        const clientId = stringValue(query.client_id);
        const redirectUri = stringValue(query.redirect_uri);

        if (!clientId) {
            throw new OAuthError(400, 'invalid_request', 'client_id requerido.');
        }

        const client = await store.findClientById(clientId);
        if (!client) {
            throw new OAuthError(400, 'invalid_client', 'Cliente no registrado.');
        }

        if (!redirectUri || !Array.isArray(client.redirectUris) || !client.redirectUris.includes(redirectUri)) {
            throw new OAuthError(400, 'invalid_request', 'redirect_uri no registrada.');
        }

        const state = stringValue(query.state);
        if (query.state !== undefined && state === undefined) {
            return redirectError(res, redirectUri, undefined, 'invalid_request', 'state inválido.');
        }

        const responseType = stringValue(query.response_type);
        if (responseType !== 'code') {
            return redirectError(res, redirectUri, state, 'unsupported_response_type', 'Solo se soporta response_type=code.');
        }
        if (!Array.isArray(client.responseTypes) || !client.responseTypes.includes('code')) {
            return redirectError(res, redirectUri, state, 'unsupported_response_type', 'El cliente no puede usar response_type=code.');
        }
        if (!Array.isArray(client.grantTypes) || !client.grantTypes.includes('authorization_code')) {
            return redirectError(res, redirectUri, state, 'unauthorized_client', 'El cliente no puede usar authorization_code.');
        }

        const codeChallenge = stringValue(query.code_challenge);
        const codeChallengeMethod = stringValue(query.code_challenge_method);
        if (!codeChallenge || !isPkceChallengeFormat(codeChallenge) || codeChallengeMethod !== 'S256') {
            return redirectError(res, redirectUri, state, 'invalid_request', 'PKCE con code_challenge_method=S256 es obligatorio.');
        }

        const scopes = parseScopes(stringValue(query.scope));
        if (!scopes) {
            return redirectError(res, redirectUri, state, 'invalid_scope', 'Alcance no soportado.');
        }
        if (!Array.isArray(client.scopes) || !scopes.every(scope => client.scopes.includes(scope))) {
            return redirectError(res, redirectUri, state, 'invalid_scope', 'El cliente no está autorizado para esos alcances.');
        }

        if (query.resource !== undefined && typeof query.resource !== 'string') {
            return redirectError(res, redirectUri, state, 'invalid_target', 'resource inválido.');
        }
        const resource = resolveResource(query.resource);
        if (!resource) {
            return redirectError(res, redirectUri, state, 'invalid_target', 'resource no permitido.');
        }

        const requestId = randomToken(24);
        await store.createRequest({
            requestId,
            clientId: client.clientId,
            redirectUri,
            scopes,
            state,
            codeChallenge,
            resource,
            expiresAt: new Date(Date.now() + getAuthorizationRequestTtlSeconds() * 1000)
        });

        const consentUrl = new URL(getConsentUrl());
        consentUrl.searchParams.set('request_id', requestId);

        res.set('Cache-Control', 'no-store');
        return res.redirect(302, consentUrl.toString());
    }));

    router.get(
        '/authorize/request/:requestId',
        authMiddleware.authenticateBearerOnly,
        asyncRoute(async (req, res) => {
            const requestId = stringValue(req.params.requestId);
            if (!requestId) {
                throw new OAuthError(400, 'invalid_request', 'request_id inválido.');
            }

            const pending = await store.findRequest(requestId, new Date());
            if (!pending) {
                throw new OAuthError(400, 'invalid_request', 'Solicitud de autorización expirada o inválida.');
            }

            const client = await store.findClientById(pending.clientId);
            if (!client) {
                throw new OAuthError(400, 'invalid_request', 'Cliente no encontrado.');
            }

            let redirectHost = '';
            try {
                redirectHost = new URL(pending.redirectUri).host;
            } catch {
                redirectHost = '';
            }

            res.set('Cache-Control', 'no-store');
            return res.json({
                request_id: pending.requestId,
                client_id: client.clientId,
                client_name: client.clientName || client.clientId,
                scopes: pending.scopes,
                redirect_uri: pending.redirectUri,
                redirect_host: redirectHost,
                resource: pending.resource,
                expires_at: pending.expiresAt
            });
        })
    );

    router.post(
        '/authorize/decision',
        authMiddleware.authenticateBearerOnly,
        asyncRoute(async (req, res) => {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const requestId = stringValue(body.request_id);
            const decision = stringValue(body.decision);

            if (!requestId || !['approve', 'deny'].includes(decision)) {
                throw new OAuthError(400, 'invalid_request', 'request_id y decision válidos son requeridos.');
            }

            const pending = await store.consumeRequest(requestId, new Date());
            if (!pending) {
                throw new OAuthError(400, 'invalid_request', 'Solicitud de autorización expirada o inválida.');
            }

            const client = await store.findClientById(pending.clientId);
            if (!client) {
                throw new OAuthError(400, 'invalid_request', 'Cliente no encontrado.');
            }

            res.set('Cache-Control', 'no-store');

            if (decision === 'deny') {
                const redirectUrl = buildRedirectUrl(pending.redirectUri, {
                    error: 'access_denied',
                    error_description: 'El usuario denegó la autorización.',
                    state: pending.state,
                    iss: getIssuer()
                });
                return res.json({ redirect_url: redirectUrl });
            }

            const code = randomToken(32);
            await store.createCode({
                codeHash: sha256Hex(code),
                clientId: client.clientId,
                userId: req.userId,
                redirectUri: pending.redirectUri,
                scopes: pending.scopes,
                codeChallenge: pending.codeChallenge,
                resource: pending.resource,
                expiresAt: new Date(Date.now() + getAuthorizationCodeTtlSeconds() * 1000)
            });

            const redirectUrl = buildRedirectUrl(pending.redirectUri, {
                code,
                state: pending.state,
                iss: getIssuer()
            });

            return res.json({ redirect_url: redirectUrl });
        })
    );

    router.post('/token', asyncRoute(async (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.set('Pragma', 'no-cache');

        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const grantType = stringValue(body.grant_type);

        if (!grantType) {
            throw new OAuthError(400, 'invalid_request', 'grant_type requerido.');
        }
        if (!['authorization_code', 'refresh_token'].includes(grantType)) {
            throw new OAuthError(400, 'unsupported_grant_type', 'grant_type no soportado.');
        }

        const client = await authenticateClient(req, store);

        if (grantType === 'authorization_code') {
            const code = stringValue(body.code);
            const codeVerifier = stringValue(body.code_verifier);
            const redirectUri = stringValue(body.redirect_uri);

            if (!code || !codeVerifier || !redirectUri) {
                throw new OAuthError(400, 'invalid_request', 'code, code_verifier y redirect_uri son requeridos.');
            }

            let requestedResource;
            if (body.resource !== undefined) {
                if (typeof body.resource !== 'string' || !body.resource.trim()) {
                    throw new OAuthError(400, 'invalid_target', 'resource inválido.');
                }
                requestedResource = resolveResource(body.resource);
                if (!requestedResource) {
                    throw new OAuthError(400, 'invalid_target', 'resource no permitido.');
                }
            }

            const codeRecord = await store.consumeCode({
                codeHash: sha256Hex(code),
                now: new Date()
            });

            if (!codeRecord) {
                throw new OAuthError(400, 'invalid_grant', 'Código de autorización inválido o expirado.');
            }
            if (codeRecord.clientId !== client.clientId) {
                throw new OAuthError(400, 'invalid_grant', 'Código de autorización inválido.');
            }
            if (codeRecord.redirectUri !== redirectUri) {
                throw new OAuthError(400, 'invalid_grant', 'redirect_uri no coincide.');
            }
            if (!verifyPkceS256(codeVerifier, codeRecord.codeChallenge)) {
                throw new OAuthError(400, 'invalid_grant', 'code_verifier inválido.');
            }
            if (requestedResource && requestedResource !== codeRecord.resource) {
                throw new OAuthError(400, 'invalid_target', 'resource no coincide con la autorización.');
            }
            if (!codeRecord.resource || !resolveResource(codeRecord.resource)) {
                throw new OAuthError(400, 'invalid_target', 'resource no permitido.');
            }

            const response = await issueTokenPair({
                store,
                client,
                userId: codeRecord.userId,
                scopes: codeRecord.scopes,
                resource: codeRecord.resource
            });

            return res.json(response);
        }

        const refreshToken = stringValue(body.refresh_token);
        if (!refreshToken) {
            throw new OAuthError(400, 'invalid_request', 'refresh_token requerido.');
        }
        if (body.scope !== undefined && (typeof body.scope !== 'string' || !body.scope.trim())) {
            throw new OAuthError(400, 'invalid_scope', 'Alcance inválido.');
        }
        if (body.resource !== undefined && (typeof body.resource !== 'string' || !body.resource.trim())) {
            throw new OAuthError(400, 'invalid_target', 'resource inválido.');
        }

        const requestedResource = body.resource !== undefined ? resolveResource(body.resource) : undefined;
        if (body.resource !== undefined && !requestedResource) {
            throw new OAuthError(400, 'invalid_target', 'resource no permitido.');
        }

        const now = new Date();
        const tokenHash = sha256Hex(refreshToken);
        const existing = await store.findRefreshTokenByHash(tokenHash);

        if (!existing) {
            throw new OAuthError(400, 'invalid_grant', 'refresh_token inválido o expirado.');
        }
        if (existing.clientId !== client.clientId) {
            throw new OAuthError(400, 'invalid_grant', 'refresh_token inválido.');
        }
        if (existing.revokedAt) {
            await store.revokeRefreshFamily(existing.familyId, now);
            throw new OAuthError(400, 'invalid_grant', 'refresh_token reutilizado o revocado.');
        }
        if (!existing.expiresAt || new Date(existing.expiresAt).getTime() <= now.getTime()) {
            throw new OAuthError(400, 'invalid_grant', 'refresh_token expirado.');
        }
        if (!existing.resource || !resolveResource(existing.resource)) {
            throw new OAuthError(400, 'invalid_target', 'resource inválido.');
        }
        if (requestedResource && requestedResource !== existing.resource) {
            throw new OAuthError(400, 'invalid_target', 'resource no coincide con la autorización.');
        }

        let scopes = existing.scopes;
        if (body.scope !== undefined) {
            const parsedScopes = parseScopes(body.scope);
            if (!parsedScopes || !parsedScopes.every(scope => existing.scopes.includes(scope))) {
                throw new OAuthError(400, 'invalid_scope', 'El alcance solicitado excede el original.');
            }
            scopes = parsedScopes;
        }

        const newRefreshToken = randomToken(32);
        const newTokenHash = sha256Hex(newRefreshToken);
        const rotated = await store.rotateRefreshToken({
            tokenHash,
            now,
            replacedByHash: newTokenHash
        });

        if (!rotated) {
            await store.revokeRefreshFamily(existing.familyId, now);
            throw new OAuthError(400, 'invalid_grant', 'refresh_token reutilizado o revocado.');
        }

        await store.createRefreshToken({
            tokenHash: newTokenHash,
            familyId: existing.familyId,
            clientId: existing.clientId,
            userId: existing.userId,
            scopes,
            resource: existing.resource,
            expiresAt: new Date(now.getTime() + getRefreshTtlSeconds() * 1000)
        });

        const accessToken = signAccessToken({
            userId: existing.userId,
            clientId: existing.clientId,
            scopes,
            resource: existing.resource
        });
        const access = verifyAccessToken(accessToken);
        if (!access || typeof access.jti !== 'string' || !Number.isFinite(access.expiresAt)) {
            throw new Error('No se pudo registrar el access token emitido.');
        }
        await store.createAccessToken({
            jti: access.jti,
            familyId: existing.familyId,
            clientId: existing.clientId,
            userId: existing.userId,
            expiresAt: new Date(access.expiresAt * 1000)
        });

        return res.json(tokenResponse(accessToken, newRefreshToken, scopes));
    }));

    router.post('/revoke', asyncRoute(async (req, res) => {
        res.set('Cache-Control', 'no-store');

        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const client = await authenticateClient(req, store);
        const token = stringValue(body.token);

        if (!token) {
            throw new OAuthError(400, 'invalid_request', 'token requerido.');
        }

        const record = await store.findRefreshTokenByHash(sha256Hex(token));
        if (record && record.clientId === client.clientId) {
            await revokeFamily(store, record.familyId, new Date());
        } else {
            const access = verifyAccessToken(token);
            if (access && access.clientId === client.clientId && typeof access.jti === 'string' && Number.isFinite(access.expiresAt)) {
                const resource = resolveResource(Array.isArray(access.audience) ? access.audience[0] : access.audience);
                if (resource) {
                    const now = new Date();
                    await store.revokeAccessToken({
                        jti: access.jti,
                        clientId: client.clientId,
                        userId: access.userId,
                        expiresAt: new Date(access.expiresAt * 1000),
                        revokedAt: now
                    });
                    const accessRecord = await store.findAccessTokenByJti(access.jti);
                    if (accessRecord && accessRecord.clientId === client.clientId) {
                        await revokeFamily(store, accessRecord.familyId, now);
                    } else {
                        await store.revokeRefreshFamiliesForClientUser(access.userId, client.clientId, now);
                    }
                }
            }
        }

        return res.status(200).end();
    }));

    router.post('/introspect', asyncRoute(async (req, res) => {
        res.set('Cache-Control', 'no-store');

        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const authorization = req.headers.authorization;
        const bearer = typeof authorization === 'string' ? /^Bearer\s+(.+)$/i.exec(authorization.trim())?.[1] : undefined;
        const token = stringValue(body.token) || bearer;
        const access = token ? verifyAccessToken(token) : null;
        if (!access || typeof access.jti !== 'string' || !Number.isFinite(access.expiresAt)) {
            return res.json({ active: false });
        }

        const audiences = Array.isArray(access.audience) ? access.audience : [access.audience];
        const validAudience = audiences.some((audience) => Boolean(resolveResource(audience)));
        if (!validAudience || await store.isAccessTokenRevoked(access.jti)) {
            return res.json({ active: false });
        }

        return res.json({ active: true });
    }));

    app.use('/oauth', router);
    app.get('/.well-known/oauth-authorization-server', metadataHandler);
    app.get('/.well-known/jwks.json', jwksHandler);
}

module.exports = app => {
    const store = require('../../core/oauth/mongoStore');
    mountOAuth(app, store);
};
module.exports.mountOAuth = mountOAuth;
