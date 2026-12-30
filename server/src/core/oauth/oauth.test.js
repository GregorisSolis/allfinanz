const crypto = require('node:crypto');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { mountOAuth } = require('../../app/controllers/oauthController');
const authMiddleware = require('../../app/middlewares/auth');
const { signAccessToken, verifyAccessToken, getJwks } = require('./keys');
const { validateRedirectUri, parseScopes } = require('./validation');
const { verifyPkceS256, isPkceChallengeFormat } = require('./crypto');

const ISSUER = 'https://allfinanz.test';
const CONSENT_URL = 'https://web.allfinanz.test/oauth/authorize';
const LEGACY_SECRET = 'legacy-secret-test';
const USER_ID = '507f1f77bcf86cd799439011';
const REDIRECT_URI = 'http://127.0.0.1:43123/callback';

function createMemoryStore() {
    const clients = new Map();
    const requests = new Map();
    const codes = new Map();
    const refreshTokens = new Map();
    const accessTokens = new Map();
    const accessTokenRevocations = new Map();

    return {
        state: { clients, requests, codes, refreshTokens, accessTokens, accessTokenRevocations },

        async createClient(data) {
            const doc = {
                ...data,
                redirectUris: [...(data.redirectUris || [])],
                grantTypes: [...(data.grantTypes || [])],
                responseTypes: [...(data.responseTypes || [])],
                scopes: [...(data.scopes || [])],
                createdAt: new Date()
            };
            clients.set(doc.clientId, doc);
            return doc;
        },

        async findClientById(clientId) {
            return clients.get(clientId) || null;
        },

        async createRequest(data) {
            const doc = { ...data, scopes: [...data.scopes] };
            requests.set(doc.requestId, doc);
            return doc;
        },

        async findRequest(requestId, now) {
            const doc = requests.get(requestId);
            if (!doc || new Date(doc.expiresAt).getTime() <= now.getTime()) return null;
            return doc;
        },

        async consumeRequest(requestId, now) {
            const doc = await this.findRequest(requestId, now);
            if (!doc) return null;
            requests.delete(requestId);
            return doc;
        },

        async createCode(data) {
            const doc = { ...data, scopes: [...data.scopes] };
            codes.set(doc.codeHash, doc);
            return doc;
        },

        async consumeCode({ codeHash, now }) {
            const doc = codes.get(codeHash);
            if (!doc || doc.usedAt || new Date(doc.expiresAt).getTime() <= now.getTime()) return null;
            doc.usedAt = now;
            return doc;
        },

        async createRefreshToken(data) {
            const doc = { ...data, scopes: [...data.scopes] };
            refreshTokens.set(doc.tokenHash, doc);
            return doc;
        },

        async createAccessToken(data) {
            const doc = { ...data };
            accessTokens.set(doc.jti, doc);
            return doc;
        },

        async findAccessTokenByJti(jti) {
            return accessTokens.get(jti) || null;
        },

        async revokeAccessTokensByFamily(familyId, now) {
            for (const doc of accessTokens.values()) {
                if (doc.familyId === familyId && !doc.revokedAt && doc.expiresAt > now) doc.revokedAt = now;
            }
        },

        async revokeRefreshFamiliesForClientUser(userId, clientId, now) {
            const familyIds = new Set();
            for (const doc of refreshTokens.values()) {
                if (String(doc.userId) === String(userId) && doc.clientId === clientId && !doc.revokedAt && doc.expiresAt > now) {
                    doc.revokedAt = now;
                    familyIds.add(doc.familyId);
                }
            }
            for (const doc of accessTokens.values()) {
                if (familyIds.has(doc.familyId) && !doc.revokedAt) doc.revokedAt = now;
            }
            return [...familyIds];
        },

        async findRefreshTokenByHash(tokenHash) {
            return refreshTokens.get(tokenHash) || null;
        },

        async rotateRefreshToken({ tokenHash, now, replacedByHash }) {
            const doc = refreshTokens.get(tokenHash);
            if (!doc || doc.revokedAt || new Date(doc.expiresAt).getTime() <= now.getTime()) return null;
            doc.revokedAt = now;
            doc.replacedByHash = replacedByHash;
            return doc;
        },

        async revokeRefreshFamily(familyId, now) {
            for (const doc of refreshTokens.values()) {
                if (doc.familyId === familyId && !doc.revokedAt) {
                    doc.revokedAt = now;
                }
            }
        },

        async revokeAccessToken(data) {
            if (!accessTokenRevocations.has(data.jti)) accessTokenRevocations.set(data.jti, { ...data });
            return accessTokenRevocations.get(data.jti);
        },

        async isAccessTokenRevoked(jti, now = new Date()) {
            const denied = accessTokenRevocations.get(jti);
            const access = accessTokens.get(jti);
            return Boolean(
                (denied && denied.expiresAt > now) ||
                (access?.revokedAt && access.expiresAt > now)
            );
        }
    };
}

