import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { AllfinanzClient } from '../allfinanzClient.js';
import { createServer } from '../server.js';
import {
  createRemoteTokenVerifier,
  RemoteAuthUnavailableError,
  type RemoteAuthContext,
  type RemoteTokenVerifier,
} from './auth.js';
import {
  getProtectedResourceMetadataPaths,
  type RemoteConfig,
} from './config.js';

type RequestWithBody = IncomingMessage & { body?: unknown };

export interface RemoteAppOptions {
  config: RemoteConfig;
  verifier?: RemoteTokenVerifier;
  apiFetchImpl?: typeof fetch;
  createClient?: (auth: RemoteAuthContext) => AllfinanzClient;
}

export interface RemoteApp {
  handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
  handleMcpRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
  handleMetadataRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

function applyCors(req: IncomingMessage, res: ServerResponse, config: RemoteConfig): void {
  if (config.allowedOrigins === '*') {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else {
    const existingVary = res.getHeader('Vary');
    const vary = Array.isArray(existingVary)
      ? existingVary.join(', ')
      : typeof existingVary === 'string'
        ? existingVary
        : '';
    if (!/\bOrigin\b/i.test(vary)) {
      res.setHeader('Vary', vary ? `${vary}, Origin` : 'Origin');
    }

    const origin = req.headers.origin;
    if (typeof origin === 'string' && config.allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
  }

  res.setHeader(
    'Access-Control-Expose-Headers',
    'WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version',
  );
}

function sendPreflight(req: IncomingMessage, res: ServerResponse, config: RemoteConfig): void {
  applyCors(req, res, config);
  const origin = req.headers.origin;
  if (
    config.allowedOrigins !== '*' &&
    typeof origin === 'string' &&
    !config.allowedOrigins.includes(origin)
  ) {
    res.statusCode = 403;
    res.end();
    return;
  }

  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
  );
  res.setHeader('Access-Control-Max-Age', '86400');
  res.statusCode = 204;
  res.end();
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(payload));
}

function sendBearerChallenge(
  res: ServerResponse,
  config: RemoteConfig,
  details: { error?: string; scope?: string } = {},
): void {
  const params: string[] = [];
  if (details.error) params.push(`error="${details.error}"`);
  if (details.scope) params.push(`scope="${details.scope}"`);
  params.push(`resource_metadata="${config.metadataUrl}"`);
  res.setHeader('WWW-Authenticate', `Bearer ${params.join(', ')}`);
}

function extractBearerToken(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return undefined;
  const token = match[1].trim();
  return token || undefined;
}

async function getParsedBody(req: RequestWithBody): Promise<unknown | undefined> {
  const body = req.body;
  if (body === undefined) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (chunks.length === 0) return undefined;
    const text = Buffer.concat(chunks).toString('utf8');
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  if (typeof body === 'string') {
    try {
      return JSON.parse(body) as unknown;
    } catch {
      return body;
    }
  }
  if (Buffer.isBuffer(body)) {
    const text = body.toString('utf8');
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  return body;
}

function requestsWriteTool(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some(message => {
    if (!message || typeof message !== 'object') return false;
    const request = message as { method?: unknown; params?: { name?: unknown } };
    return request.method === 'tools/call' &&
      (request.params?.name === 'create_transaction' || request.params?.name === 'update_transaction');
  });
}

function getPathname(req: IncomingMessage): string {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (pathname.length > 1) return pathname.replace(/\/+$/, '');
  return pathname;
}

export function createRemoteApp(options: RemoteAppOptions): RemoteApp {
  const { config } = options;
  const verifyToken =
    options.verifier ??
    createRemoteTokenVerifier({
      issuer: config.issuer,
      audience: config.resource,
      jwksUrl: config.jwksUrl,
    });
  const createClient =
    options.createClient ??
    ((auth: RemoteAuthContext): AllfinanzClient => {
      const clientOptions: ConstructorParameters<typeof AllfinanzClient>[0] = {
        baseUrl: config.apiUrl,
        token: auth.token,
        timeoutMs: config.timeoutMs,
      };
      if (options.apiFetchImpl) clientOptions.fetchImpl = options.apiFetchImpl;
      return new AllfinanzClient(clientOptions);
    });

  const handleMetadataRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    if ((req.method || 'GET').toUpperCase() === 'OPTIONS') {
      sendPreflight(req, res, config);
      return;
    }

    applyCors(req, res, config);
    if ((req.method || 'GET').toUpperCase() !== 'GET') {
      res.setHeader('Allow', 'GET, OPTIONS');
      sendJson(res, 405, {
        error: 'method_not_allowed',
        error_description: 'Usa GET para los metadatos OAuth del recurso.',
      });
      return;
    }

    res.setHeader('Cache-Control', 'public, max-age=300');
    sendJson(res, 200, {
      resource: config.resource,
      authorization_servers: [config.issuer],
      scopes_supported: [...config.scopesSupported],
      bearer_methods_supported: ['header'],
      resource_name: config.resourceName,
    });
  };

  const handleMcpRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      sendPreflight(req, res, config);
      return;
    }

