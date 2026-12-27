import { normalizeUrl } from './credentials.js';

export interface OAuthFetchOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface OAuthMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
  code_challenge_methods_supported?: string[];
}

export interface RegisterClientOptions extends OAuthFetchOptions {
  metadata: OAuthMetadata;
  redirectUri: string;
  clientName: string;
  scopes: string[];
}

export interface AuthorizationUrlParams {
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  codeChallenge: string;
  resource: string;
}

export interface ExchangeCodeOptions extends OAuthFetchOptions {
  metadata: OAuthMetadata;
  clientId: string;
  redirectUri: string;
  code: string;
  codeVerifier: string;
  resource: string;
}

export interface RefreshTokenOptions extends OAuthFetchOptions {
  tokenEndpoint: string;
  clientId: string;
  refreshToken: string;
  resource?: string;
}

export interface RevokeTokenOptions extends OAuthFetchOptions {
  revocationEndpoint?: string;
  clientId: string;
  token: string;
  tokenTypeHint?: 'refresh_token' | 'access_token';
}

export interface TokenResult {
  accessToken: string;
  refreshToken?: string;
  scope?: string;
  expiresIn: number;
  tokenType: string;
}

export class OAuthHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message?: string) {
    super(message || code);
    this.name = 'OAuthHttpError';
    this.status = status;
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

function isAllowedEndpointProtocol(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHostname(url.hostname));
}

