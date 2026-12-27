import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { normalizeUrl, resolveCredentialsFile } from './oauth/credentials.js';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFilePath = path.join(packageDir, '.env');

dotenv.config({ path: envFilePath, quiet: true });

export interface AppConfig {
  apiUrl: string;
  oauthIssuer: string;
  token?: string;
  email?: string;
  password?: string;
  readOnly: boolean;
  timeoutMs: number;
  credentialsFile: string;
}

function parseBoolean(value: string | undefined): boolean {
  if (!value) return false;
  return ['1', 'true', 'yes', 'si', 'sí'].includes(value.trim().toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const apiUrl = normalizeUrl(env.ALLFINANZ_API_URL || 'https://allfinanz.vercel.app');
  const oauthIssuer = normalizeUrl(env.ALLFINANZ_OAUTH_ISSUER || apiUrl);
  const token = env.ALLFINANZ_TOKEN?.trim() || undefined;
  const email = env.ALLFINANZ_EMAIL?.trim() || undefined;
  const password = env.ALLFINANZ_PASSWORD || undefined;

  const timeoutMs = Number(env.ALLFINANZ_TIMEOUT_MS || 20000);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('ALLFINANZ_TIMEOUT_MS debe ser un número positivo.');
  }

  return {
    apiUrl,
    oauthIssuer,
    token,
    email,
    password,
    readOnly: parseBoolean(env.ALLFINANZ_MCP_READ_ONLY),
    timeoutMs,
    credentialsFile: resolveCredentialsFile(env),
  };
}
