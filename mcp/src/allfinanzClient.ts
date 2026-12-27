import type { AccessTokenOptions, OAuthTokenSource } from './oauth/tokenManager.js';

export class ApiError extends Error {
  readonly status: number;
  readonly details?: unknown;

  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

export type QueryValue = string | number | boolean | undefined | null;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
}

export interface AllfinanzClientOptions {
  baseUrl: string;
  token?: string;
  email?: string;
  password?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  oauthTokenSource?: OAuthTokenSource;
}

interface AuthenticateResponse {
  token?: unknown;
}

type AuthSource = 'static' | 'oauth' | 'legacy';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractMessage(payload: unknown): string | undefined {
  if (typeof payload === 'string' && payload.trim()) return payload.trim();
  if (!isRecord(payload)) return undefined;

  const candidate = payload.message ?? payload.error;
  if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  return undefined;
}

export class AllfinanzClient {
  private readonly baseUrl: string;
  private readonly staticToken?: string;
  private legacyToken?: string;
  private readonly email?: string;
  private readonly password?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly oauthTokenSource?: OAuthTokenSource;
  private authInFlight?: Promise<string>;

  constructor(options: AllfinanzClientOptions) {
    this.baseUrl = options.baseUrl.trim().replace(/\/+$/, '');
    this.staticToken = options.token?.trim() || undefined;
    this.email = options.email?.trim() || undefined;
    this.password = options.password;
    this.timeoutMs = options.timeoutMs ?? 20000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.oauthTokenSource = options.oauthTokenSource;
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const canLogin = Boolean(this.email && this.password);
    let source: AuthSource = 'legacy';
    let token: string | undefined;

    if (this.staticToken) {
      token = this.staticToken;
      source = 'static';
    } else if (this.oauthTokenSource) {
      token = await this.resolveOAuthToken();
      if (token) source = 'oauth';
    }

    if (!token) {
      if (!canLogin) {
        throw new ApiError(
          401,
          'No hay credenciales de Allfinanz. Ejecuta npm run login en mcp/ o configura ALLFINANZ_TOKEN o ALLFINANZ_EMAIL/ALLFINANZ_PASSWORD.',
        );
      }
      token = await this.ensureLegacyToken();
      source = 'legacy';
    }

    let response = await this.send(method, path, options, token);

    if (response.status === 401) {
      if (source === 'oauth' && this.oauthTokenSource) {
        const refreshed = await this.resolveOAuthToken({ forceRefresh: true, rejectedToken: token });
        if (refreshed) {
          token = refreshed;
          response = await this.send(method, path, options, token);
        }
      } else if (canLogin) {
        this.legacyToken = undefined;
        token = await this.ensureLegacyToken(true);
        source = 'legacy';
        response = await this.send(method, path, options, token);
      }
    }

    const payload = await this.parseBody(response);

    if (!response.ok) {
      if (response.status === 401) {
        const message =
          source === 'oauth'
            ? 'La sesión OAuth de Allfinanz expiró o fue rechazada. Ejecuta npm run login en mcp/.'
            : 'Token inválido o expirado. Renueva ALLFINANZ_TOKEN o ejecuta npm run login en mcp/.';
        throw new ApiError(401, message, payload);
      }

      throw new ApiError(
        response.status,
        extractMessage(payload) || `Error HTTP ${response.status} en ${method} ${path}`,
        payload,
      );
    }

    return payload as T;
  }

  private async resolveOAuthToken(options?: AccessTokenOptions): Promise<string | undefined> {
    if (!this.oauthTokenSource) return undefined;
    try {
      return await this.oauthTokenSource.getAccessToken(options);
    } catch (error) {
      throw new ApiError(401, error instanceof Error ? error.message : String(error));
    }
  }

  private async ensureLegacyToken(force = false): Promise<string> {
    if (!force && this.legacyToken) return this.legacyToken;
    if (this.authInFlight) return this.authInFlight;

    if (!this.email || !this.password) {
      throw new ApiError(401, 'Se requiere ALLFINANZ_TOKEN o ALLFINANZ_EMAIL y ALLFINANZ_PASSWORD.');
    }

    const authPromise = this.authenticate();
    this.authInFlight = authPromise;
    try {
      return await authPromise;
    } finally {
      if (this.authInFlight === authPromise) {
        this.authInFlight = undefined;
      }
    }
  }

  private async authenticate(): Promise<string> {
    const response = await this.send(
      'POST',
      '/user/authenticate',
      { body: { email: this.email, password: this.password } },
      undefined,
    );
    const payload = await this.parseBody(response);

    if (!response.ok) {
      const apiMessage = extractMessage(payload);
      const message =
        apiMessage && /invalid password/i.test(apiMessage)
          ? 'Email o contraseña incorrectos.'
          : apiMessage || 'No se pudo autenticar en Allfinanz.';
      throw new ApiError(response.status, message, payload);
    }

    const token = isRecord(payload) ? (payload as AuthenticateResponse).token : undefined;
    if (typeof token !== 'string' || !token.trim()) {
      throw new ApiError(500, 'La API de Allfinanz no devolvió un token.');
    }

    this.legacyToken = token;
    return token;
  }

  private async send(
    method: string,
    path: string,
    options: RequestOptions,
    token: string | undefined,
  ): Promise<Response> {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value === undefined || value === null || value === '') continue;
      search.set(key, String(value));
    }

    const queryString = search.toString();
    const url = `${this.baseUrl}${normalizedPath}${queryString ? `?${queryString}` : ''}`;

    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;

    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (options.body !== undefined) {
      init.body = JSON.stringify(options.body);
    }

    try {
      return await this.fetchImpl(url, init);
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new ApiError(0, `Tiempo de espera agotado (${this.timeoutMs} ms) al llamar ${method} ${path}.`);
      }

      const detail = error instanceof Error ? error.message : String(error);
      throw new ApiError(0, `No se pudo conectar con Allfinanz: ${detail}`);
    }
  }

  private async parseBody(response: Response): Promise<unknown> {
    const text = await response.text();
    if (!text) return undefined;

    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
}
