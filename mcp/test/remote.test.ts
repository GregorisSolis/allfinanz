import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server, type ServerResponse } from 'node:http';
import { before, test } from 'node:test';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createRemoteApp, type RemoteAppOptions } from '../src/remote/app.js';
import { loadRemoteConfig } from '../src/remote/config.js';

type GeneratedKeyPair = Awaited<ReturnType<typeof generateKeyPair>>;

interface TestKeys {
  privateKey: GeneratedKeyPair['privateKey'];
  publicKey: GeneratedKeyPair['publicKey'];
  jwk: Record<string, unknown>;
}

interface ApiCall {
  method: string;
  pathname: string;
  authorization?: string;
  body: string;
}

interface MockBackend {
  origin: string;
  calls: ApiCall[];
  close(): Promise<void>;
}

interface McpTestServer {
  baseUrl: string;
  resource: string;
  close(): Promise<void>;
}

let testKeys: TestKeys;

const KID = 'test-key';

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No se pudo obtener el puerto de prueba.');
  }
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close(error => (error ? reject(error) : resolve()));
  });
}

before(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  const publicJwk = await exportJWK(pair.publicKey);
  testKeys = {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    jwk: {
      ...publicJwk,
      kid: KID,
      use: 'sig',
      alg: 'RS256',
    },
  };
});

async function signAccessToken(options: {
  issuer: string;
  audience: string;
  scope?: string;
  typ?: string;
  sub?: string;
  exp?: string | number;
  clientId?: string;
}): Promise<string> {
  const payload: Record<string, unknown> = {
    typ: options.typ ?? 'oauth-access',
    scope: options.scope ?? 'allfinanz:read',
  };
  if (options.clientId !== undefined) payload.client_id = options.clientId;

  const jwt = new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setSubject(options.sub ?? 'user-1')
    .setIssuer(options.issuer)
    .setAudience(options.audience)
    .setIssuedAt()
    .setExpirationTime(options.exp ?? '5m');

  return jwt.sign(testKeys.privateKey);
}

async function startBackend(): Promise<MockBackend> {
  const calls: ApiCall[] = [];
  const server = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks).toString('utf8');
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    const authorization =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
    calls.push({ method: req.method || '', pathname, authorization, body });

    if (pathname === '/.well-known/jwks.json') {
      writeJson(res, 200, { keys: [testKeys.jwk] });
      return;
    }

    if (pathname === '/oauth/introspect' && req.method === 'POST') {
      writeJson(res, 200, { active: true });
      return;
    }

    if (pathname === '/user/info-user' && req.method === 'GET') {
      writeJson(res, 200, {
        user: {
          name: 'Ana',
          email: 'ana@example.com',
          salary: 500000,
          salary_day: 5,
          savings: 10000,
          password: 'secret',
        },
      });
      return;
    }

    if (pathname === '/user/edit' && req.method === 'PUT') {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      writeJson(res, 200, {
        user: {
          name: typeof parsed.name === 'string' ? parsed.name : 'Ana',
          email: 'ana@example.com',
          salary: 600000,
          salary_day: 5,
          savings: 10000,
        },
      });
      return;
    }

    writeJson(res, 404, { message: 'not found' });
  });

  const port = await listen(server);
  return {
    origin: `http://127.0.0.1:${port}`,
    calls,
    close: () => closeServer(server),
  };
}

async function startMcpServer(
  env: NodeJS.ProcessEnv,
  options: Omit<RemoteAppOptions, 'config'> = {},
): Promise<McpTestServer> {
  let app: ReturnType<typeof createRemoteApp> | undefined;
  const server = createHttpServer((req, res) => {
    if (!app) {
      writeJson(res, 503, { error: 'not_ready' });
      return;
    }
    void app.handleRequest(req, res).catch(error => {
      console.error('Error en servidor MCP de prueba:', error);
      if (!res.headersSent) writeJson(res, 500, { error: 'test_server_error' });
      else if (!res.writableEnded) res.end();
    });
  });

  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  const resource = `${baseUrl}/mcp`;
  app = createRemoteApp({
    config: loadRemoteConfig({ ...env, MCP_PUBLIC_URL: resource }),
    ...options,
  });

  return {
    baseUrl,
    resource,
    close: () => closeServer(server),
  };
}

