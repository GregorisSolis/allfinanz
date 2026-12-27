import { loadConfig } from '../config.js';
import { loginWithBrowser } from '../oauth/login.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const credentials = await loginWithBrowser({
    apiUrl: config.apiUrl,
    issuer: config.oauthIssuer,
    credentialsFile: config.credentialsFile,
    readOnly: config.readOnly,
    timeoutMs: config.timeoutMs,
    log: message => console.error(message),
  });

  console.error(
    `Login OAuth completado para ${credentials.issuer} (scope: ${credentials.scope}). Credenciales guardadas en ${config.credentialsFile}.`,
  );
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
