import {
  loadStoredCredentials,
  normalizeUrl,
  saveStoredCredentials,
  type StoredCredentials,
} from './credentials.js';
import { OAuthHttpError, refreshOAuthToken, type TokenResult } from './oauthHttp.js';

export interface AccessTokenOptions {
  forceRefresh?: boolean;
  rejectedToken?: string;
}

export interface OAuthTokenSource {
  getAccessToken(options?: AccessTokenOptions): Promise<string | undefined>;
}

export interface OAuthTokenManagerOptions {
  apiUrl: string;
  credentialsFile: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  refreshSkewMs?: number;
  now?: () => number;
}

export class OAuthTokenManager implements OAuthTokenSource {
  private readonly apiUrl: string;
  private readonly credentialsFile: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly timeoutMs: number;
  private readonly refreshSkewMs: number;
  private readonly now: () => number;
  private credentials?: StoredCredentials | null;
  private loaded = false;
  private refreshInFlight?: Promise<string>;

  constructor(options: OAuthTokenManagerOptions) {
    this.apiUrl = normalizeUrl(options.apiUrl);
    this.credentialsFile = options.credentialsFile;
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs = options.timeoutMs ?? 20000;
    this.refreshSkewMs = options.refreshSkewMs ?? 60000;
    this.now = options.now ?? Date.now;
  }

  async hasStoredCredentials(): Promise<boolean> {
    return (await this.loadCredentials()) !== null;
  }

  async getAccessToken(options: AccessTokenOptions = {}): Promise<string | undefined> {
    const credentials = await this.loadCredentials();
    if (!credentials) return undefined;

    const now = this.now();
    const reusable =
      !options.forceRefresh ||
      (options.rejectedToken !== undefined && credentials.accessToken !== options.rejectedToken);

    if (reusable && this.isFresh(credentials, now)) {
      return credentials.accessToken;
    }

    if (this.refreshInFlight) return this.refreshInFlight;

    const refreshPromise = this.refreshCredentials(credentials);
    this.refreshInFlight = refreshPromise;
    try {
      return await refreshPromise;
    } finally {
      if (this.refreshInFlight === refreshPromise) {
        this.refreshInFlight = undefined;
      }
    }
  }

  private async loadCredentials(): Promise<StoredCredentials | null> {
    if (!this.loaded) {
      const loaded = await loadStoredCredentials(this.credentialsFile);
      this.credentials = loaded && normalizeUrl(loaded.apiUrl) === this.apiUrl ? loaded : null;
      this.loaded = true;
    }
    return this.credentials ?? null;
  }

  private isFresh(credentials: StoredCredentials, now: number): boolean {
    const expiresAt = Date.parse(credentials.expiresAt);
    return Number.isFinite(expiresAt) && expiresAt - now > this.refreshSkewMs;
  }

  private async refreshCredentials(credentials: StoredCredentials): Promise<string> {
    let tokens: TokenResult;
    try {
      const options: Parameters<typeof refreshOAuthToken>[0] = {
        tokenEndpoint: credentials.tokenEndpoint,
        clientId: credentials.clientId,
        refreshToken: credentials.refreshToken,
        resource: credentials.resource,
        timeoutMs: this.timeoutMs,
      };
      if (this.fetchImpl) options.fetchImpl = this.fetchImpl;
      tokens = await refreshOAuthToken(options);
    } catch (error) {
      if (error instanceof OAuthHttpError) {
        if (error.code === 'invalid_grant' || error.code === 'invalid_client') {
          throw new Error(
            `La sesión OAuth de Allfinanz expiró o fue revocada (${error.code}). Ejecuta npm run login en mcp/.`,
          );
        }
        throw new Error(`No se pudo renovar la sesión OAuth de Allfinanz: ${error.message}`);
      }
      throw error;
    }

    const now = this.now();
    const updated: StoredCredentials = {
      ...credentials,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? credentials.refreshToken,
      scope: tokens.scope ?? credentials.scope,
      expiresAt: new Date(now + tokens.expiresIn * 1000).toISOString(),
      updatedAt: new Date(now).toISOString(),
    };

    await saveStoredCredentials(this.credentialsFile, updated);
    this.credentials = updated;
    this.loaded = true;
    return updated.accessToken;
  }
}