function buildApp(store) {
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    mountOAuth(app, store);

    app.get('/protected', authMiddleware, (req, res) => {
        res.json({ ok: true, auth: req.auth });
    });
    app.post('/protected', authMiddleware, (req, res) => {
        res.json({ ok: true, auth: req.auth });
    });

    return app;
}

function makePkce() {
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
}

function legacyToken() {
    return jwt.sign({ id: USER_ID }, LEGACY_SECRET, { expiresIn: 3600 });
}

function bearer(token) {
    return { Authorization: `Bearer ${token}` };
}

async function registerClient(app, overrides = {}) {
    const response = await request(app)
        .post('/oauth/register')
        .send({
            client_name: 'MCP Test',
            redirect_uris: [REDIRECT_URI],
            ...overrides
        });

    expect(response.status).toBe(201);
    return response.body;
}

async function getAuthorizationRequest(app, clientId, pkce, overrides = {}) {
    const response = await request(app)
        .get('/oauth/authorize')
        .query({
            response_type: 'code',
            client_id: clientId,
            redirect_uri: REDIRECT_URI,
            code_challenge: pkce.challenge,
            code_challenge_method: 'S256',
            state: 'state-123',
            scope: 'allfinanz:read allfinanz:write',
            ...overrides
        });

    expect(response.status).toBe(302);
    const consent = new URL(response.headers.location);
    expect(`${consent.origin}${consent.pathname}`).toBe(CONSENT_URL);
    return { requestId: consent.searchParams.get('request_id'), consentUrl: consent };
}

async function approveAuthorization(app, requestId, token = legacyToken()) {
    const response = await request(app)
        .post('/oauth/authorize/decision')
        .set(bearer(token))
        .send({ request_id: requestId, decision: 'approve' });

    expect(response.status).toBe(200);
    return new URL(response.body.redirect_url);
}

async function exchangeCode(app, clientId, code, verifier, extra = {}) {
    return request(app)
        .post('/oauth/token')
        .type('form')
        .send({
            grant_type: 'authorization_code',
            code,
            redirect_uri: REDIRECT_URI,
            code_verifier: verifier,
            client_id: clientId,
            ...extra
        });
}

async function issueTokens(app, clientId, scopes = 'allfinanz:read allfinanz:write') {
    const pkce = makePkce();
    const { requestId, consentUrl } = await getAuthorizationRequest(app, clientId, pkce, { scope: scopes });
    expect(consentUrl.searchParams.get('request_id')).toBe(requestId);
    const redirect = await approveAuthorization(app, requestId);
    const code = redirect.searchParams.get('code');
    expect(code).toBeTruthy();
    const response = await exchangeCode(app, clientId, code, pkce.verifier);
    expect(response.status).toBe(200);
    return response.body;
}

beforeAll(() => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    process.env.OAUTH_PRIVATE_KEY = privateKey;
    process.env.OAUTH_PUBLIC_KEY = publicKey;
    process.env.OAUTH_ISSUER = ISSUER;
    process.env.OAUTH_CONSENT_URL = CONSENT_URL;
    process.env.SECRET_APP = LEGACY_SECRET;
    delete process.env.OAUTH_ALLOWED_RESOURCES;
});

