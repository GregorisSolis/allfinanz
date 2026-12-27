# Handoff — Allfinanz MCP + OAuth 2.1

Fecha: 2026-12-27

## Repo y git
- Repo: `/media/gregoris/USB2/Personal/Props/Allfinanz`
- Branch actual: `feat/allfinanz-mcp` (creada desde `master`).
- Sin commits nuevos. `mcp/` (incluye `mcp/public/robots.txt` nuevo) y `AGENTS.md` están untracked; cambios de `server/` y `allfinanz-web/` sin commitear.
- Stash pendiente: `stash@{0}: On master: pending-env`
  - Contiene el cambio sin commit de `allfinanz-web/.env` (`VITE_API_URL` de `http://localhost:8080` a `https://allfinanz.vercel.app`).
  - Restaurar cuando se quiera con `git stash apply stash@{0}` (no aplicado).

## Objetivo actual
- OAuth 2.1 completo implementado y **desplegado en producción**: backend en `https://allfinanz.vercel.app`, consentimiento en `https://allfinanz.web.app`, MCP remoto en `https://allfinanz-mcp.vercel.app/mcp`.
- MCP remoto verificado end-to-end con navegador real y scope `allfinanz:read` (11 tools, `get_profile` OK, refresh revocado).
- Pendiente: conectar/certificar clientes reales ChatGPT, Claude y Muse contra el MCP remoto; no hay commits nuevos.

## Arquitectura acordada
- `server/` es Authorization Server OAuth 2.1 + API de recursos (JWT legado y access tokens RS256).
- `allfinanz-web` hospeda la pantalla pública de consentimiento.
- `mcp/` hace login local por loopback + PKCE S256, guarda credenciales y renueva tokens automáticamente.
- Fase remota: MCP como Resource Server stateless en Vercel, `/.well-known/oauth-protected-resource`, validación Bearer con JWKS (`jose`), CORS y cliente por request.
- Envs remotas en `mcp/` (y proyecto Vercel): `MCP_PUBLIC_URL` (URL pública completa terminando en `/mcp`; fallback Vercel/local), `MCP_ALLOWED_ORIGINS` (`*` o lista), reutiliza `ALLFINANZ_API_URL`, `ALLFINANZ_OAUTH_ISSUER`, `ALLFINANZ_TIMEOUT_MS`, `ALLFINANZ_MCP_READ_ONLY`. El backend debe incluir la URL pública del MCP en `OAUTH_ALLOWED_RESOURCES`.
- Flujo MCP local: descubrir metadata → DCR cliente público (`none`) → abrir navegador en authorize → callback `127.0.0.1` puerto efímero → intercambiar code con PKCE → guardar tokens; logout revoca refresh token y borra archivo local.
- Access JWT RS256 corto (default 900 s); refresh opaco rotativo 30 días con detección de reutilización/familia; scopes `allfinanz:read` y `allfinanz:write`; GET exige read y mutaciones exigen write para tokens OAuth; JWT legado conserva acceso total.
- Envs nuevas en `server/`: `OAUTH_PRIVATE_KEY` (obligatoria para firmar/JWKS), `OAUTH_PUBLIC_KEY`, `OAUTH_ISSUER`, `OAUTH_CONSENT_URL`, `OAUTH_ALLOWED_RESOURCES`, `OAUTH_ACCESS_TOKEN_TTL`, `OAUTH_REFRESH_TOKEN_TTL`, `OAUTH_CODE_TTL`, `OAUTH_REQUEST_TTL`, `OAUTH_KEY_ID`.
- Defaults: issuer = `OAUTH_ISSUER || APP_URL || http://localhost:8080`; consentimiento = `OAUTH_CONSENT_URL` o `https://allfinanz.web.app/oauth/authorize` en prod / `http://localhost:5173/oauth/authorize` en dev.
- `mcp/.env` local quedó apuntando al backend local (`ALLFINANZ_API_URL=http://localhost:8080`, `ALLFINANZ_OAUTH_ISSUER=http://localhost:8080`) con `ALLFINANZ_MCP_READ_ONLY=1`; los placeholders de token/email/password siguen vacíos. El archivo de credenciales por defecto es `~/.config/allfinanz-mcp/credentials.json`.
- `allfinanz-web/.env` local usa `VITE_API_URL='http://localhost:8080'`; API prod `https://allfinanz.vercel.app`; frontend prod `https://allfinanz.web.app`.