function validateEndpointUrl(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new OAuthHttpError(500, 'invalid_metadata', `El servidor OAuth no devolvió ${field}.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new OAuthHttpError(500, 'invalid_metadata', `El ${field} del servidor OAuth no es una URL válida.`);
  }

  if (!isAllowedEndpointProtocol(parsed)) {
    throw new OAuthHttpError(
      500,
      'invalid_metadata',
      `El ${field} del servidor OAuth debe usar HTTPS (o HTTP solo en loopback).`,
    );
  }

  return parsed.toString().replace(/\/+$/, '');
}

function extractOAuthError(payload: unknown): { code?: string; description?: string } {
  if (!isRecord(payload)) return {};
  const code = typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : undefined;
  const descriptionCandidate = payload.error_description ?? payload.message;
  const description =
    typeof descriptionCandidate === 'string' && descriptionCandidate.trim()
      ? descriptionCandidate.trim()
      : undefined;
  return { code, description };
}

async function send(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new OAuthHttpError(0, 'timeout', `Tiempo de espera agotado (${timeoutMs} ms) al llamar al servidor OAuth.`);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new OAuthHttpError(0, 'network_error', `No se pudo conectar con el servidor OAuth: ${detail}`);
  }
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function failureFromResponse(response: Response, payload: unknown, fallbackCode: string, fallbackMessage: string): OAuthHttpError {
  const { code, description } = extractOAuthError(payload);
  return new OAuthHttpError(response.status, code || fallbackCode, description || fallbackMessage);
}

export async function discoverOAuthMetadata(
  issuer: string,
  options: OAuthFetchOptions = {},
): Promise<OAuthMetadata> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20000;
  const base = normalizeUrl(issuer);
  const discoveryUrl = `${base}/.well-known/oauth-authorization-server`;

  const response = await send(
    fetchImpl,
    discoveryUrl,
    { method: 'GET', headers: { Accept: 'application/json' } },
    timeoutMs,
  );
  const payload = await parseBody(response);

  if (!response.ok) {
    throw failureFromResponse(
      response,
      payload,
      'discovery_failed',
      `No se pudo descubrir OAuth 2.1 en ${base} (HTTP ${response.status}).`,
    );
  }

  if (!isRecord(payload)) {
    throw new OAuthHttpError(response.status, 'invalid_metadata', 'El servidor devolvió metadatos OAuth inválidos.');
  }

  const metadataIssuer = validateEndpointUrl(payload.issuer, 'issuer');
  if (normalizeUrl(metadataIssuer) !== base) {
    throw new OAuthHttpError(
      response.status,
      'invalid_metadata',
      `El issuer OAuth (${metadataIssuer}) no coincide con el servidor configurado (${base}).`,
    );
  }

  const metadata: OAuthMetadata = {
    issuer: metadataIssuer,
    authorization_endpoint: validateEndpointUrl(payload.authorization_endpoint, 'authorization_endpoint'),
    token_endpoint: validateEndpointUrl(payload.token_endpoint, 'token_endpoint'),
  };

  if (payload.registration_endpoint !== undefined) {
    metadata.registration_endpoint = validateEndpointUrl(payload.registration_endpoint, 'registration_endpoint');
  }
  if (payload.revocation_endpoint !== undefined) {
    metadata.revocation_endpoint = validateEndpointUrl(payload.revocation_endpoint, 'revocation_endpoint');
  }

  if (payload.code_challenge_methods_supported !== undefined) {
    const methods = payload.code_challenge_methods_supported;
    if (!Array.isArray(methods) || !methods.every(method => typeof method === 'string')) {
      throw new OAuthHttpError(response.status, 'invalid_metadata', 'code_challenge_methods_supported inválido.');
    }
    if (!methods.includes('S256')) {
      throw new OAuthHttpError(response.status, 'invalid_metadata', 'El servidor OAuth no soporta PKCE S256.');
    }
    metadata.code_challenge_methods_supported = methods;
  }

  return metadata;
}

export async function registerOAuthClient(options: RegisterClientOptions): Promise<{ clientId: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20000;
  const endpoint = options.metadata.registration_endpoint;
  if (!endpoint) {
    throw new OAuthHttpError(500, 'invalid_metadata', 'El servidor OAuth no soporta registro dinámico de clientes.');
  }

  const body = {
    client_name: options.clientName,
    redirect_uris: [options.redirectUri],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    scope: options.scopes.join(' '),
  };

  const response = await send(
    fetchImpl,
    endpoint,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );
  const payload = await parseBody(response);

  if (!response.ok) {
    throw failureFromResponse(
      response,
      payload,
      'registration_failed',
      `No se pudo registrar el cliente OAuth (HTTP ${response.status}).`,
    );
  }

  const clientId = isRecord(payload) ? payload.client_id : undefined;
  if (typeof clientId !== 'string' || !clientId.trim()) {
    throw new OAuthHttpError(response.status, 'invalid_response', 'El registro OAuth no devolvió client_id.');
  }

  return { clientId: clientId.trim() };
}

export function buildAuthorizationUrl(metadata: OAuthMetadata, params: AuthorizationUrlParams): string {
  const url = new URL(metadata.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('scope', params.scope);
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', params.resource);
  return url.toString();
}

function parseTokenResponse(response: Response, payload: unknown): TokenResult {
  if (!response.ok) {
    throw failureFromResponse(
      response,
      payload,
      'token_error',
      `No se pudo obtener el token OAuth (HTTP ${response.status}).`,
    );
  }

  if (!isRecord(payload)) {
    throw new OAuthHttpError(response.status, 'invalid_response', 'El servidor OAuth devolvió una respuesta de token inválida.');
  }

  const accessToken = payload.access_token;
  if (typeof accessToken !== 'string' || !accessToken.trim()) {
    throw new OAuthHttpError(response.status, 'invalid_response', 'El servidor OAuth no devolvió access_token.');
  }

  let tokenType = 'Bearer';
  if (payload.token_type !== undefined) {
    if (typeof payload.token_type !== 'string' || payload.token_type.trim().toLowerCase() !== 'bearer') {
      throw new OAuthHttpError(response.status, 'invalid_response', 'Tipo de token OAuth no soportado.');
    }
    tokenType = payload.token_type.trim();
  }

  let expiresIn = 900;
  if (payload.expires_in !== undefined) {
    if (typeof payload.expires_in !== 'number' || !Number.isFinite(payload.expires_in) || payload.expires_in <= 0) {
      throw new OAuthHttpError(response.status, 'invalid_response', 'El servidor OAuth devolvió expires_in inválido.');
    }
    expiresIn = payload.expires_in;
  }

  let refreshToken: string | undefined;
  if (payload.refresh_token !== undefined && payload.refresh_token !== null) {
    if (typeof payload.refresh_token !== 'string' || !payload.refresh_token.trim()) {
      throw new OAuthHttpError(response.status, 'invalid_response', 'El servidor OAuth devolvió refresh_token inválido.');
    }
    refreshToken = payload.refresh_token.trim();
  }

  let scope: string | undefined;
  if (payload.scope !== undefined && payload.scope !== null) {
    if (typeof payload.scope !== 'string') {
      throw new OAuthHttpError(response.status, 'invalid_response', 'El servidor OAuth devolvió scope inválido.');
    }
    scope = payload.scope.trim() || undefined;
  }

  const result: TokenResult = {
    accessToken: accessToken.trim(),
    expiresIn,
    tokenType,
  };
  if (refreshToken) result.refreshToken = refreshToken;
  if (scope) result.scope = scope;
  return result;
}

async function requestToken(
  tokenEndpoint: string,
  form: URLSearchParams,
  options: OAuthFetchOptions,
): Promise<TokenResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20000;

  const response = await send(
    fetchImpl,
    tokenEndpoint,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    },
    timeoutMs,
  );
  const payload = await parseBody(response);
  return parseTokenResponse(response, payload);
}

export async function exchangeAuthorizationCode(options: ExchangeCodeOptions): Promise<TokenResult> {
  const form = new URLSearchParams();
  form.set('grant_type', 'authorization_code');
  form.set('code', options.code);
  form.set('redirect_uri', options.redirectUri);
  form.set('client_id', options.clientId);
  form.set('code_verifier', options.codeVerifier);
  form.set('resource', options.resource);
  return requestToken(options.metadata.token_endpoint, form, options);
}

export async function refreshOAuthToken(options: RefreshTokenOptions): Promise<TokenResult> {
  const form = new URLSearchParams();
  form.set('grant_type', 'refresh_token');
  form.set('refresh_token', options.refreshToken);
  form.set('client_id', options.clientId);
  if (options.resource) form.set('resource', options.resource);
  return requestToken(options.tokenEndpoint, form, options);
}

export async function revokeOAuthToken(options: RevokeTokenOptions): Promise<void> {
  if (!options.revocationEndpoint) return;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20000;

  const form = new URLSearchParams();
  form.set('token', options.token);
  form.set('client_id', options.clientId);
  if (options.tokenTypeHint) form.set('token_type_hint', options.tokenTypeHint);

  const response = await send(
    fetchImpl,
    options.revocationEndpoint,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    },
    timeoutMs,
  );
  const payload = await parseBody(response);
  if (!response.ok) {
    throw failureFromResponse(
      response,
      payload,
      'revocation_failed',
      `No se pudo revocar el token OAuth (HTTP ${response.status}).`,
    );
  }
}
