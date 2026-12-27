import {
  deleteStoredCredentials,
  loadStoredCredentials,
  type StoredCredentials,
} from './credentials.js';
import { revokeOAuthToken } from './oauthHttp.js';

export interface LogoutOptions {
  credentialsFile: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface LogoutResult {
  hadCredentials: boolean;
  revoked: boolean;
  warning?: string;
}

export async function logoutOAuth(options: LogoutOptions): Promise<LogoutResult> {
  let credentials: StoredCredentials | null = null;
  let warning: string | undefined;

  try {
    credentials = await loadStoredCredentials(options.credentialsFile);
  } catch (error) {
    warning = error instanceof Error ? error.message : String(error);
  }

  if (!credentials) {
    await deleteStoredCredentials(options.credentialsFile);
    const result: LogoutResult = { hadCredentials: false, revoked: false };
    if (warning) result.warning = warning;
    return result;
  }

  let revoked = false;
  try {
    if (credentials.revocationEndpoint) {
      const revokeOptions: Parameters<typeof revokeOAuthToken>[0] = {
        revocationEndpoint: credentials.revocationEndpoint,
        clientId: credentials.clientId,
        token: credentials.refreshToken,
        tokenTypeHint: 'refresh_token',
        timeoutMs: options.timeoutMs ?? 20000,
      };
      if (options.fetchImpl) revokeOptions.fetchImpl = options.fetchImpl;
      await revokeOAuthToken(revokeOptions);
      revoked = true;
    } else {
      warning = 'El servidor OAuth no publicó endpoint de revocación; solo se eliminaron las credenciales locales.';
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warning = `No se pudo revocar el token en el servidor: ${detail}. Se eliminaron las credenciales locales.`;
  }

  await deleteStoredCredentials(options.credentialsFile);

  const result: LogoutResult = { hadCredentials: true, revoked };
  if (warning) result.warning = warning;
  return result;
}