## Implementado
### Etapa 1 — Backend OAuth 2.1 (completada)
- Modelos nuevos:
  - `server/src/app/models/oauthClient.js`
  - `server/src/app/models/oauthAuthorizationRequest.js`
  - `server/src/app/models/oauthAuthorizationCode.js`
  - `server/src/app/models/oauthRefreshToken.js`
- Core nuevo:
  - `server/src/core/oauth/config.js`: issuer, consent URL, TTLs, normalización/allowlist de resource.
  - `server/src/core/oauth/keys.js`: PEM/Base64, RS256, JWKS, `signAccessToken`, `verifyAccessToken`.
  - `server/src/core/oauth/crypto.js`: tokens aleatorios, SHA-256, comparación timing-safe, PKCE S256.
  - `server/src/core/oauth/validation.js`: scopes, redirect URI HTTPS/loopback, resource, redirect URL, client name.
  - `server/src/core/oauth/mongoStore.js`: operaciones atómicas Mongo/TTL.
  - `server/src/core/oauth/oauth.test.js`: 14 tests.
- Controller nuevo `server/src/app/controllers/oauthController.js` montado por `controllers/index.js`:
  - `GET /.well-known/oauth-authorization-server`
  - `GET /.well-known/jwks.json`
  - `POST /oauth/register` (DCR; `none`, `client_secret_post`, `client_secret_basic`)
  - `GET /oauth/authorize` → redirect a consentimiento con `request_id`
  - `GET /oauth/authorize/request/:requestId` (solo Bearer)
  - `POST /oauth/authorize/decision` (solo Bearer; approve/deny)
  - `POST /oauth/token` (`authorization_code` + PKCE S256, `refresh_token` con rotación/familia)
  - `POST /oauth/revoke`
- `server/src/app/middlewares/auth.js`: acepta JWT legado HS256 y access OAuth RS256; llena `req.userId`/`req.auth`; aplica scopes; exporta `authenticateToken`, `authenticateBearerOnly`, `enforceScopes`.
- `server/src/index.js`: CORS wildcard solo en `/oauth` y `/.well-known`; resto mantiene CORS restringido.
- `server/src/app/controllers/userGoogleController.js` neutralizado (`module.exports = () => {};`) para retirar `/auth/google/*` inseguros.
- Verificación: `node --check` OK; `npx jest src/core/oauth/oauth.test.js src/core/nextMonthCopyDate.test.js --runInBand` → 14/14 OK.

### Etapa 2 — Frontend consentimiento (completada)
- `allfinanz-web/src/pages/OAuthAuthorize.tsx`: consentimiento, scopes traducidos, host de redirección, aprobar/cancelar, loading/error, 401 → login con `next`.
- `allfinanz-web/src/pages/Login.tsx`: soporta `?next=` interno, evita loop con cookie sin token local y redirige al consentimiento tras login.
- `allfinanz-web/src/routes/index.tsx`: ruta pública `/oauth/authorize`.
- Verificado `npx tsc --noEmit -p tsconfig.json` OK y `npm run build` OK; build de producción desplegado en Firebase Hosting con `VITE_API_URL=https://allfinanz.vercel.app` (ver sección de deploy).

