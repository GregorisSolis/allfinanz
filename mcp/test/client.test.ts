import assert from 'node:assert/strict';
import test from 'node:test';
import { AllfinanzClient, ApiError } from '../src/allfinanzClient.js';
import type { AccessTokenOptions, OAuthTokenSource } from '../src/oauth/tokenManager.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('usa el token configurado en el header Authorization', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return jsonResponse({ user: { name: 'Ana' } });
  }) as typeof fetch;

  const client = new AllfinanzClient({ baseUrl: 'https://api.test/', token: 'token-123', fetchImpl });
  const result = await client.request('GET', '/user/info-user');

  assert.deepEqual(result, { user: { name: 'Ana' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.test/user/info-user');
  const headers = calls[0].init?.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer token-123');
});

test('hace login automático con email/password cuando no hay token', async () => {
  const calls: Array<{ url: string; method: string; auth?: string }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(url), method: init?.method ?? 'GET', auth: headers.Authorization });

    if (String(url).endsWith('/user/authenticate')) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.email, 'ana@example.com');
      assert.equal(body.password, 'secret');
      return jsonResponse({ token: 'tok-auto', user: { name: 'Ana' } });
    }

    assert.equal(headers.Authorization, 'Bearer tok-auto');
    return jsonResponse({ user: { name: 'Ana' } });
  }) as typeof fetch;

  const client = new AllfinanzClient({
    baseUrl: 'https://api.test',
    email: 'ana@example.com',
    password: 'secret',
    fetchImpl,
  });

  const result = await client.request('GET', '/user/info-user');
  assert.deepEqual(result, { user: { name: 'Ana' } });
  assert.deepEqual(
    calls.map(call => `${call.method} ${call.url}`),
    ['POST https://api.test/user/authenticate', 'GET https://api.test/user/info-user'],
  );
});

test('reintenta una vez tras 401 renovando el token', async () => {
  let authCount = 0;
  let listCount = 0;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const target = String(url);

    if (target.endsWith('/user/authenticate')) {
      authCount += 1;
      return jsonResponse({ token: `tok-${authCount}` });
    }

    if (target.endsWith('/transaction/list')) {
      listCount += 1;
      if (listCount === 1) {
        assert.equal(headers.Authorization, 'Bearer tok-1');
        return jsonResponse({ message: 'Token expired' }, 401);
      }
      assert.equal(headers.Authorization, 'Bearer tok-2');
      return jsonResponse({ success: true, transactions: { relatives: [], fixed: [] } });
    }

    return jsonResponse({ message: 'not found' }, 404);
  }) as typeof fetch;

  const client = new AllfinanzClient({
    baseUrl: 'https://api.test',
    email: 'ana@example.com',
    password: 'secret',
    fetchImpl,
  });

  const result = await client.request('GET', '/transaction/list');
  assert.deepEqual(result, { success: true, transactions: { relatives: [], fixed: [] } });
  assert.equal(authCount, 2);
  assert.equal(listCount, 2);
});

test('mapea errores HTTP a ApiError con el mensaje de la API', async () => {
  const fetchImpl = (async () =>
    jsonResponse({ message: 'Invalid amount.' }, 400)) as unknown as typeof fetch;

  const client = new AllfinanzClient({ baseUrl: 'https://api.test', token: 'tok', fetchImpl });

  await assert.rejects(
    () => client.request('POST', '/transaction', { body: { amount: 0 } }),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 400);
      assert.equal(error.message, 'Invalid amount.');
      return true;
    },
  );
});

test('traduce credenciales inválidas en el login', async () => {
  const fetchImpl = (async () =>
    jsonResponse({ message: 'Invalid password' }, 400)) as unknown as typeof fetch;

  const client = new AllfinanzClient({
    baseUrl: 'https://api.test',
    email: 'ana@example.com',
    password: 'bad',
    fetchImpl,
  });

  await assert.rejects(
    () => client.request('GET', '/user/info-user'),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.message, 'Email o contraseña incorrectos.');
      return true;
    },
  );
});

test('prioriza el token estático sobre OAuth y el login legado', async () => {
  let oauthCalls = 0;
  let authCalls = 0;
  const oauthTokenSource: OAuthTokenSource = {
    async getAccessToken() {
      oauthCalls += 1;
      return 'oauth-token';
    },
  };
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (String(url).endsWith('/user/authenticate')) {
      authCalls += 1;
      return jsonResponse({ token: 'legacy-token' });
    }
    assert.equal(headers.Authorization, 'Bearer static-token');
    return jsonResponse({ ok: true });
  }) as typeof fetch;

  const client = new AllfinanzClient({
    baseUrl: 'https://api.test',
    token: 'static-token',
    email: 'ana@example.com',
    password: 'secret',
    oauthTokenSource,
    fetchImpl,
  });

  assert.deepEqual(await client.request('GET', '/user/info-user'), { ok: true });
  assert.equal(oauthCalls, 0);
  assert.equal(authCalls, 0);
});

