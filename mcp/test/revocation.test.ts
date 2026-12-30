import assert from 'node:assert/strict';
import { createHash, randomBytes, generateKeyPairSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer as createHttpServer, type Server } from 'node:http';
import { before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createRemoteApp } from '../src/remote/app.js';
import { loadRemoteConfig } from '../src/remote/config.js';

const serverRequire = createRequire(new URL('../../server/package.json', import.meta.url));
const serverMongoose = serverRequire('mongoose') as { connect: (...args: unknown[]) => Promise<unknown> };
serverMongoose.connect = async () => serverMongoose;
const express = serverRequire('express') as typeof import('express');
const { mountOAuth } = serverRequire('./src/app/controllers/oauthController.js') as {
  mountOAuth: (app: ReturnType<typeof express>, store: MemoryStore) => void;
};

const USER_ID = '507f1f77bcf86cd799439011';
const CLIENT_ID = 'revocation-test-client';
const REDIRECT_URI = 'http://127.0.0.1:43123/callback';
const RESOURCE = 'https://mcp.revocation.test/mcp';
const TEST_ENV_KEYS = [
  'DATA_BASE_URL',
  'OAUTH_PRIVATE_KEY',
  'OAUTH_PUBLIC_KEY',
  'OAUTH_ISSUER',
  'OAUTH_ALLOWED_RESOURCES',
  'OAUTH_ACCESS_TOKEN_TTL',
  'OAUTH_REFRESH_TOKEN_TTL',
];
const previousEnv = new Map(TEST_ENV_KEYS.map(key => [key, process.env[key]]));

interface OAuthClient {
  clientId: string;
  clientSecretHash?: string;
  tokenEndpointAuthMethod: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  scopes: string[];
}

interface OAuthCode {
  codeHash: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  scopes: string[];
  codeChallenge: string;
  resource: string;
  expiresAt: Date;
  usedAt: Date | null;
}

interface RefreshRecord {
  tokenHash: string;
  familyId: string;
  clientId: string;
  userId: string;
  scopes: string[];
  resource: string;
  expiresAt: Date;
  revokedAt?: Date;
  replacedByHash?: string;
}

interface AccessRecord {
  jti: string;
  familyId: string;
  clientId: string;
  userId: string;
  expiresAt: Date;
  revokedAt?: Date;
}

class MemoryStore {
  clients = new Map<string, OAuthClient>();
  codes = new Map<string, OAuthCode>();
  refreshTokens = new Map<string, RefreshRecord>();
  accessTokens = new Map<string, AccessRecord>();
  revocations = new Map<string, { jti: string; expiresAt: Date }>();

  async findClientById(clientId: string) {
    return this.clients.get(clientId) ?? null;
  }

  async consumeCode({ codeHash, now }: { codeHash: string; now: Date }) {
    const code = this.codes.get(codeHash);
    if (!code || code.usedAt || code.expiresAt <= now) return null;
    code.usedAt = now;
    return code;
  }

  async createRefreshToken(record: RefreshRecord) {
    this.refreshTokens.set(record.tokenHash, record);
    return record;
  }

  async findRefreshTokenByHash(tokenHash: string) {
    return this.refreshTokens.get(tokenHash) ?? null;
  }

  async rotateRefreshToken({ tokenHash, now, replacedByHash }: { tokenHash: string; now: Date; replacedByHash: string }) {
    const record = this.refreshTokens.get(tokenHash);
    if (!record || record.revokedAt || record.expiresAt <= now) return null;
    record.revokedAt = now;
    record.replacedByHash = replacedByHash;
    return record;
  }

  async revokeRefreshFamily(familyId: string, now: Date) {
    for (const record of this.refreshTokens.values()) {
      if (record.familyId === familyId && !record.revokedAt) record.revokedAt = now;
    }
  }

  async createAccessToken(record: AccessRecord) {
    this.accessTokens.set(record.jti, record);
    return record;
  }

  async findAccessTokenByJti(jti: string) {
    return this.accessTokens.get(jti) ?? null;
  }

  async revokeAccessTokensByFamily(familyId: string, now: Date) {
    for (const record of this.accessTokens.values()) {
      if (record.familyId === familyId && !record.revokedAt && record.expiresAt > now) record.revokedAt = now;
    }
  }

  async revokeRefreshFamiliesForClientUser(userId: string, clientId: string, now: Date) {
    const families = new Set<string>();
    for (const record of this.refreshTokens.values()) {
      if (record.userId === userId && record.clientId === clientId && !record.revokedAt && record.expiresAt > now) {
        record.revokedAt = now;
        families.add(record.familyId);
      }
    }
    for (const record of this.accessTokens.values()) {
      if (families.has(record.familyId) && !record.revokedAt) record.revokedAt = now;
    }
    return [...families];
  }

