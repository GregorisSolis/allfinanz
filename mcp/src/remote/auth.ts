import { createRemoteJWKSet, jwtVerify } from 'jose';
import { SUPPORTED_SCOPES } from './config.js';

export interface RemoteAuthContext {
  token: string;
  userId: string;
  clientId?: string;
  scopes: string[];
  scope: string;
  issuer: string;
  audience: string;
  expiresAt: number;
}

export type RemoteTokenVerifier = (token: string) => Promise<RemoteAuthContext | null>;

export interface RemoteTokenVerifierOptions {
  issuer: string;
  audience: string;
  jwksUrl: URL;
  introspectionUrl?: URL;
  fetchImpl?: typeof fetch;
  clockToleranceSec?: number;
}

export class RemoteAuthUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteAuthUnavailableError';
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export function createRemoteTokenVerifier(options: RemoteTokenVerifierOptions): RemoteTokenVerifier {
  const jwks = createRemoteJWKSet(options.jwksUrl, {
    timeoutDuration: 5000,
    cooldownDuration: 30000,
    cacheMaxAge: 600000,
  });
  const supportedScopes = new Set<string>(SUPPORTED_SCOPES);
  const introspectionUrl = options.introspectionUrl ?? new URL(`${options.issuer}/oauth/introspect`);
  const fetchImpl = options.fetchImpl ?? fetch;

  return async (token: string): Promise<RemoteAuthContext | null> => {
    if (!token) return null;

    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: options.issuer,
        audience: options.audience,
        algorithms: ['RS256'],
        clockTolerance: options.clockToleranceSec ?? 5,
      });

      if (payload.typ !== 'oauth-access') return null;
      if (typeof payload.sub !== 'string' || !payload.sub.trim()) return null;
      if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;

      let statusResponse: Response;
      try {
        statusResponse = await fetchImpl(introspectionUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        throw new RemoteAuthUnavailableError('No se pudo consultar el estado de revocación OAuth.');
      }
      if (!statusResponse.ok) {
        throw new RemoteAuthUnavailableError('El emisor OAuth no pudo confirmar el estado del token.');
      }
      let status: unknown;
      try {
        status = await statusResponse.json();
      } catch {
        throw new RemoteAuthUnavailableError('Respuesta inválida del estado de revocación OAuth.');
      }
      if (typeof status !== 'object' || status === null || typeof (status as { active?: unknown }).active !== 'boolean') {
        throw new RemoteAuthUnavailableError('Respuesta incompleta del estado de revocación OAuth.');
      }
      if (!(status as { active: boolean }).active) return null;

      const rawScope = typeof payload.scope === 'string' ? payload.scope : '';
      const scopes = [...new Set(rawScope.split(/\s+/).filter(scope => supportedScopes.has(scope)))];
      const result: RemoteAuthContext = {
        token,
        userId: payload.sub.trim(),
        scopes,
        scope: scopes.join(' '),
        issuer: options.issuer,
        audience: options.audience,
        expiresAt: payload.exp,
      };

      if (typeof payload.client_id === 'string' && payload.client_id.trim()) {
        result.clientId = payload.client_id.trim();
      }

      return result;
    } catch (error) {
      if (error instanceof RemoteAuthUnavailableError) throw error;
      const code = errorCode(error);
      if (
        code === 'ERR_JWKS_TIMEOUT' ||
        code === 'ERR_JWKS_FETCH_FAILED' ||
        code === 'ERR_JWKS_INVALID'
      ) {
        throw new RemoteAuthUnavailableError(
          'No se pudieron obtener las claves públicas del emisor OAuth.',
        );
      }
      return null;
    }
  };
}
