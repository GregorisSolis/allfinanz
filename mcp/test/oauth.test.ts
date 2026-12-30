import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import {
  deleteStoredCredentials,
  loadStoredCredentials,
  parseStoredCredentials,
  resolveCredentialsFile,
  saveStoredCredentials,
  type StoredCredentials,
} from '../src/oauth/credentials.js';
import { loginWithBrowser } from '../src/oauth/login.js';
import { logoutOAuth } from '../src/oauth/logout.js';
import { discoverOAuthMetadata } from '../src/oauth/oauthHttp.js';
import { generatePkcePair, generateState } from '../src/oauth/pkce.js';
import { OAuthTokenManager } from '../src/oauth/tokenManager.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeCredentials(overrides: Partial<StoredCredentials> = {}): StoredCredentials {
  const now = Date.now();
  return {
    version: 1,
    apiUrl: 'https://api.test',
    issuer: 'https://api.test',
    clientId: 'client-1',
    tokenEndpoint: 'https://api.test/oauth/token',
    revocationEndpoint: 'https://api.test/oauth/revoke',
    resource: 'https://api.test',
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    scope: 'allfinanz:read allfinanz:write',
    expiresAt: new Date(now + 15 * 60 * 1000).toISOString(),
    updatedAt: new Date(now).toISOString(),
    ...overrides,
  };
}

async function tempCredentialsFile(): Promise<{ dir: string; file: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'allfinanz-mcp-oauth-'));
  return { dir, file: path.join(dir, 'nested', 'credentials.json') };
}

test('genera state y PKCE S256 válidos', () => {
  const stateA = generateState();
  const stateB = generateState();
  assert.ok(stateA.length >= 32);
  assert.notEqual(stateA, stateB);

  const pair = generatePkcePair();
  assert.ok(pair.verifier.length >= 43 && pair.verifier.length <= 128);
  assert.equal(pair.method, 'S256');
  assert.equal(pair.challenge, createHash('sha256').update(pair.verifier).digest('base64url'));
  assert.notEqual(pair.challenge, generatePkcePair().challenge);
});

test('loadConfig soporta OAuth sin credenciales obligatorias', () => {
  const config = loadConfig({
    ALLFINANZ_API_URL: 'https://api.test/',
    ALLFINANZ_OAUTH_ISSUER: 'https://auth.test/',
    ALLFINANZ_MCP_READ_ONLY: '1',
    ALLFINANZ_MCP_CREDENTIALS_FILE: '/tmp/allfinanz-credentials.json',
  });

  assert.equal(config.apiUrl, 'https://api.test');
  assert.equal(config.oauthIssuer, 'https://auth.test');
  assert.equal(config.readOnly, true);
  assert.equal(config.token, undefined);
  assert.equal(config.email, undefined);
  assert.equal(config.password, undefined);
  assert.equal(config.credentialsFile, '/tmp/allfinanz-credentials.json');

  const defaultPath = resolveCredentialsFile({});
  assert.equal(defaultPath, path.join(os.homedir(), '.config', 'allfinanz-mcp', 'credentials.json'));
});

