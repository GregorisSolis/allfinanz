import http from 'node:http';
import { openBrowserUrl } from './browser.js';
import {
  normalizeUrl,
  saveStoredCredentials,
  type StoredCredentials,
} from './credentials.js';
import {
  buildAuthorizationUrl,
  discoverOAuthMetadata,
  exchangeAuthorizationCode,
  registerOAuthClient,
} from './oauthHttp.js';
import { generatePkcePair, generateState } from './pkce.js';

export interface LoginOptions {
  apiUrl: string;
  issuer?: string;
  credentialsFile: string;
  readOnly?: boolean;
  timeoutMs?: number;
  waitTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  openUrl?: (url: string) => void | Promise<void>;
  log?: (message: string) => void;
}

interface LoopbackServer {
  redirectUri: string;
  waitForCode: Promise<string>;
  close: () => Promise<void>;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sendHtml(res: http.ServerResponse, status: number, message: string): void {
  const body = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Allfinanz MCP</title></head><body><p>${escapeHtml(message)}</p></body></html>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function startLoopbackServer(expectedState: string, waitTimeoutMs: number): Promise<LoopbackServer> {
  let resolveCode: (code: string) => void = () => undefined;
  let rejectCode: (error: Error) => void = () => undefined;
  let settled = false;
  let timer: NodeJS.Timeout | undefined;

  const waitForCode = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const settleSuccess = (code: string) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    resolveCode(code);
  };

  const settleFailure = (error: Error) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    rejectCode(error);
  };

  const server = http.createServer((req, res) => {
    if (req.method !== 'GET') {
      sendHtml(res, 405, 'Método no permitido.');
      return;
    }

    let callbackUrl: URL;
    try {
      callbackUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendHtml(res, 400, 'Solicitud inválida.');
      return;
    }

    if (callbackUrl.pathname !== '/callback') {
      sendHtml(res, 404, 'No encontrado.');
      return;
    }

    if (callbackUrl.searchParams.get('state') !== expectedState) {
      sendHtml(res, 400, 'Estado OAuth inválido. Vuelve a ejecutar el login.');
      return;
    }

    const error = callbackUrl.searchParams.get('error');
    if (error) {
      const description = callbackUrl.searchParams.get('error_description') || error;
      sendHtml(res, 400, `Autorización rechazada: ${description}`);
      settleFailure(new Error(`Autorización OAuth rechazada: ${description}`));
      return;
    }

    const code = callbackUrl.searchParams.get('code');
    if (!code) {
      sendHtml(res, 400, 'No se recibió el código de autorización.');
      settleFailure(new Error('El callback OAuth no incluyó el código de autorización.'));
      return;
    }

    sendHtml(res, 200, 'Login OAuth completado. Ya puedes cerrar esta pestaña y volver a la terminal.');
    settleSuccess(code);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(new Error(`No se pudo iniciar el servidor local de callback: ${error.message}`));
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('No se pudo obtener un puerto local para el callback OAuth.');
  }

  timer = setTimeout(() => {
    settleFailure(
      new Error(
        'Tiempo de espera agotado esperando la autorización en el navegador. Vuelve a ejecutar npm run login.',
      ),
    );
  }, waitTimeoutMs);

  const close = async (): Promise<void> => {
    if (timer) clearTimeout(timer);
    await new Promise<void>(resolve => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(forceTimer);
        resolve();
      };
      const forceTimer = setTimeout(() => {
        server.closeAllConnections?.();
        done();
      }, 500);
      server.close(() => done());
      server.closeIdleConnections?.();
    });
  };

  void waitForCode.catch(() => undefined);

  return {
    redirectUri: `http://127.0.0.1:${address.port}/callback`,
    waitForCode,
    close,
  };
}

export async function loginWithBrowser(options: LoginOptions): Promise<StoredCredentials> {
  const apiUrl = normalizeUrl(options.apiUrl);
  const issuer = normalizeUrl(options.issuer || apiUrl);
  const resource = issuer;
  const scopes = options.readOnly ? ['allfinanz:read'] : ['allfinanz:read', 'allfinanz:write'];
  const scope = scopes.join(' ');
  const timeoutMs = options.timeoutMs ?? 20000;
  const waitTimeoutMs = options.waitTimeoutMs ?? 5 * 60 * 1000;
  const log = options.log ?? (() => undefined);

  const fetchOptions: Parameters<typeof discoverOAuthMetadata>[1] = { timeoutMs };
  if (options.fetchImpl) fetchOptions.fetchImpl = options.fetchImpl;

  const metadata = await discoverOAuthMetadata(issuer, fetchOptions);
  if (!metadata.registration_endpoint) {
    throw new Error('El servidor OAuth de Allfinanz no soporta registro dinámico de clientes (DCR).');
  }

  const state = generateState();
  const pkce = generatePkcePair();
  let loopback: LoopbackServer | undefined;

  try {
    loopback = await startLoopbackServer(state, waitTimeoutMs);

    const registrationOptions: Parameters<typeof registerOAuthClient>[0] = {
      metadata,
      redirectUri: loopback.redirectUri,
      clientName: 'Allfinanz MCP',
      scopes,
      timeoutMs,
    };
    if (options.fetchImpl) registrationOptions.fetchImpl = options.fetchImpl;
    const { clientId } = await registerOAuthClient(registrationOptions);

    const authorizeUrl = buildAuthorizationUrl(metadata, {
      clientId,
      redirectUri: loopback.redirectUri,
      scope,
      state,
      codeChallenge: pkce.challenge,
      resource,
    });

    log(`Autorizando Allfinanz con scope "${scope}".`);
    log(`Si el navegador no se abre, visita esta URL:\n${authorizeUrl}`);

    if (options.openUrl) {
      await options.openUrl(authorizeUrl);
    } else if (!openBrowserUrl(authorizeUrl)) {
      log('No se pudo abrir el navegador automáticamente; abre la URL anterior manualmente.');
    }

    const code = await loopback.waitForCode;

    const exchangeOptions: Parameters<typeof exchangeAuthorizationCode>[0] = {
      metadata,
      clientId,
      redirectUri: loopback.redirectUri,
      code,
      codeVerifier: pkce.verifier,
      resource,
      timeoutMs,
    };
    if (options.fetchImpl) exchangeOptions.fetchImpl = options.fetchImpl;
    const tokens = await exchangeAuthorizationCode(exchangeOptions);

    if (!tokens.refreshToken) {
      throw new Error('El servidor OAuth no devolvió un refresh_token; no se guardaron las credenciales.');
    }

    const now = Date.now();
    const credentials: StoredCredentials = {
      version: 1,
      apiUrl,
      issuer,
      clientId,
      tokenEndpoint: metadata.token_endpoint,
      resource,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      scope: tokens.scope || scope,
      expiresAt: new Date(now + tokens.expiresIn * 1000).toISOString(),
      updatedAt: new Date(now).toISOString(),
    };
    if (metadata.revocation_endpoint) credentials.revocationEndpoint = metadata.revocation_endpoint;

    await saveStoredCredentials(options.credentialsFile, credentials);
    return credentials;
  } finally {
    if (loopback) await loopback.close();
  }
}