test('prioriza OAuth sobre email/password cuando hay access token', async () => {
  const oauthTokenSource: OAuthTokenSource = {
    async getAccessToken() {
      return 'oauth-token';
    },
  };
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.ok(!String(url).endsWith('/user/authenticate'));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer oauth-token');
    return jsonResponse({ ok: true });
  }) as typeof fetch;

  const client = new AllfinanzClient({
    baseUrl: 'https://api.test',
    email: 'ana@example.com',
    password: 'secret',
    oauthTokenSource,
    fetchImpl,
  });

  assert.deepEqual(await client.request('GET', '/user/info-user'), { ok: true });
});

test('usa login legado si no hay token OAuth guardado', async () => {
  const oauthTokenSource: OAuthTokenSource = {
    async getAccessToken() {
      return undefined;
    },
  };
  let authCalls = 0;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (String(url).endsWith('/user/authenticate')) {
      authCalls += 1;
      return jsonResponse({ token: 'legacy-token' });
    }
    assert.equal(headers.Authorization, 'Bearer legacy-token');
    return jsonResponse({ ok: true });
  }) as typeof fetch;

  const client = new AllfinanzClient({
    baseUrl: 'https://api.test',
    email: 'ana@example.com',
    password: 'secret',
    oauthTokenSource,
    fetchImpl,
  });

  assert.deepEqual(await client.request('GET', '/user/info-user'), { ok: true });
  assert.equal(authCalls, 1);
});

test('usa OAuth guardado y lo renueva una vez tras 401', async () => {
  const calls: Array<AccessTokenOptions | undefined> = [];
  const oauthTokenSource: OAuthTokenSource = {
    async getAccessToken(options) {
      calls.push(options);
      return options?.forceRefresh ? 'oauth-new' : 'oauth-old';
    },
  };
  const seenAuth: string[] = [];
  let listCalls = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seenAuth.push(headers.Authorization || '');
    listCalls += 1;
    if (listCalls === 1) return jsonResponse({ message: 'Unauthorized' }, 401);
    return jsonResponse({ success: true, transactions: { relatives: [], fixed: [] } });
  }) as typeof fetch;

  const client = new AllfinanzClient({
    baseUrl: 'https://api.test',
    oauthTokenSource,
    fetchImpl,
  });

  const result = await client.request('GET', '/transaction/list');
  assert.deepEqual(result, { success: true, transactions: { relatives: [], fixed: [] } });
  assert.deepEqual(seenAuth, ['Bearer oauth-old', 'Bearer oauth-new']);
  assert.deepEqual(calls, [undefined, { forceRefresh: true, rejectedToken: 'oauth-old' }]);
});

test('mapea fallo de renovación OAuth a ApiError 401 legible', async () => {
  const oauthTokenSource: OAuthTokenSource = {
    async getAccessToken(options) {
      if (options?.forceRefresh) {
        throw new Error('La sesión OAuth de Allfinanz expiró o fue revocada (invalid_grant). Ejecuta npm run login en mcp/.');
      }
      return 'oauth-old';
    },
  };
  const fetchImpl = (async () => jsonResponse({ message: 'Unauthorized' }, 401)) as unknown as typeof fetch;

  const client = new AllfinanzClient({
    baseUrl: 'https://api.test',
    oauthTokenSource,
    fetchImpl,
  });

  await assert.rejects(
    () => client.request('GET', '/transaction/list'),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 401);
      assert.match(error.message, /sesión OAuth de Allfinanz expiró/);
      return true;
    },
  );
});

test('exige alguna fuente de autenticación antes de llamar a la API', async () => {
  let fetchCalls = 0;
  const fetchImpl = (async () => {
    fetchCalls += 1;
    return jsonResponse({ ok: true });
  }) as unknown as typeof fetch;

  const client = new AllfinanzClient({ baseUrl: 'https://api.test', fetchImpl });

  await assert.rejects(
    () => client.request('GET', '/user/info-user'),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 401);
      assert.match(error.message, /npm run login/);
      return true;
    },
  );
  assert.equal(fetchCalls, 0);
});
