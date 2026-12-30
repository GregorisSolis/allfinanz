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

function sendSuccessHtml(res: http.ServerResponse): void {
  const body = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>Allfinanz | Conexão autorizada</title>
  <style>
    :root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    * { box-sizing: border-box; }
    body { min-height: 100vh; margin: 0; display: grid; place-items: center; overflow: hidden; padding: 24px; color: #f1f5f9; background: radial-gradient(ellipse at 12% 0%, rgba(37, 99, 235, .2), transparent 38%), radial-gradient(ellipse at 90% 100%, rgba(14, 165, 233, .12), transparent 36%), #070d18; }
    main { width: min(100%, 440px); padding: 36px 30px 30px; text-align: center; border: 1px solid rgba(255,255,255,.1); border-radius: 30px; background: rgba(11,19,32,.96); box-shadow: 0 32px 100px -38px rgba(0,0,0,.95); }
    .brand { display: inline-flex; align-items: center; gap: 10px; margin-bottom: 34px; font-size: 15px; font-weight: 650; letter-spacing: .01em; color: #e2e8f0; }
    .brand-mark { display: grid; width: 34px; height: 34px; place-items: center; border: 1px solid rgba(125,211,252,.24); border-radius: 12px; background: rgba(14,165,233,.13); color: #7dd3fc; }
    .success-icon { display: grid; width: 66px; height: 66px; margin: 0 auto 22px; place-items: center; border: 1px solid rgba(56,189,248,.28); border-radius: 22px; background: rgba(14,165,233,.12); color: #7dd3fc; box-shadow: 0 12px 36px -20px rgba(14,165,233,.8); }
    h1 { margin: 0; color: #fff; font-size: clamp(23px, 6vw, 28px); font-weight: 650; letter-spacing: -.035em; }
    .message { margin: 12px 0 0; color: #94a3b8; font-size: 15px; line-height: 1.65; }
    .hint { margin: 27px 0 0; padding: 13px 15px; border: 1px solid rgba(255,255,255,.07); border-radius: 16px; background: rgba(255,255,255,.025); color: #cbd5e1; font-size: 13px; line-height: 1.55; }
    @media (max-width: 420px) { main { padding: 30px 22px 24px; border-radius: 25px; } }
  </style>
</head>
<body>
  <main aria-labelledby="title">
    <div class="brand"><span class="brand-mark" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M5 17.5 12 5l7 12.5M8 12h8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span><span>Allfinanz</span></div>
    <div class="success-icon" aria-hidden="true"><svg width="32" height="32" viewBox="0 0 24 24" fill="none"><path d="m5 12.5 4.3 4.2L19 7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
    <h1 id="title">Conexão autorizada</h1>
    <p class="message">Tudo certo. Sua conta Allfinanz foi conectada.</p>
    <p class="hint">Você pode fechar esta janela e voltar ao aplicativo.</p>
  </main>
</body>
</html>`;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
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

    sendSuccessHtml(res);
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