async function connectMcp(
  resource: string,
  token: string,
): Promise<{
  client: Client;
  close(): Promise<void>;
}> {
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: {
      headers: { Authorization: `Bearer ${token}` },
    },
  });
  const client = new Client({ name: 'allfinanz-remote-test', version: '1.0.0' });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
    },
  };
}

function firstText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = result.content;
  assert.ok(Array.isArray(content) && content.length > 0);
  const first = content[0] as { type?: string; text?: string };
  assert.equal(first.type, 'text');
  assert.equal(typeof first.text, 'string');
  return first.text as string;
}

test('loadRemoteConfig valida URLs, resource y orígenes permitidos', () => {
  const defaults = loadRemoteConfig({});
  assert.equal(defaults.apiUrl, 'https://allfinanz.vercel.app');
  assert.equal(defaults.issuer, 'https://allfinanz.vercel.app');
  assert.equal(defaults.resource, 'http://localhost:3000/mcp');
  assert.equal(
    defaults.metadataUrl,
    'http://localhost:3000/.well-known/oauth-protected-resource/mcp',
  );
  assert.equal(defaults.readOnly, false);
  assert.equal(defaults.allowedOrigins, '*');
  assert.deepEqual(defaults.scopesSupported, ['allfinanz:read', 'allfinanz:write']);

  const configured = loadRemoteConfig({
    ALLFINANZ_API_URL: 'https://api.test/',
    ALLFINANZ_OAUTH_ISSUER: 'https://auth.test/',
    MCP_PUBLIC_URL: 'https://mcp.test/mcp',
    MCP_ALLOWED_ORIGINS: 'https://chatgpt.com, https://claude.ai/',
    ALLFINANZ_MCP_READ_ONLY: '1',
    ALLFINANZ_TIMEOUT_MS: '15000',
  });
  assert.equal(configured.apiUrl, 'https://api.test');
  assert.equal(configured.issuer, 'https://auth.test');
  assert.equal(configured.jwksUrl.href, 'https://auth.test/.well-known/jwks.json');
  assert.equal(configured.resource, 'https://mcp.test/mcp');
  assert.equal(configured.metadataUrl, 'https://mcp.test/.well-known/oauth-protected-resource/mcp');
  assert.deepEqual(configured.allowedOrigins, ['https://chatgpt.com', 'https://claude.ai']);
  assert.equal(configured.readOnly, true);
  assert.equal(configured.timeoutMs, 15000);

  const vercel = loadRemoteConfig({ VERCEL_PROJECT_PRODUCTION_URL: 'mcp.example.com' });
  assert.equal(vercel.resource, 'https://mcp.example.com/mcp');
  assert.equal(vercel.metadataUrl, 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp');

  assert.throws(
    () => loadRemoteConfig({ MCP_PUBLIC_URL: 'http://mcp.example.com/mcp' }),
    /HTTPS/,
  );
  assert.throws(() => loadRemoteConfig({ MCP_PUBLIC_URL: 'https://mcp.example.com/other' }), /\/mcp/);
  assert.throws(() => loadRemoteConfig({ MCP_ALLOWED_ORIGINS: 'https://chatgpt.com/path' }), /orígenes/);
  assert.throws(() => loadRemoteConfig({ ALLFINANZ_TIMEOUT_MS: '0' }), /ALLFINANZ_TIMEOUT_MS/);
});

test('sirve metadata OAuth protegida, CORS y exige Bearer en MCP', async () => {
  const server = await startMcpServer({
    ALLFINANZ_API_URL: 'https://api.test',
    ALLFINANZ_OAUTH_ISSUER: 'https://auth.test',
    MCP_ALLOWED_ORIGINS: 'https://chatgpt.com',
  });

  try {
    const metadataUrls = [
      `${server.baseUrl}/.well-known/oauth-protected-resource/mcp`,
      `${server.baseUrl}/.well-known/oauth-protected-resource`,
    ];
    for (const url of metadataUrls) {
      const response = await fetch(url, { headers: { Origin: 'https://chatgpt.com' } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), 'https://chatgpt.com');
      assert.match(
        response.headers.get('access-control-expose-headers') ?? '',
        /WWW-Authenticate/,
      );
      const metadata = (await response.json()) as Record<string, unknown>;
      assert.equal(metadata.resource, server.resource);
      assert.deepEqual(metadata.authorization_servers, ['https://auth.test']);
      assert.deepEqual(metadata.scopes_supported, ['allfinanz:read', 'allfinanz:write']);
      assert.deepEqual(metadata.bearer_methods_supported, ['header']);
      assert.equal(metadata.resource_name, 'Allfinanz MCP');
    }

    const preflight = await fetch(server.resource, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://chatgpt.com',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization, Content-Type',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://chatgpt.com');
    assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/);
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /Authorization/);

    const blockedPreflight = await fetch(server.resource, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(blockedPreflight.status, 403);
    assert.equal(blockedPreflight.headers.get('access-control-allow-origin'), null);

    const methodNotAllowed = await fetch(server.resource, {
      headers: { Origin: 'https://chatgpt.com' },
    });
    assert.equal(methodNotAllowed.status, 405);
    assert.equal(methodNotAllowed.headers.get('allow'), 'POST, OPTIONS');

    const noAuth = await fetch(server.resource, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noAuth.status, 401);
    const challenge = noAuth.headers.get('www-authenticate') ?? '';
    assert.match(challenge, /^Bearer /);
    assert.ok(
      challenge.includes(
        `resource_metadata="${server.baseUrl}/.well-known/oauth-protected-resource/mcp"`,
      ),
    );
    const noAuthBody = (await noAuth.json()) as Record<string, unknown>;
    assert.equal(noAuthBody.error, 'unauthorized');

    const badToken = await fetch(server.resource, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer not-a-token',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(badToken.status, 401);
    assert.match(badToken.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
  } finally {
    await server.close();
  }
});

test('MCP remoto valida JWT RS256 con JWKS, aplica scopes y reenvía Bearer a la API', async () => {
  const backend = await startBackend();
  const mcp = await startMcpServer({
    ALLFINANZ_API_URL: backend.origin,
    ALLFINANZ_OAUTH_ISSUER: backend.origin,
    MCP_ALLOWED_ORIGINS: 'https://chatgpt.com',
  });

  try {
    const readToken = await signAccessToken({
      issuer: backend.origin,
      audience: mcp.resource,
      scope: 'allfinanz:read',
      clientId: 'chatgpt-client',
    });
    const readConnection = await connectMcp(mcp.resource, readToken);
    try {
      const listed = await readConnection.client.listTools();
      const names = listed.tools.map(tool => tool.name);
      assert.ok(names.includes('get_profile'));
      assert.ok(names.includes('list_transactions'));
      assert.ok(!names.includes('update_profile'));
      assert.ok(!names.includes('create_transaction'));

      const deniedWrite = await fetch(mcp.resource, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${readToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 41,
          method: 'tools/call',
          params: { name: 'create_transaction', arguments: {} },
        }),
      });
      assert.equal(deniedWrite.status, 403);
      assert.match(deniedWrite.headers.get('www-authenticate') ?? '', /scope="allfinanz:write"/);
      const deniedBody = (await deniedWrite.json()) as Record<string, unknown>;
      assert.equal(deniedBody.error, 'insufficient_scope');

      const result = await readConnection.client.callTool({ name: 'get_profile', arguments: {} });
      assert.equal(result.isError ?? false, false);
      const parsed = JSON.parse(firstText(result)) as {
        user: { name: string; salary: number; savings: number };
      };
      assert.equal(parsed.user.name, 'Ana');
      assert.equal(parsed.user.salary, 5000);
      assert.equal(parsed.user.savings, 100);
    } finally {
      await readConnection.close();
    }

    const infoCalls = backend.calls.filter(call => call.pathname === '/user/info-user');
    assert.equal(infoCalls.length, 1);
    assert.equal(infoCalls[0].method, 'GET');
    assert.equal(infoCalls[0].authorization, `Bearer ${readToken}`);

    const writeToken = await signAccessToken({
      issuer: backend.origin,
      audience: mcp.resource,
      scope: 'allfinanz:read allfinanz:write',
    });
    const writeConnection = await connectMcp(mcp.resource, writeToken);
    try {
      const listed = await writeConnection.client.listTools();
      const names = listed.tools.map(tool => tool.name);
      assert.ok(names.includes('get_profile'));
      assert.ok(names.includes('create_transaction'));
      assert.ok(names.includes('update_transaction'));
      assert.ok(!names.includes('delete_transaction'));
      assert.ok(!names.includes('update_profile'));

    } finally {
      await writeConnection.close();
    }

    const wrongAudience = await signAccessToken({
      issuer: backend.origin,
      audience: 'https://other.example/mcp',
    });
    const wrongAudienceResponse = await fetch(mcp.resource, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${wrongAudience}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(wrongAudienceResponse.status, 401);
    assert.match(wrongAudienceResponse.headers.get('www-authenticate') ?? '', /invalid_token/);

    const wrongTyp = await signAccessToken({
      issuer: backend.origin,
      audience: mcp.resource,
      typ: 'JWT',
    });
    const wrongTypResponse = await fetch(mcp.resource, {
      method: 'POST',
      headers: { Authorization: `Bearer ${wrongTyp}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(wrongTypResponse.status, 401);

    const expired = await signAccessToken({
      issuer: backend.origin,
      audience: mcp.resource,
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    const expiredResponse = await fetch(mcp.resource, {
      method: 'POST',
      headers: { Authorization: `Bearer ${expired}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(expiredResponse.status, 401);

    const writeOnly = await signAccessToken({
      issuer: backend.origin,
      audience: mcp.resource,
      scope: 'allfinanz:write',
    });
    const writeOnlyResponse = await fetch(mcp.resource, {
      method: 'POST',
      headers: { Authorization: `Bearer ${writeOnly}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(writeOnlyResponse.status, 403);
    const scopeChallenge = writeOnlyResponse.headers.get('www-authenticate') ?? '';
    assert.match(scopeChallenge, /error="insufficient_scope"/);
    assert.match(scopeChallenge, /scope="allfinanz:read"/);
    const writeOnlyBody = (await writeOnlyResponse.json()) as Record<string, unknown>;
    assert.equal(writeOnlyBody.error, 'insufficient_scope');
  } finally {
    await mcp.close();
    await backend.close();
  }
});

test('ALLFINANZ_MCP_READ_ONLY oculta escrituras incluso con scope write', async () => {
  const backend = await startBackend();
  const mcp = await startMcpServer({
    ALLFINANZ_API_URL: backend.origin,
    ALLFINANZ_OAUTH_ISSUER: backend.origin,
    ALLFINANZ_MCP_READ_ONLY: '1',
  });

  try {
    const writeToken = await signAccessToken({
      issuer: backend.origin,
      audience: mcp.resource,
      scope: 'allfinanz:read allfinanz:write',
    });
    const connection = await connectMcp(mcp.resource, writeToken);
    try {
      const listed = await connection.client.listTools();
      const names = listed.tools.map(tool => tool.name);
      assert.ok(names.includes('get_profile'));
      assert.ok(!names.includes('update_profile'));
      assert.ok(!names.includes('create_transaction'));
      assert.ok(!names.includes('delete_transaction'));
    } finally {
      await connection.close();
    }
  } finally {
    await mcp.close();
    await backend.close();
  }
});