  async revokeAccessToken(record: { jti: string; expiresAt: Date }) {
    if (!this.revocations.has(record.jti)) this.revocations.set(record.jti, record);
    return this.revocations.get(record.jti);
  }

  async isAccessTokenRevoked(jti: string, now = new Date()) {
    const denied = this.revocations.get(jti);
    const access = this.accessTokens.get(jti);
    return Boolean((denied && denied.expiresAt > now) || (access?.revokedAt && access.expiresAt > now));
  }
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No se pudo obtener el puerto de prueba.');
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

let privateKeyPem = '';
let publicKeyPem = '';

before(async () => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  process.env.DATA_BASE_URL = 'mongodb://127.0.0.1:27017/oauth-revocation-test';
  process.env.OAUTH_PRIVATE_KEY = privateKeyPem;
  process.env.OAUTH_PUBLIC_KEY = publicKeyPem;
  process.env.OAUTH_ACCESS_TOKEN_TTL = '900';
  process.env.OAUTH_REFRESH_TOKEN_TTL = '2592000';
});

test('un access token revocado da 401 en MCP y revoca su refresh asociado', async () => {
  const store = new MemoryStore();
  store.clients.set(CLIENT_ID, {
    clientId: CLIENT_ID,
    tokenEndpointAuthMethod: 'none',
    redirectUris: [REDIRECT_URI],
    grantTypes: ['authorization_code', 'refresh_token'],
    responseTypes: ['code'],
    scopes: ['allfinanz:read'],
  });

  const oauthApp = express();
  oauthApp.use(express.json());
  oauthApp.use(express.urlencoded({ extended: true }));
  mountOAuth(oauthApp, store);
  const oauthServer = createHttpServer(oauthApp);
  const oauthPort = await listen(oauthServer);
  const issuer = `http://127.0.0.1:${oauthPort}`;
  process.env.OAUTH_ISSUER = issuer;
  process.env.OAUTH_ALLOWED_RESOURCES = RESOURCE;

  const oauthOrigin = issuer;
  const oauthFetch = async (pathname: string, init?: RequestInit) => fetch(`${oauthOrigin}${pathname}`, init);
  const mcpServer = createHttpServer((req, res) => {
    void remoteApp.handleRequest(req, res).catch(error => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    });
  });
  let remoteApp: ReturnType<typeof createRemoteApp>;
  const mcpPort = await listen(mcpServer);
  const mcpResource = `http://127.0.0.1:${mcpPort}/mcp`;
  remoteApp = createRemoteApp({
    config: loadRemoteConfig({
      ALLFINANZ_API_URL: issuer,
      ALLFINANZ_OAUTH_ISSUER: issuer,
      MCP_PUBLIC_URL: mcpResource,
      ALLFINANZ_MCP_READ_ONLY: '1',
    }),
  });

  try {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const code = randomBytes(32).toString('base64url');
    store.codes.set(sha256(code), {
      codeHash: sha256(code),
      clientId: CLIENT_ID,
      userId: USER_ID,
      redirectUri: REDIRECT_URI,
      scopes: ['allfinanz:read'],
      codeChallenge: challenge,
      resource: mcpResource,
      expiresAt: new Date(Date.now() + 60000),
      usedAt: null,
    });
    process.env.OAUTH_ALLOWED_RESOURCES = `${RESOURCE},${mcpResource}`;

    const issued = await oauthFetch('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
        client_id: CLIENT_ID,
        resource: mcpResource,
      }),
    });
    assert.equal(issued.status, 200);
    const tokens = await issued.json() as { access_token: string; refresh_token: string };

    const mcpRequest = () => fetch(mcpResource, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-03-26',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const transport = new StreamableHTTPClientTransport(new URL(mcpResource), {
      requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    });
    const mcpClient = new Client({ name: 'oauth-revocation-test', version: '1.0.0' });
    await mcpClient.connect(transport);
    const listResult = await mcpClient.listTools();
    assert.ok(listResult.tools.some(tool => tool.name === 'list_transactions'));

    const revoked = await oauthFetch('/oauth/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tokens.access_token, client_id: CLIENT_ID }),
    });
    assert.equal(revoked.status, 200);

    const afterRevoke = await mcpRequest();
    assert.equal(afterRevoke.status, 401);
    const denied = await afterRevoke.json() as { error?: string };
    assert.equal(denied.error, 'invalid_token');

    const refreshed = await oauthFetch('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: CLIENT_ID,
      }),
    });
    assert.equal(refreshed.status, 400);
    const refreshError = await refreshed.json() as { error?: string };
    assert.equal(refreshError.error, 'invalid_grant');
  } finally {
    await closeServer(mcpServer);
    await closeServer(oauthServer);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
