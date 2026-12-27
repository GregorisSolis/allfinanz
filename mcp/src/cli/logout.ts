import { loadConfig } from '../config.js';
import { logoutOAuth } from '../oauth/logout.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const result = await logoutOAuth({
    credentialsFile: config.credentialsFile,
    timeoutMs: config.timeoutMs,
  });

  if (result.warning) console.error(result.warning);

  if (!result.hadCredentials) {
    console.error(`No había credenciales OAuth guardadas en ${config.credentialsFile}.`);
    return;
  }

  console.error(
    result.revoked
      ? `Sesión OAuth revocada y credenciales eliminadas (${config.credentialsFile}).`
      : `Credenciales OAuth locales eliminadas (${config.credentialsFile}).`,
  );
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
