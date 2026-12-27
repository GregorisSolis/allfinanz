export const SUPPORTED_SCOPES = ['allfinanz:read', 'allfinanz:write'] as const;

export interface RemoteConfig {
  apiUrl: string;
  issuer: string;
  jwksUrl: URL;
  resource: string;
  metadataUrl: string;
  scopesSupported: readonly string[];
  readOnly: boolean;
  timeoutMs: number;
  allowedOrigins: '*' | string[];
  resourceName: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

function parseAbsoluteUrl(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error(`${label} no es una URL válida.`);
  }

  if (!isRecord(url) || url.username || url.password) {
    throw new Error(`${label} no debe incluir credenciales.`);
  }
  if (url.search || url.hash) {
    throw new Error(`${label} no debe incluir query string ni fragmento.`);
  }
  return url;
}

function assertAllowedProtocol(url: URL, label: string): void {
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && isLoopbackHostname(url.hostname)) return;
  throw new Error(`${label} debe usar HTTPS (o HTTP solo en loopback).`);
}

function normalizeBaseUrl(value: string, label: string): string {
  const url = parseAbsoluteUrl(value, label);
  assertAllowedProtocol(url, label);
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

function normalizeResourceUrl(value: string, label: string): string {
  const url = parseAbsoluteUrl(value, label);
  assertAllowedProtocol(url, label);

  if (url.pathname === '/' || url.pathname === '') url.pathname = '/mcp';
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname !== '/mcp') {
    throw new Error(`${label} debe apuntar al endpoint /mcp.`);
  }
  return `${url.origin}/mcp`;
}

function resolveResource(env: NodeJS.ProcessEnv): string {
  const explicit = env.MCP_PUBLIC_URL?.trim();
  if (explicit) return normalizeResourceUrl(explicit, 'MCP_PUBLIC_URL');

  const vercelHost =
    env.VERCEL_PROJECT_PRODUCTION_URL?.trim() || env.VERCEL_URL?.trim() || '';
  if (vercelHost) {
    const raw = /^https?:\/\//i.test(vercelHost) ? vercelHost : `https://${vercelHost}`;
    const url = parseAbsoluteUrl(raw, 'URL pública de Vercel');
    assertAllowedProtocol(url, 'URL pública de Vercel');
    return normalizeResourceUrl(`${url.origin}/mcp`, 'URL pública de Vercel');
  }

  return normalizeResourceUrl('http://localhost:3000/mcp', 'MCP_PUBLIC_URL');
}

function parseBoolean(value: string | undefined): boolean {
  if (!value) return false;
  return ['1', 'true', 'yes', 'si', 'sí'].includes(value.trim().toLowerCase());
}

function parseAllowedOrigins(value: string | undefined): '*' | string[] {
  if (!value || !value.trim() || value.trim() === '*') return '*';

  const origins = value
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
  if (!origins.length) return '*';

  return origins.map(origin => {
    const url = parseAbsoluteUrl(origin, 'MCP_ALLOWED_ORIGINS');
    assertAllowedProtocol(url, 'MCP_ALLOWED_ORIGINS');
    if (url.pathname !== '/' || url.search || url.hash) {
      throw new Error('MCP_ALLOWED_ORIGINS debe contener solo orígenes (esquema, host y puerto).');
    }
    return url.origin;
  });
}

export function getProtectedResourceMetadataPaths(resource: string): string[] {
  const url = new URL(resource);
  const base = '/.well-known/oauth-protected-resource';
  const pathname = url.pathname.replace(/\/+$/, '');
  if (!pathname || pathname === '/') return [base];
  return [`${base}${pathname}`, base];
}

export function getProtectedResourceMetadataUrl(resource: string): string {
  const url = new URL(resource);
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}/.well-known/oauth-protected-resource${pathname === '/' ? '' : pathname}`;
}

export function loadRemoteConfig(env: NodeJS.ProcessEnv = process.env): RemoteConfig {
  const apiUrl = normalizeBaseUrl(
    env.ALLFINANZ_API_URL?.trim() || 'https://allfinanz.vercel.app',
    'ALLFINANZ_API_URL',
  );
  const issuer = normalizeBaseUrl(
    env.ALLFINANZ_OAUTH_ISSUER?.trim() || apiUrl,
    'ALLFINANZ_OAUTH_ISSUER',
  );
  const resource = resolveResource(env);
  const jwksUrl = new URL(`${issuer}/.well-known/jwks.json`);

  const timeoutValue = Number(env.ALLFINANZ_TIMEOUT_MS || 20000);
  if (!Number.isFinite(timeoutValue) || timeoutValue <= 0) {
    throw new Error('ALLFINANZ_TIMEOUT_MS debe ser un número positivo.');
  }

  return {
    apiUrl,
    issuer,
    jwksUrl,
    resource,
    metadataUrl: getProtectedResourceMetadataUrl(resource),
    scopesSupported: SUPPORTED_SCOPES,
    readOnly: parseBoolean(env.ALLFINANZ_MCP_READ_ONLY),
    timeoutMs: timeoutValue,
    allowedOrigins: parseAllowedOrigins(env.MCP_ALLOWED_ORIGINS),
    resourceName: 'Allfinanz MCP',
  };
}
