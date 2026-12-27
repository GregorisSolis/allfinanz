#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AllfinanzClient } from './allfinanzClient.js';
import { loadConfig } from './config.js';
import { OAuthTokenManager } from './oauth/tokenManager.js';
import { createServer } from './server.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const oauthTokenSource = new OAuthTokenManager({
    apiUrl: config.apiUrl,
    credentialsFile: config.credentialsFile,
    timeoutMs: config.timeoutMs,
  });

  if (!config.token && !(config.email && config.password)) {
    const hasOAuth = await oauthTokenSource.hasStoredCredentials();
    if (!hasOAuth) {
      throw new Error(
        'No hay credenciales de Allfinanz. Ejecuta `npm run login` en mcp/ o configura ALLFINANZ_TOKEN o ALLFINANZ_EMAIL/ALLFINANZ_PASSWORD.',
      );
    }
  }

  const client = new AllfinanzClient({
    baseUrl: config.apiUrl,
    token: config.token,
    email: config.email,
    password: config.password,
    timeoutMs: config.timeoutMs,
    oauthTokenSource,
  });

  const server = createServer({ client, readOnly: config.readOnly });
  const transport = new StdioServerTransport();
  await server.connect(transport);

  console.error(
    `Allfinanz MCP iniciado por stdio (${config.readOnly ? 'solo lectura' : 'lectura y escritura'}) contra ${config.apiUrl}`,
  );
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