describe('validación OAuth', () => {
    test('acepta redirect URIs https y loopback, y rechaza el resto', () => {
        expect(validateRedirectUri('https://claude.ai/api/mcp/auth_callback')).toBe(true);
        expect(validateRedirectUri('http://127.0.0.1:43123/callback')).toBe(true);
        expect(validateRedirectUri('http://localhost:3000/cb')).toBe(true);
        expect(validateRedirectUri('http://evil.example/callback')).toBe(false);
        expect(validateRedirectUri('https://claude.ai/callback#frag')).toBe(false);
        expect(validateRedirectUri('javascript:alert(1)')).toBe(false);
        expect(validateRedirectUri('https://user:pass@claude.ai/callback')).toBe(false);
    });

    test('normaliza alcances soportados y rechaza desconocidos', () => {
        expect(parseScopes(undefined)).toEqual(['allfinanz:read']);
        expect(parseScopes('allfinanz:write allfinanz:read')).toEqual(['allfinanz:read', 'allfinanz:write']);
        expect(parseScopes('allfinanz:read allfinanz:read')).toEqual(['allfinanz:read']);
        expect(parseScopes('allfinanz:admin')).toBeNull();
    });

    test('valida PKCE S256', () => {
        const pkce = makePkce();
        expect(isPkceChallengeFormat(pkce.challenge)).toBe(true);
        expect(verifyPkceS256(pkce.verifier, pkce.challenge)).toBe(true);
        expect(verifyPkceS256(`${pkce.verifier}x`, pkce.challenge)).toBe(false);
        expect(verifyPkceS256('short', pkce.challenge)).toBe(false);
    });
});