### Etapa 3 — OAuth local en `mcp/` (completada)
- Archivos nuevos:
  - `mcp/src/oauth/credentials.ts`: tipos, `normalizeUrl`, `resolveCredentialsFile` (`ALLFINANZ_MCP_CREDENTIALS_FILE` o `~/.config/allfinanz-mcp/credentials.json`), parseo/validación, carga, guardado atómico modo `0600`, borrado.
  - `mcp/src/oauth/pkce.ts`: `generateState`, `generatePkcePair` (S256, base64url).
  - `mcp/src/oauth/oauthHttp.ts`: discovery, DCR cliente público (`none`), authorization URL, exchange code, refresh, revoke, parseo/validación de tokens y errores `OAuthHttpError`.
  - `mcp/src/oauth/tokenManager.ts`: refresh anticipado (skew 60s), single-flight, `forceRefresh`/`rejectedToken`, persistencia atómica; mensaje claro ante `invalid_grant`/`invalid_client`.
  - `mcp/src/oauth/browser.ts`: apertura multiplataforma (`open`, `cmd start`, `xdg-open`).
  - `mcp/src/oauth/login.ts`: loopback `127.0.0.1` puerto efímero, validación de `state`, timeout 5 min, login por navegador, guardado de credenciales; scopes según `ALLFINANZ_MCP_READ_ONLY`; impide issuer distinto al configurado.
  - `mcp/src/oauth/logout.ts`: revocación best-effort del refresh token y borrado local aunque falle la red.
  - `mcp/src/cli/login.ts`, `mcp/src/cli/logout.ts`.
- Modificados:
  - `mcp/src/config.ts`: agrega `oauthIssuer` y `credentialsFile`; deja de exigir credenciales en `loadConfig`; soporta `ALLFINANZ_OAUTH_ISSUER`.
  - `mcp/src/allfinanzClient.ts`: precedencia `ALLFINANZ_TOKEN` estático → OAuth guardado → email/password legado; refresca OAuth y reintenta una vez tras 401; conserva login legado y errores claros.
  - `mcp/src/index.ts`: crea `OAuthTokenManager`, valida existencia de alguna fuente de auth al iniciar y pasa `oauthTokenSource`.
  - `mcp/package.json`: scripts `login` y `logout` con `tsx`.
  - `mcp/README.md`, `mcp/.env.example`: documentación OAuth, comandos, precedencia, scopes y troubleshooting.
- Tests:
  - Nuevo `mcp/test/oauth.test.ts` (PKCE, config, credenciales, login loopback con mock OAuth, callback denegado, issuer mismatch, refresh/rotación/single-flight/revocación, logout).
  - Ampliado `mcp/test/client.test.ts` (prioridad estático/OAuth/legado, refresh tras 401, error de renovación, falta de auth).
- Verificación etapa 3: `npm run build` OK, `npm run typecheck` OK, `npm test` → **36/36 OK**; smoke de `dist/index.js` sin credenciales muestra mensaje claro y sale con código 1.
- Nota de uso: `mcp/.env` actual tiene `ALLFINANZ_MCP_READ_ONLY=1`; `npm run login` solicita solo `allfinanz:read` en ese caso. Para escrituras, cambiar a `0` y volver a ejecutar `npm run login`. El E2E real local posterior confirmó login y logout (ver sección siguiente).

### Etapa 4 — MCP remoto en Vercel (completada, desplegada y verificada en producción)
- Archivos nuevos:
  - `mcp/src/remote/config.ts`: `loadRemoteConfig`; valida HTTPS/loopback, normaliza `MCP_PUBLIC_URL` (debe terminar en `/mcp` o deriva de `VERCEL_PROJECT_PRODUCTION_URL`/`VERCEL_URL`), issuer/JWKS, timeout, `ALLFINANZ_MCP_READ_ONLY`, `MCP_ALLOWED_ORIGINS` (`*` o lista de orígenes); metadata URL bajo `/.well-known/oauth-protected-resource/mcp`.
  - `mcp/src/remote/auth.ts`: verifica Bearer con `jose` (`createRemoteJWKSet` + `jwtVerify` RS256, issuer, audience = resource, clockTolerance 5s); exige `payload.typ === 'oauth-access'`, `sub`, `exp`; filtra scopes soportados `allfinanz:read`/`allfinanz:write`; `RemoteAuthUnavailableError` para fallos de JWKS.
  - `mcp/src/remote/app.ts`: `createRemoteApp`; handlers metadata/MCP, CORS/preflight, 405 en métodos no POST, 401 con `WWW-Authenticate` (`resource_metadata`, `invalid_token`), 403 `insufficient_scope`, transporte `StreamableHTTPServerTransport` stateless (`sessionIdGenerator: undefined`, `enableJsonResponse: true`), `AllfinanzClient` por request con Bearer entrante, `readOnly = env.readOnly || !scopes.includes('allfinanz:write')`, cleanup de transport/server al cerrar respuesta.
  - `mcp/src/remote/vercel.ts`: handlers lazy `createVercelMcpHandler`/`createVercelMetadataHandler`; error de configuración responde 500 genérico y loguea detalle en servidor.
  - `mcp/api/mcp.mjs`, `mcp/api/metadata.mjs`: entrypoints Vercel importando `../dist/remote/vercel.js`.
  - `mcp/vercel.json`: `buildCommand: npm run build`; function `api/mcp.mjs` con `maxDuration: 60`; rewrites `/mcp`→`/api/mcp` y metadata (root y `/mcp`)→`/api/metadata`.
  - `mcp/test/remote.test.ts`: 4 tests nuevos; config/validaciones, metadata/CORS/preflight/challenge, E2E RS256+JWKS con SDK `Client`/`StreamableHTTPClientTransport` (scopes read/write, forwarding Bearer/body a API, token inválido/audiencia/typ/exp, insufficient_scope) y `ALLFINANZ_MCP_READ_ONLY`.
