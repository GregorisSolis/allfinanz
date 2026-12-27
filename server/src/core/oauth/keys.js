const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { getIssuer, getAccessTtlSeconds, getDefaultResource } = require('./config');

let cachedMaterial = null;

function normalizePem(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;

    const unescaped = raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
    const trimmed = unescaped.trim();
    if (trimmed.includes('-----BEGIN')) return trimmed;

    try {
        const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
        if (decoded.includes('-----BEGIN')) return decoded;
    } catch {
        return null;
    }

    return null;
}

function buildKeyId(publicJwk) {
    const material = `${publicJwk.kty}.${publicJwk.n}.${publicJwk.e}`;
    return crypto.createHash('sha256').update(material).digest('base64url');
}

function getKeyMaterial() {
    const cacheKey = [
        process.env.OAUTH_PRIVATE_KEY || '',
        process.env.OAUTH_PUBLIC_KEY || '',
        process.env.OAUTH_KEY_ID || ''
    ].join('|');

    if (cachedMaterial && cachedMaterial.cacheKey === cacheKey) {
        return cachedMaterial.material;
    }

    const privatePemInput = normalizePem(process.env.OAUTH_PRIVATE_KEY);
    const publicPemInput = normalizePem(process.env.OAUTH_PUBLIC_KEY);

    if (process.env.OAUTH_PRIVATE_KEY && !privatePemInput) {
        throw new Error('OAUTH_PRIVATE_KEY inválida.');
    }
    if (process.env.OAUTH_PUBLIC_KEY && !publicPemInput) {
        throw new Error('OAUTH_PUBLIC_KEY inválida.');
    }

    const privateKey = privatePemInput ? crypto.createPrivateKey(privatePemInput) : null;
    const publicKey = publicPemInput
        ? crypto.createPublicKey(publicPemInput)
        : privateKey
            ? crypto.createPublicKey(privateKey)
            : null;

    if (!publicKey) {
        throw new Error('OAuth no configurado: define OAUTH_PRIVATE_KEY (y opcionalmente OAUTH_PUBLIC_KEY).');
    }

    const exportedJwk = publicKey.export({ format: 'jwk' });
    const kid = process.env.OAUTH_KEY_ID?.trim() || buildKeyId(exportedJwk);
    const publicJwk = {
        kty: exportedJwk.kty,
        n: exportedJwk.n,
        e: exportedJwk.e,
        kid,
        use: 'sig',
        alg: 'RS256'
    };

    const material = {
        kid,
        privatePem: privateKey ? privateKey.export({ type: 'pkcs8', format: 'pem' }) : null,
        publicPem: publicKey.export({ type: 'spki', format: 'pem' }),
        publicJwk
    };

    cachedMaterial = { cacheKey, material };
    return material;
}

function getJwks() {
    const material = getKeyMaterial();
    return { keys: [material.publicJwk] };
}

function signAccessToken({ userId, clientId, scopes, resource }) {
    const material = getKeyMaterial();
    if (!material.privatePem) {
        throw new Error('OAUTH_PRIVATE_KEY no configurada para firmar tokens.');
    }

    const audience = resource || getDefaultResource() || getIssuer();
    const scope = [...new Set(scopes)].join(' ');

    return jwt.sign(
        {
            sub: String(userId),
            scope,
            client_id: clientId,
            typ: 'oauth-access',
            jti: crypto.randomUUID()
        },
        material.privatePem,
        {
            algorithm: 'RS256',
            keyid: material.kid,
            expiresIn: getAccessTtlSeconds(),
            issuer: getIssuer(),
            audience
        }
    );
}

function verifyAccessToken(token) {
    if (typeof token !== 'string' || !token) return null;

    try {
        const material = getKeyMaterial();
        const payload = jwt.verify(token, material.publicPem, {
            algorithms: ['RS256'],
            issuer: getIssuer()
        });

        if (!payload || typeof payload !== 'object') return null;
        if (payload.typ !== 'oauth-access') return null;
        if (typeof payload.sub !== 'string' || !payload.sub) return null;

        const scope = typeof payload.scope === 'string' ? payload.scope : '';
        const scopes = scope.split(/\s+/).filter(Boolean);

        return {
            userId: payload.sub,
            clientId: typeof payload.client_id === 'string' ? payload.client_id : undefined,
            scope,
            scopes,
            audience: payload.aud,
            issuer: payload.iss,
            jti: payload.jti,
            expiresAt: payload.exp
        };
    } catch {
        return null;
    }
}

module.exports = {
    getKeyMaterial,
    getJwks,
    signAccessToken,
    verifyAccessToken
};