describe('endpoints OAuth 2.1', () => {
    test('publica metadata y JWKS', async () => {
        const store = createMemoryStore();
        const app = buildApp(store);

        const metadata = await request(app).get('/.well-known/oauth-authorization-server');
        expect(metadata.status).toBe(200);
        expect(metadata.body).toMatchObject({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/oauth/authorize`,
            token_endpoint: `${ISSUER}/oauth/token`,
            registration_endpoint: `${ISSUER}/oauth/register`,
            revocation_endpoint: `${ISSUER}/oauth/revoke`,
            jwks_uri: `${ISSUER}/.well-known/jwks.json`,
            code_challenge_methods_supported: ['S256']
        });
        expect(metadata.body.scopes_supported).toEqual(['allfinanz:read', 'allfinanz:write']);
        expect(metadata.body.token_endpoint_auth_methods_supported).toContain('none');

        const jwks = await request(app).get('/.well-known/jwks.json');
        expect(jwks.status).toBe(200);
        expect(jwks.body.keys).toHaveLength(1);
        expect(jwks.body.keys[0]).toMatchObject({ kty: 'RSA', alg: 'RS256', use: 'sig' });
        expect(getJwks().keys[0].kid).toBe(jwks.body.keys[0].kid);
    });

    test('registra clientes con DCR y rechaza metadata inválida', async () => {
        const store = createMemoryStore();
        const app = buildApp(store);

        const invalidRedirect = await request(app)
            .post('/oauth/register')
            .send({ redirect_uris: ['http://evil.example/callback'] });
        expect(invalidRedirect.status).toBe(400);
        expect(invalidRedirect.body.error).toBe('invalid_redirect_uri');

        const client = await registerClient(app);
        expect(client.client_id).toBeTruthy();
        expect(client.client_secret).toBeUndefined();
        expect(client.token_endpoint_auth_method).toBe('none');
        expect(client.scope).toBe('allfinanz:read allfinanz:write');

        const confidential = await registerClient(app, {
            token_endpoint_auth_method: 'client_secret_post'
        });
        expect(confidential.client_secret).toBeTruthy();
        expect(confidential.token_endpoint_auth_method).toBe('client_secret_post');
    });

    test('completa authorization code + PKCE y no reutiliza el code', async () => {
        const store = createMemoryStore();
        const app = buildApp(store);
        const client = await registerClient(app);
        const pkce = makePkce();

        const { requestId, consentUrl } = await getAuthorizationRequest(app, client.client_id, pkce);
        expect(consentUrl.searchParams.get('request_id')).toBe(requestId);

        const unauthInfo = await request(app).get(`/oauth/authorize/request/${requestId}`);
        expect(unauthInfo.status).toBe(401);

        const info = await request(app)
            .get(`/oauth/authorize/request/${requestId}`)
            .set(bearer(legacyToken()));
        expect(info.status).toBe(200);
        expect(info.body).toMatchObject({
            client_id: client.client_id,
            client_name: 'MCP Test',
            scopes: ['allfinanz:read', 'allfinanz:write'],
            redirect_host: '127.0.0.1:43123'
        });

        const unauthDecision = await request(app)
            .post('/oauth/authorize/decision')
            .send({ request_id: requestId, decision: 'approve' });
        expect(unauthDecision.status).toBe(401);

        const redirect = await approveAuthorization(app, requestId);
        expect(redirect.origin).toBe('http://127.0.0.1:43123');
        expect(redirect.pathname).toBe('/callback');
        expect(redirect.searchParams.get('state')).toBe('state-123');
        expect(redirect.searchParams.get('iss')).toBe(ISSUER);
        const code = redirect.searchParams.get('code');
        expect(code).toBeTruthy();

        const secondDecision = await request(app)
            .post('/oauth/authorize/decision')
            .set(bearer(legacyToken()))
            .send({ request_id: requestId, decision: 'approve' });
        expect(secondDecision.status).toBe(400);

        const tokenResponse = await exchangeCode(app, client.client_id, code, pkce.verifier);
        expect(tokenResponse.status).toBe(200);
        expect(tokenResponse.headers['cache-control']).toBe('no-store');
        expect(tokenResponse.body).toMatchObject({
            token_type: 'Bearer',
            expires_in: 900,
            scope: 'allfinanz:read allfinanz:write'
        });
        expect(tokenResponse.body.access_token).toBeTruthy();
        expect(tokenResponse.body.refresh_token).toBeTruthy();

        const verified = verifyAccessToken(tokenResponse.body.access_token);
        expect(verified).toMatchObject({
            userId: USER_ID,
            clientId: client.client_id,
            scopes: ['allfinanz:read', 'allfinanz:write'],
            audience: ISSUER
        });

        const replay = await exchangeCode(app, client.client_id, code, pkce.verifier);
        expect(replay.status).toBe(400);
        expect(replay.body.error).toBe('invalid_grant');
    });

    test('rechaza un code_verifier incorrecto y quema el code', async () => {
        const store = createMemoryStore();
        const app = buildApp(store);
        const client = await registerClient(app);
        const pkce = makePkce();
        const { requestId } = await getAuthorizationRequest(app, client.client_id, pkce);
        const redirect = await approveAuthorization(app, requestId);
        const code = redirect.searchParams.get('code');

        const badVerifier = crypto.randomBytes(48).toString('base64url');
        const failed = await exchangeCode(app, client.client_id, code, badVerifier);
        expect(failed.status).toBe(400);
        expect(failed.body.error).toBe('invalid_grant');

        const retry = await exchangeCode(app, client.client_id, code, pkce.verifier);
        expect(retry.status).toBe(400);
        expect(retry.body.error).toBe('invalid_grant');
    });

    test('valida redirect_uri, PKCE, scope y response_type en authorize', async () => {
        const store = createMemoryStore();
        const app = buildApp(store);
        const client = await registerClient(app);
        const pkce = makePkce();

        const badRedirect = await request(app)
            .get('/oauth/authorize')
            .query({ response_type: 'code', client_id: client.client_id, redirect_uri: 'https://evil.example/cb' });
        expect(badRedirect.status).toBe(400);
        expect(badRedirect.body.error).toBe('invalid_request');

        const badResponseType = await request(app)
            .get('/oauth/authorize')
            .query({
                response_type: 'token',
                client_id: client.client_id,
                redirect_uri: REDIRECT_URI,
                code_challenge: pkce.challenge,
                code_challenge_method: 'S256',
                state: 'abc'
            });
        expect(badResponseType.status).toBe(302);
        const responseTypeError = new URL(badResponseType.headers.location);
        expect(responseTypeError.searchParams.get('error')).toBe('unsupported_response_type');
        expect(responseTypeError.searchParams.get('state')).toBe('abc');
        expect(responseTypeError.searchParams.get('iss')).toBe(ISSUER);

        const missingPkce = await request(app)
            .get('/oauth/authorize')
            .query({
                response_type: 'code',
                client_id: client.client_id,
                redirect_uri: REDIRECT_URI
            });
        expect(missingPkce.status).toBe(302);
        expect(new URL(missingPkce.headers.location).searchParams.get('error')).toBe('invalid_request');

        const invalidScope = await request(app)
            .get('/oauth/authorize')
            .query({
                response_type: 'code',
                client_id: client.client_id,
                redirect_uri: REDIRECT_URI,
                code_challenge: pkce.challenge,
                code_challenge_method: 'S256',
                scope: 'allfinanz:admin'
            });
        expect(invalidScope.status).toBe(302);
        expect(new URL(invalidScope.headers.location).searchParams.get('error')).toBe('invalid_scope');
    });

    test('rota refresh tokens y revoca la familia si hay reuso', async () => {
        const store = createMemoryStore();
        const app = buildApp(store);
        const client = await registerClient(app);
        const tokens = await issueTokens(app, client.client_id);

        const refreshed = await request(app)
            .post('/oauth/token')
            .type('form')
            .send({
                grant_type: 'refresh_token',
                refresh_token: tokens.refresh_token,
                client_id: client.client_id,
                scope: 'allfinanz:read'
            });
        expect(refreshed.status).toBe(200);
        expect(refreshed.body.access_token).not.toBe(tokens.access_token);
        expect(refreshed.body.refresh_token).not.toBe(tokens.refresh_token);
        expect(refreshed.body.scope).toBe('allfinanz:read');

        const reused = await request(app)
            .post('/oauth/token')
            .type('form')
            .send({
                grant_type: 'refresh_token',
                refresh_token: tokens.refresh_token,
                client_id: client.client_id
            });
        expect(reused.status).toBe(400);
        expect(reused.body.error).toBe('invalid_grant');

        const familyRevoked = await request(app)
            .post('/oauth/token')
            .type('form')
            .send({
                grant_type: 'refresh_token',
                refresh_token: refreshed.body.refresh_token,
                client_id: client.client_id
            });
        expect(familyRevoked.status).toBe(400);
        expect(familyRevoked.body.error).toBe('invalid_grant');
    });

    test('revoca refresh tokens', async () => {
        const store = createMemoryStore();
        const app = buildApp(store);
        const client = await registerClient(app);
        const tokens = await issueTokens(app, client.client_id);

        const revoke = await request(app)
            .post('/oauth/revoke')
            .type('form')
            .send({ token: tokens.refresh_token, client_id: client.client_id });
        expect(revoke.status).toBe(200);

        const refresh = await request(app)
            .post('/oauth/token')
            .type('form')
            .send({
                grant_type: 'refresh_token',
                refresh_token: tokens.refresh_token,
                client_id: client.client_id
            });
        expect(refresh.status).toBe(400);
        expect(refresh.body.error).toBe('invalid_grant');
    });

    test('autentica clientes confidenciales con client_secret_post', async () => {
        const store = createMemoryStore();
        const app = buildApp(store);
        const client = await registerClient(app, {
            token_endpoint_auth_method: 'client_secret_post'
        });
        const pkce = makePkce();
        const { requestId } = await getAuthorizationRequest(app, client.client_id, pkce);
        const redirect = await approveAuthorization(app, requestId);
        const code = redirect.searchParams.get('code');

        const missingSecret = await exchangeCode(app, client.client_id, code, pkce.verifier);
        expect(missingSecret.status).toBe(401);
        expect(missingSecret.body.error).toBe('invalid_client');

        const wrongSecret = await exchangeCode(app, client.client_id, code, pkce.verifier, {
            client_secret: 'wrong-secret'
        });
        expect(wrongSecret.status).toBe(401);
        expect(wrongSecret.body.error).toBe('invalid_client');

        const valid = await exchangeCode(app, client.client_id, code, pkce.verifier, {
            client_secret: client.client_secret
        });
        expect(valid.status).toBe(200);
        expect(valid.body.access_token).toBeTruthy();
    });
});

describe('middleware de autenticación OAuth', () => {
    test('exige scopes read/write según el método y mantiene tokens legacy', async () => {
        const store = createMemoryStore();
        const app = buildApp(store);

        const readToken = signAccessToken({
            userId: USER_ID,
            clientId: 'client-1',
            scopes: ['allfinanz:read'],
            resource: ISSUER
        });
        const writeToken = signAccessToken({
            userId: USER_ID,
            clientId: 'client-1',
            scopes: ['allfinanz:read', 'allfinanz:write'],
            resource: ISSUER
        });

        const readGet = await request(app).get('/protected').set(bearer(readToken));
        expect(readGet.status).toBe(200);
        expect(readGet.body.auth.type).toBe('oauth');

        const readPost = await request(app).post('/protected').set(bearer(readToken));
        expect(readPost.status).toBe(403);
        expect(readPost.body.error).toBe('insufficient_scope');

        const writePost = await request(app).post('/protected').set(bearer(writeToken));
        expect(writePost.status).toBe(200);

        const legacyPost = await request(app).post('/protected').set(bearer(legacyToken()));
        expect(legacyPost.status).toBe(200);
        expect(legacyPost.body.auth.type).toBe('legacy');

        const invalid = await request(app).get('/protected').set(bearer('not-a-token'));
        expect(invalid.status).toBe(401);
    });
});