- Modificados:
  - `mcp/package.json`: dependencia directa `jose ^6.3.1` (ya instalada y bloqueada en lockfile).
  - `mcp/.env.example`: documenta `MCP_PUBLIC_URL`, `MCP_ALLOWED_ORIGINS` y reutilización de envs en Vercel.
  - `mcp/README.md`: sección de despliegue remoto Vercel (endpoints, envs, `OAUTH_ALLOWED_RESOURCES`, scopes, ChatGPT/Claude), tunnel como alternativa y estado de deploy/E2E.
- Verificación: `npm run typecheck` OK; `npm test` → **40/40 OK**; `npm run build` OK; smoke de `dist/remote/vercel.js` + `api/*.mjs` con `node` OK (metadata 200, `/mcp` sin token 401 con challenge, config inválida 500).
- Deploy real y E2E remoto completados (ver sección de deploy de producción).

### E2E local real con backend/Mongo/navegador (completada)
- En `server/.env` se generó un par RSA 2048 local (Base64 de PEM en `OAUTH_PRIVATE_KEY`/`OAUTH_PUBLIC_KEY`) y se definieron `OAUTH_ISSUER=http://localhost:8080`, `OAUTH_CONSENT_URL=http://localhost:5173/oauth/authorize`, `OAUTH_ALLOWED_RESOURCES=http://localhost:8080`. Las claves están solo en el `.env` ignorado; no se imprimieron.
- Se verificó discovery + JWKS locales, conexión a MongoDB Atlas configurada y frontend Vite en `http://127.0.0.1:5173`.
- Bug real corregido en `allfinanz-web/src/pages/OAuthAuthorize.tsx`: las llamadas `GET /oauth/authorize/request/:id` y `POST /oauth/authorize/decision` ahora usan `withCredentials: false`, porque las rutas OAuth del backend responden `Access-Control-Allow-Origin: *` y el navegador bloqueaba con `Network Error` al mandar cookies. `npx tsc --noEmit` OK; build de producción de `allfinanz-web` sigue pendiente.
- Login real de solo lectura: `npm run login` con envs locales y `ALLFINANZ_MCP_READ_ONLY=1`; credenciales guardadas en `~/.config/allfinanz-mcp/credentials.json` con modo `0600`, issuer/resource `http://localhost:8080`, scope `allfinanz:read`, access+refresh presentes. Smoke MCP stdio: 11 herramientas, sin tools de escritura, `get_profile` OK.
- Smoke con credenciales temporales (`/tmp/opencode/allfinanz-e2e-write.json`, `ALLFINANZ_MCP_READ_ONLY=0`): scope `allfinanz:read allfinanz:write`, 21 herramientas, `get_profile` OK sin mutar datos. `npm run logout` revocó el refresh token, rechazó su reutilización con `invalid_grant`, eliminó el archivo temporal y no afectó la sesión guardada de solo lectura.
- `mcp/.env` quedó configurado para el backend local y en solo lectura; `mcp` default (sin overrides) lista 11 tools y `get_profile` funciona con la credencial guardada. Los procesos locales de backend/frontend se detienen al cerrar el E2E; para usar el MCP local hay que arrancar `server/` (`npm start`).
- Nota histórica: el deploy de producción y el E2E remoto ya se completaron; ver la sección siguiente.

