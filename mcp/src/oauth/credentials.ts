import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface StoredCredentials {
  version: 1;
  apiUrl: string;
  issuer: string;
  clientId: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  resource: string;
  accessToken: string;
  refreshToken: string;
  scope: string;
  expiresAt: string;
  updatedAt: string;
}

export function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function resolveCredentialsFile(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ALLFINANZ_MCP_CREDENTIALS_FILE?.trim();
  if (configured) return path.resolve(configured);
  return path.join(os.homedir(), '.config', 'allfinanz-mcp', 'credentials.json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`campo ${field} inválido`);
  }
  return value.trim();
}

function optionalString(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new Error(`campo ${field} inválido`);
  return value.trim();
}

export function parseStoredCredentials(value: unknown): StoredCredentials {
  if (!isRecord(value)) throw new Error('formato inválido');
  if (value.version !== 1) throw new Error('versión no soportada');

  const expiresAt = requireString(value, 'expiresAt');
  if (!Number.isFinite(Date.parse(expiresAt))) throw new Error('campo expiresAt inválido');
  const updatedAt = requireString(value, 'updatedAt');
  if (!Number.isFinite(Date.parse(updatedAt))) throw new Error('campo updatedAt inválido');

  const credentials: StoredCredentials = {
    version: 1,
    apiUrl: normalizeUrl(requireString(value, 'apiUrl')),
    issuer: normalizeUrl(requireString(value, 'issuer')),
    clientId: requireString(value, 'clientId'),
    tokenEndpoint: requireString(value, 'tokenEndpoint'),
    resource: requireString(value, 'resource'),
    accessToken: requireString(value, 'accessToken'),
    refreshToken: requireString(value, 'refreshToken'),
    scope: requireString(value, 'scope'),
    expiresAt,
    updatedAt,
  };

  const revocationEndpoint = optionalString(value, 'revocationEndpoint');
  if (revocationEndpoint) credentials.revocationEndpoint = revocationEndpoint;

  return credentials;
}

export async function loadStoredCredentials(filePath: string): Promise<StoredCredentials | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`No se pudo leer el archivo de credenciales OAuth (${filePath}).`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Archivo de credenciales OAuth inválido (${filePath}). Ejecuta npm run login para regenerarlo.`,
    );
  }

  try {
    return parseStoredCredentials(parsed);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'formato inválido';
    throw new Error(
      `Archivo de credenciales OAuth inválido (${filePath}): ${detail}. Ejecuta npm run login para regenerarlo.`,
    );
  }
}

export async function saveStoredCredentials(
  filePath: string,
  credentials: StoredCredentials,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });

  const payload = `${JSON.stringify(credentials, null, 2)}\n`;
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;

  try {
    await fs.writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    await fs.chmod(tempPath, 0o600).catch(() => undefined);
    await fs.rename(tempPath, filePath);
    await fs.chmod(filePath, 0o600).catch(() => undefined);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw new Error(
      `No se pudieron guardar las credenciales OAuth: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function deleteStoredCredentials(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(`No se pudieron eliminar las credenciales OAuth (${filePath}).`);
  }
}