    applyCors(req, res, config);
    res.setHeader('Cache-Control', 'no-store');

    if (method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, {
        error: 'method_not_allowed',
        error_description: 'Usa POST para Streamable HTTP MCP.',
      });
      return;
    }

    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      sendBearerChallenge(res, config);
      sendJson(res, 401, {
        error: 'unauthorized',
        error_description: 'Se requiere un access token Bearer.',
      });
      return;
    }

    let auth: RemoteAuthContext | null;
    try {
      auth = await verifyToken(token);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[mcp-remote] Error verificando token: ${message}`);
      res.setHeader('Retry-After', '5');
      sendJson(res, 503, {
        error: 'temporarily_unavailable',
        error_description: 'No se pudo verificar el token OAuth en este momento.',
      });
      return;
    }

    if (!auth) {
      sendBearerChallenge(res, config, { error: 'invalid_token' });
      sendJson(res, 401, {
        error: 'invalid_token',
        error_description: 'Access token inválido o expirado.',
      });
      return;
    }

    if (!auth.scopes.includes('allfinanz:read')) {
      sendBearerChallenge(res, config, {
        error: 'insufficient_scope',
        scope: 'allfinanz:read',
      });
      sendJson(res, 403, {
        error: 'insufficient_scope',
        error_description: 'Se requiere el alcance allfinanz:read.',
      });
      return;
    }

    const hasWriteScope = auth.scopes.includes('allfinanz:write');
    const parsedBody = await getParsedBody(req);
    if (requestsWriteTool(parsedBody) && (!hasWriteScope || config.readOnly)) {
      const scope = 'allfinanz:write';
      sendBearerChallenge(res, config, { error: 'insufficient_scope', scope });
      sendJson(res, 403, {
        error: 'insufficient_scope',
        error_description: config.readOnly
          ? 'Las escrituras del MCP están deshabilitadas por configuración.'
          : 'Se requiere el alcance allfinanz:write para crear o actualizar transacciones.',
      });
      return;
    }

    const client = createClient(auth);
    const server = createServer({ client, readOnly: true, transactionWriteEnabled: hasWriteScope && !config.readOnly });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    let cleanedUp = false;
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    };
    res.on('close', cleanup);

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      cleanup();
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[mcp-remote] Error procesando solicitud MCP: ${message}`);
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: 'server_error',
          error_description: 'Error interno del MCP remoto.',
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  };

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      sendPreflight(req, res, config);
      return;
    }

    let pathname: string;
    try {
      pathname = getPathname(req);
    } catch {
      applyCors(req, res, config);
      sendJson(res, 400, { error: 'invalid_request' });
      return;
    }

    if (getProtectedResourceMetadataPaths(config.resource).includes(pathname)) {
      await handleMetadataRequest(req, res);
      return;
    }

    if (pathname === new URL(config.resource).pathname) {
      await handleMcpRequest(req, res);
      return;
    }

    applyCors(req, res, config);
    sendJson(res, 404, { error: 'not_found' });
  };

  return { handleRequest, handleMcpRequest, handleMetadataRequest };
}

export { RemoteAuthUnavailableError };