### Deploy producción y E2E remoto (completado)
- **Backend** (`server/`): proyecto Vercel `allfinanz` (`prj_gnuLH1HzhgmF1VJSS338dHITfb01`, team `gregorissolis-projects`), deployment `dpl_59zNw67mGxr1UtrM56Q4wZtHGdCs` READY/PROMOTED con alias `https://allfinanz.vercel.app`. Se generó un par RSA 2048 nuevo de producción en memoria (no se guardó copia local ni se reutilizaron las claves locales); `OAUTH_PRIVATE_KEY` quedó como env `sensitive` y el resto de envs OAuth como `encrypted` solo en `production`: `OAUTH_PUBLIC_KEY`, `OAUTH_ISSUER=https://allfinanz.vercel.app`, `OAUTH_CONSENT_URL=https://allfinanz.web.app/oauth/authorize`, `OAUTH_ALLOWED_RESOURCES=https://allfinanz.vercel.app,https://allfinanz-mcp.vercel.app/mcp`.
- **Frontend** (`allfinanz-web/`): build de producción con `VITE_API_URL=https://allfinanz.vercel.app` y deploy a Firebase Hosting (`allfinanz`, `https://allfinanz.web.app`). Bundle `index-B2ACiXnO.js` verificado: contiene `/oauth/authorize`, scopes read/write y API prod; sin `localhost:8080`.
- **MCP** (`mcp/`): proyecto Vercel `allfinanz-mcp` (`prj_rMNbh9vkfJydFzaKlp9AuDGMVI0o`), deployment `dpl_9Nvpexof4mZAqqXHDkDpHVu3C2QG` READY/PROMOTED con alias `https://allfinanz-mcp.vercel.app` y endpoint `https://allfinanz-mcp.vercel.app/mcp`. Envs de producción: `MCP_PUBLIC_URL=https://allfinanz-mcp.vercel.app/mcp`, `MCP_ALLOWED_ORIGINS=https://chatgpt.com,https://claude.ai,https://muse.ai`, `ALLFINANZ_API_URL=https://allfinanz.vercel.app`, `ALLFINANZ_OAUTH_ISSUER=https://allfinanz.vercel.app`, `ALLFINANZ_MCP_READ_ONLY=1`.
- Primer deploy MCP falló con `STATIC_BUILD_NO_OUT_DIR`; se corrigió agregando `mcp/public/robots.txt` (`Disallow: /`) para que exista el directorio estático `public` y se redesplegó.
- Deploy realizado vía **Vercel REST API** (el CLI 69 incluye un binario nativo de ~99 MB y el USB2 lo leía a ~50 KB/s; se usó un token team-scoped temporal guardado en `~/.config/allfinanz-deploy/vercel-token`, ya eliminado tras el deploy).
- **Verificaciones productivas**: discovery y JWKS backend 200 (kid `13eN7WFMC3HFhLV18KRvE9B0pa4LxgDwx-FVsmX_Sk`); preflight OAuth 204 con `Access-Control-Allow-Origin: *`; metadata MCP en `/.well-known/oauth-protected-resource` y `/mcp` 200 con resource/issuer/scopes correctos; CORS MCP responde con `https://chatgpt.com`, `https://claude.ai` y `https://muse.ai`, y 403 sin CORS para origen no permitido; `/mcp` sin Bearer 401 con `WWW-Authenticate: Bearer resource_metadata=...`; DCR 201; `GET /oauth/authorize` 302 a `https://allfinanz.web.app/oauth/authorize?request_id=...`; ruta SPA `/oauth/authorize` 200.
- **E2E real productivo**: cliente DCR de prueba con callback loopback y PKCE S256, consentimiento en navegador real; token resultante con scope `allfinanz:read`, `aud=https://allfinanz-mcp.vercel.app/mcp`, `typ=oauth-access`, `iss=https://allfinanz.vercel.app`; MCP remoto: `initialize` OK (`allfinanz` `0.1.0`), `tools/list` 11 tools, 0 de escritura, `has get_profile`; `tools/call get_profile` OK; refresh token revocado con 200. Los tokens no se persistieron en disco.
- Quedaron registros de clientes OAuth de prueba en MongoDB de producción (p. ej. `Deploy Probe` y `Allfinanz Prod E2E`), sin tokens activos; no afectan el flujo.
- El proyecto MCP se creó por API sin integración Git; futuros cambios en `mcp/` requieren nuevo deploy por API/CLI o conectar Git manualmente. El backend `allfinanz` sigue linkeado a GitHub (`GregorisSolis/allfinanz`, rama `master`).

