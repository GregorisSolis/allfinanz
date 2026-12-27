const jwt = require('jsonwebtoken')
const { verifyAccessToken } = require('../../core/oauth/keys')

const READ_SCOPE = 'allfinanz:read'
const WRITE_SCOPE = 'allfinanz:write'
const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS']

function extractBearerToken(req) {
	const header = req.headers.authorization

	if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
		return null
	}

	const token = header.slice(7).trim()
	return token || null
}

function resolveToken(token) {
	let decoded
	try {
		decoded = jwt.decode(token, { complete: true })
	} catch {
		return null
	}
	const algorithm = decoded && decoded.header ? decoded.header.alg : null

	if (algorithm === 'RS256') {
		let access
		try {
			access = verifyAccessToken(token)
		} catch {
			access = null
		}

		if (!access) return null

		return {
			type: 'oauth',
			userId: access.userId,
			clientId: access.clientId,
			scope: access.scope,
			scopes: access.scopes,
			audience: access.audience,
			issuer: access.issuer,
			jti: access.jti,
			expiresAt: access.expiresAt
		}
	}

	if (algorithm !== 'HS256') return null

	try {
		const payload = jwt.verify(token, process.env.SECRET_APP, { algorithms: ['HS256'] })
		if (!payload || !payload.id) return null

		return {
			type: 'legacy',
			userId: payload.id,
			scopes: [READ_SCOPE, WRITE_SCOPE]
		}
	} catch {
		return null
	}
}

function authenticate(req, res, next, { allowCookie }) {
	const bearerToken = extractBearerToken(req)
	const cookieToken = allowCookie && req.cookies ? req.cookies.token : null
	const token = bearerToken || cookieToken

	if (!token) {
		return res.status(401).send({ error: 'No token provided.' })
	}

	const auth = resolveToken(token)
	if (!auth) {
		return res.status(401).send({ error: 'Token invalid' })
	}

	req.userId = auth.userId
	req.auth = auth
	next()
}

function authenticateToken(req, res, next) {
	authenticate(req, res, next, { allowCookie: true })
}

function authenticateBearerOnly(req, res, next) {
	authenticate(req, res, next, { allowCookie: false })
}

function enforceScopes(req, res, next) {
	const auth = req.auth

	if (!auth || auth.type !== 'oauth') {
		return next()
	}

	const requiredScope = SAFE_METHODS.includes(req.method) ? READ_SCOPE : WRITE_SCOPE
	if (!auth.scopes.includes(requiredScope)) {
		return res.status(403).send({
			error: 'insufficient_scope',
			error_description: `Se requiere el alcance ${requiredScope}.`
		})
	}

	next()
}

function authMiddleware(req, res, next) {
	authenticate(req, res, () => enforceScopes(req, res, next), { allowCookie: true })
}

authMiddleware.authenticateToken = authenticateToken
authMiddleware.authenticateBearerOnly = authenticateBearerOnly
authMiddleware.enforceScopes = enforceScopes

module.exports = authMiddleware