test('guarda, carga, valida y elimina credenciales OAuth', async () => {
  const { dir, file } = await tempCredentialsFile();
  try {
    assert.equal(await loadStoredCredentials(file), null);

    const credentials = makeCredentials();
    await saveStoredCredentials(file, credentials);
    assert.deepEqual(await loadStoredCredentials(file), credentials);

    if (process.platform !== 'win32') {
      const stat = await fs.stat(file);
      assert.equal(stat.mode & 0o777, 0o600);
    }

    assert.throws(() => parseStoredCredentials({ ...credentials, version: 2 }), /versión/);
    assert.throws(() => parseStoredCredentials({ ...credentials, refreshToken: '' }), /refreshToken/);

    await fs.writeFile(file, 'not-json', 'utf8');
    await assert.rejects(() => loadStoredCredentials(file), /inválido/);

    await deleteStoredCredentials(file);
    assert.equal(await loadStoredCredentials(file), null);
    await deleteStoredCredentials(file);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('login OAuth por loopback registra cliente público, canjea PKCE y guarda tokens', async () => {
  const { dir, file } = await tempCredentialsFile();
  try {
    let registeredBody: Record<string, unknown> | undefined;
    let tokenForm: URLSearchParams | undefined;
    let expectedChallenge = '';
    let expectedState = '';
    let issuedRedirectUri = '';
    const issuedCode = 'auth-code-123';

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));

      if (url.href === 'https://api.test/.well-known/oauth-authorization-server') {
        return jsonResponse({
          issuer: 'https://api.test',
          authorization_endpoint: 'https://api.test/oauth/authorize',
          token_endpoint: 'https://api.test/oauth/token',
          registration_endpoint: 'https://api.test/oauth/register',
          revocation_endpoint: 'https://api.test/oauth/revoke',
          code_challenge_methods_supported: ['S256'],
        });
      }

      if (url.href === 'https://api.test/oauth/register') {
        assert.equal(init?.method, 'POST');
        registeredBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonResponse({ client_id: 'client-login' }, 201);
      }

      if (url.href === 'https://api.test/oauth/token') {
        tokenForm = new URLSearchParams(String(init?.body));
        assert.equal(tokenForm.get('grant_type'), 'authorization_code');
        assert.equal(tokenForm.get('code'), issuedCode);
        assert.equal(tokenForm.get('redirect_uri'), issuedRedirectUri);
        assert.equal(tokenForm.get('client_id'), 'client-login');
        assert.equal(tokenForm.get('resource'), 'https://api.test');
        const verifier = tokenForm.get('code_verifier') || '';
        assert.equal(createHash('sha256').update(verifier).digest('base64url'), expectedChallenge);
        return jsonResponse({
          access_token: 'access-login',
          refresh_token: 'refresh-login',
          token_type: 'Bearer',
          expires_in: 120,
          scope: 'allfinanz:read',
        });
      }

      return jsonResponse({ error: 'not_found' }, 404);
    }) as typeof fetch;

    const before = Date.now();
    const credentials = await loginWithBrowser({
      apiUrl: 'https://api.test/',
      credentialsFile: file,
      readOnly: true,
      fetchImpl,
      log: () => undefined,
      openUrl: async authorizeUrl => {
        const authorize = new URL(authorizeUrl);
        assert.equal(`${authorize.origin}${authorize.pathname}`, 'https://api.test/oauth/authorize');
        assert.equal(authorize.searchParams.get('response_type'), 'code');
        assert.equal(authorize.searchParams.get('client_id'), 'client-login');
        assert.equal(authorize.searchParams.get('scope'), 'allfinanz:read');
        assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
        assert.equal(authorize.searchParams.get('resource'), 'https://api.test');

        expectedChallenge = authorize.searchParams.get('code_challenge') || '';
        expectedState = authorize.searchParams.get('state') || '';
        issuedRedirectUri = authorize.searchParams.get('redirect_uri') || '';
        assert.match(issuedRedirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);

        const callback = new URL(issuedRedirectUri);
        callback.searchParams.set('code', issuedCode);
        callback.searchParams.set('state', expectedState);
        const response = await fetch(callback);
        assert.equal(response.status, 200);
        const successHtml = await response.text();
        assert.match(successHtml, /Conexão autorizada/);
        assert.match(successHtml, /Você pode fechar esta janela e voltar ao aplicativo/);
        assert.match(successHtml, /background: radial-gradient/);
        assert.equal(response.headers.get('cache-control'), 'no-store');
      },
    });
    const after = Date.now();

    assert.deepEqual(registeredBody, {
      client_name: 'Allfinanz MCP',
      redirect_uris: [issuedRedirectUri],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'allfinanz:read',
    });
    assert.equal(credentials.apiUrl, 'https://api.test');
    assert.equal(credentials.issuer, 'https://api.test');
    assert.equal(credentials.clientId, 'client-login');
    assert.equal(credentials.accessToken, 'access-login');
    assert.equal(credentials.refreshToken, 'refresh-login');
    assert.equal(credentials.scope, 'allfinanz:read');
    assert.equal(credentials.resource, 'https://api.test');
    assert.equal(credentials.revocationEndpoint, 'https://api.test/oauth/revoke');
    assert.equal(tokenForm?.get('grant_type'), 'authorization_code');

    const expiresAt = Date.parse(credentials.expiresAt);
    assert.ok(expiresAt >= before + 120000 && expiresAt <= after + 120000);
    assert.deepEqual(await loadStoredCredentials(file), credentials);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('login OAuth rechaza callback con error del usuario', async () => {
  const { dir, file } = await tempCredentialsFile();
  try {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.href === 'https://api.test/.well-known/oauth-authorization-server') {
        return jsonResponse({
          issuer: 'https://api.test',
          authorization_endpoint: 'https://api.test/oauth/authorize',
          token_endpoint: 'https://api.test/oauth/token',
          registration_endpoint: 'https://api.test/oauth/register',
        });
      }
      if (url.href === 'https://api.test/oauth/register') {
        return jsonResponse({ client_id: 'client-login' });
      }
      return jsonResponse({ error: 'unexpected_request' }, 400);
    }) as typeof fetch;

    await assert.rejects(
      () =>
        loginWithBrowser({
          apiUrl: 'https://api.test',
          credentialsFile: file,
          fetchImpl,
          log: () => undefined,
          openUrl: async authorizeUrl => {
            const authorize = new URL(authorizeUrl);
            const callback = new URL(authorize.searchParams.get('redirect_uri') || '');
            callback.searchParams.set('error', 'access_denied');
            callback.searchParams.set('error_description', 'El usuario canceló');
            callback.searchParams.set('state', authorize.searchParams.get('state') || '');
            const response = await fetch(callback);
            assert.equal(response.status, 400);
            await response.text();
          },
        }),
      /Autorización OAuth rechazada: El usuario canceló/,
    );
    assert.equal(await loadStoredCredentials(file), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('descubrimiento OAuth rechaza issuer distinto al configurado', async () => {
  const fetchImpl = (async () =>
    jsonResponse({
      issuer: 'https://otro.test',
      authorization_endpoint: 'https://api.test/oauth/authorize',
      token_endpoint: 'https://api.test/oauth/token',
    })) as unknown as typeof fetch;

  await assert.rejects(() => discoverOAuthMetadata('https://api.test', { fetchImpl }), /no coincide/);
});

test('OAuthTokenManager renueva tokens expirados y persiste la rotación', async () => {
  const { dir, file } = await tempCredentialsFile();
  try {
    const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0);
    await saveStoredCredentials(
      file,
      makeCredentials({
        expiresAt: new Date(fixedNow - 1000).toISOString(),
        updatedAt: new Date(fixedNow - 2000).toISOString(),
      }),
    );

    let calls = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      assert.equal(String(input), 'https://api.test/oauth/token');
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get('grant_type'), 'refresh_token');
      assert.equal(form.get('refresh_token'), 'refresh-1');
      assert.equal(form.get('client_id'), 'client-1');
      assert.equal(form.get('resource'), 'https://api.test');
      return jsonResponse({
        access_token: 'access-2',
        refresh_token: 'refresh-2',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'allfinanz:read',
      });
    }) as typeof fetch;

    const manager = new OAuthTokenManager({
      apiUrl: 'https://api.test/',
      credentialsFile: file,
      fetchImpl,
      now: () => fixedNow,
      refreshSkewMs: 60000,
    });

    assert.equal(await manager.getAccessToken(), 'access-2');
    assert.equal(calls, 1);

    const stored = await loadStoredCredentials(file);
    assert.equal(stored?.accessToken, 'access-2');
    assert.equal(stored?.refreshToken, 'refresh-2');
    assert.equal(stored?.scope, 'allfinanz:read');
    assert.equal(stored?.expiresAt, new Date(fixedNow + 3600 * 1000).toISOString());
    assert.equal(stored?.updatedAt, new Date(fixedNow).toISOString());

    assert.equal(await manager.getAccessToken(), 'access-2');
    assert.equal(calls, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('OAuthTokenManager serializa refresh forzado y reutiliza el token ya renovado', async () => {
  const { dir, file } = await tempCredentialsFile();
  try {
    await saveStoredCredentials(file, makeCredentials());

    let calls = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      assert.equal(String(input), 'https://api.test/oauth/token');
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get('refresh_token'), 'refresh-1');
      await gate;
      return jsonResponse({
        access_token: 'access-3',
        refresh_token: 'refresh-3',
        token_type: 'Bearer',
        expires_in: 3600,
      });
    }) as typeof fetch;

    const manager = new OAuthTokenManager({
      apiUrl: 'https://api.test',
      credentialsFile: file,
      fetchImpl,
    });

    assert.equal(await manager.getAccessToken(), 'access-1');
    assert.equal(calls, 0);

    const first = manager.getAccessToken({ forceRefresh: true, rejectedToken: 'access-1' });
    const second = manager.getAccessToken({ forceRefresh: true, rejectedToken: 'access-1' });
    release();

    assert.deepEqual(await Promise.all([first, second]), ['access-3', 'access-3']);
    assert.equal(calls, 1);
    assert.equal(
      await manager.getAccessToken({ forceRefresh: true, rejectedToken: 'access-1' }),
      'access-3',
    );
    assert.equal(calls, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('OAuthTokenManager informa sesión revocada cuando falla el refresh', async () => {
  const { dir, file } = await tempCredentialsFile();
  try {
    await saveStoredCredentials(
      file,
      makeCredentials({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
    );

    const fetchImpl = (async () =>
      jsonResponse({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400)) as unknown as typeof fetch;

    const manager = new OAuthTokenManager({
      apiUrl: 'https://api.test',
      credentialsFile: file,
      fetchImpl,
    });

    await assert.rejects(() => manager.getAccessToken(), /sesión OAuth de Allfinanz expiró o fue revocada/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('logout revoca refresh token y elimina credenciales', async () => {
  const { dir, file } = await tempCredentialsFile();
  try {
    await saveStoredCredentials(file, makeCredentials());

    let revokeForm: URLSearchParams | undefined;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      assert.equal(String(input), 'https://api.test/oauth/revoke');
      assert.equal(init?.method, 'POST');
      revokeForm = new URLSearchParams(String(init?.body));
      return new Response('', { status: 200 });
    }) as typeof fetch;

    const result = await logoutOAuth({ credentialsFile: file, fetchImpl });
    assert.deepEqual(result, { hadCredentials: true, revoked: true });
    assert.equal(revokeForm?.get('token'), 'refresh-1');
    assert.equal(revokeForm?.get('client_id'), 'client-1');
    assert.equal(revokeForm?.get('token_type_hint'), 'refresh_token');
    assert.equal(await loadStoredCredentials(file), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('logout elimina credenciales locales aunque falle la revocación remota', async () => {
  const { dir, file } = await tempCredentialsFile();
  try {
    await saveStoredCredentials(file, makeCredentials());

    const fetchImpl = (async () => jsonResponse({ error: 'server_error' }, 500)) as unknown as typeof fetch;
    const result = await logoutOAuth({ credentialsFile: file, fetchImpl });

    assert.equal(result.hadCredentials, true);
    assert.equal(result.revoked, false);
    assert.match(result.warning || '', /No se pudo revocar el token/);
    assert.equal(await loadStoredCredentials(file), null);

    const empty = await logoutOAuth({ credentialsFile: file, fetchImpl });
    assert.deepEqual(empty, { hadCredentials: false, revoked: false });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