## MCP existente (Fase 1 base)
- Paquete `mcp/`: Node >=20, TypeScript ESM, `@modelcontextprotocol/sdk ^1.32.3`, `zod 4`, `dotenv 18`.
- `mcp/src/normalize.ts`: BRL↔centavos, fechas `YYYY-MM-DD` BRT, categorías/tipos.
- `mcp/src/server.ts`, `mcp/src/index.ts` (entrypoint stdio).
- Tools en `mcp/src/tools/{helpers,user,transactions,cards,reports}.ts` (21 tools):
  - Perfil: `get_profile`, `update_profile`
  - Transacciones: `list_transactions`, `search_transactions`, `get_transaction`, `create_transaction`, `update_transaction`, `delete_transaction`, `copy_transaction_next_month`
  - Tarjetas: `list_cards`, `list_cards_with_totals`, `get_card`, `create_card`, `update_card`, `delete_card`
  - Reportes/cierres: `get_report_summary`, `get_report`, `list_cycle_closures`, `get_cycle_closure`, `create_cycle_closure`, `delete_cycle_closure`
- Reglas: montos en BRL; fechas `YYYY-MM-DD` en `America/Sao_Paulo`; “mes” por defecto = ciclo salarial según `salary_day` (para mes calendario pasar `date_init`/`date_end`); `ALLFINANZ_MCP_READ_ONLY=1` oculta escrituras; `set_carryover` no expuesto; `delete_transaction`, `update_card`, `delete_card` hacen precheck de pertenencia.
- Baseline previo a etapa 3: `npm run build` OK, `npm test` 19/19, `npm run typecheck` OK, smoke stdio `tools/list` OK.

## Comandos
```bash
cd /media/gregoris/USB2/Personal/Props/Allfinanz/mcp
npm run build
npm test
npm run typecheck
```

## Próximos pasos
1. Conectar y probar clientes reales (ChatGPT, Claude, Muse) contra `https://allfinanz-mcp.vercel.app/mcp` con login/consentimiento en producción; el E2E OAuth y las tools de solo lectura ya fueron verificados.
2. Si se quieren escrituras desde el MCP remoto: cambiar `ALLFINANZ_MCP_READ_ONLY=0` en Vercel y redeployar; el flujo de escritura local ya fue validado. Mantener `1` por ahora.
3. Configurar clientes MCP locales (Codex, Claude, Gemini, Muse) con stdio/OAuth local; para usar el local recordar arrancar `server/`.
4. Deuda backend no tocada: `DELETE /transaction/:id` y update/delete de tarjetas no filtran por usuario; el MCP lo mitiga con prechecks. Corregir en tarea aparte.
5. Conectar Git al proyecto Vercel `allfinanz-mcp` si se quiere auto-deploy; hoy se desplegó por REST API.
6. Commits separados por etapa solo cuando el usuario lo pida.

## Notas de seguridad / restricciones
- No agregar comentarios al código sin pedido.
- No ejecutar builds pesados innecesarios en `allfinanz-web`.
- No exponer tokens, claves ni contraseñas en respuestas, commits o logs.
- El token temporal de Vercel usado para el deploy fue eliminado de `~/.config/allfinanz-deploy/vercel-token`; no hay copia local de las claves RSA de producción.
- Vercel CLI 69 incluye un binario nativo de ~99 MB; en este USB2 el I/O fue ~50 KB/s y resultó inviable. Para nuevos deploys usar la API REST o un token team-scoped; no hacer builds pesados innecesarios desde el USB.
