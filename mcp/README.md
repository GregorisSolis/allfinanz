# Allfinanz MCP

Servidor MCP (Model Context Protocol) para Allfinanz. Expone herramientas de lectura y escritura para consultar y gestionar las finanzas personales del usuario autenticado: perfil, transacciones, tarjetas, reportes y cierres de ciclo.

- Transporte local: **stdio** (para Codex CLI, Claude Code/Desktop, Gemini CLI, Muse y clientes MCP locales).
- Transporte remoto: **Streamable HTTP stateless** en Vercel, protegido con **OAuth 2.1** como Resource Server (`/mcp` + `/.well-known/oauth-protected-resource`). Recomendado para **ChatGPT web** y **Claude web**.
- Alternativa para **chatgpt.com**: el servidor stdio local a través de **Secure MCP Tunnel** de OpenAI (ver más abajo).
- Todos los montos se expresan en **BRL (reales)**, no en centavos.
- Todas las fechas se expresan como `YYYY-MM-DD` en zona horaria de Brasil (`America/Sao_Paulo`).
- “Mes” por defecto significa el **ciclo salarial** según `salary_day` del perfil. Para un mes calendario indica `date_init` y `date_end`.

## Requisitos

- Node.js >= 20
- Autenticación (en este orden de prioridad):
  1. `ALLFINANZ_TOKEN` (JWT de la API, expira en 24h)
  2. **OAuth 2.1 local** con `npm run login` (recomendado; guarda tokens fuera del repo)
  3. `ALLFINANZ_EMAIL` + `ALLFINANZ_PASSWORD` (login legado automático)

## Instalación

```bash
cd mcp
npm install
npm run build
cp .env.example .env
```

Edita `mcp/.env` con la URL de la API. El archivo `.env` está ignorado por git; no lo compartas ni lo subas al repo.

```dotenv
ALLFINANZ_API_URL=https://allfinanz.vercel.app
ALLFINANZ_MCP_READ_ONLY=1
```

### Login OAuth 2.1 (recomendado)

```bash
npm run login
```

- Descubre la metadata OAuth del servidor, registra un cliente público (PKCE S256) y abre el navegador en la pantalla de consentimiento de Allfinanz.
- Al aprobar, guarda los tokens en `~/.config/allfinanz-mcp/credentials.json` (modo `0600`) o en la ruta indicada por `ALLFINANZ_MCP_CREDENTIALS_FILE`.
- El access token se renueva automáticamente antes de expirar y tras un `401`; el refresh token rota en cada uso.
- Con `ALLFINANZ_MCP_READ_ONLY=1` se solicita solo el scope `allfinanz:read`. Para permitir escrituras pon `ALLFINANZ_MCP_READ_ONLY=0` y vuelve a ejecutar `npm run login` para obtener también `allfinanz:write`.
- Si la URL base de la API no coincide con el issuer OAuth, define `ALLFINANZ_OAUTH_ISSUER` en `mcp/.env`.
- `npm run logout` revoca el refresh token en el servidor (best-effort) y elimina las credenciales locales.
- Si el navegador no se abre, la terminal imprime la URL de autorización para abrirla manualmente.

Alternativas: define `ALLFINANZ_TOKEN` (tiene prioridad sobre OAuth). Si no hay token ni credenciales OAuth guardadas y defines `ALLFINANZ_EMAIL` + `ALLFINANZ_PASSWORD`, el MCP usa el login legado y renueva el JWT cuando la API responde `401`.

Recomendación: `chmod 600 mcp/.env`.

## Comandos

```bash
npm run build      # compila TypeScript a dist/
npm test           # tests (cliente, OAuth, normalización y tools MCP)
npm run typecheck  # verificación de tipos
npm run login      # login OAuth 2.1 por navegador (loopback + PKCE)
npm run logout     # revoca el refresh token y borra credenciales locales
npm run inspector  # abre MCP Inspector contra dist/index.js (opcional)
npm run dev        # ejecuta src/index.ts con tsx (desarrollo)
```

El cliente MCP debe ejecutar siempre `dist/index.js` después de `npm run build`. Usa la **ruta absoluta** al configurar el cliente; el servidor carga automáticamente `mcp/.env` sin importar el directorio de trabajo.

## Despliegue remoto en Vercel (Streamable HTTP + OAuth 2.1)

El directorio `mcp/` es un proyecto Vercel independiente. `vercel.json` ejecuta `npm run build`, expone `api/mcp.mjs` en `/mcp` y `api/metadata.mjs` en `/.well-known/oauth-protected-resource` (también bajo `/mcp`). Cada solicitud crea un transporte y un `AllfinanzClient` nuevos con el access token Bearer recibido; no hay sesiones en memoria.

Endpoints públicos:

- `POST /mcp`: Streamable HTTP stateless (`enableJsonResponse`), requiere `Authorization: Bearer <access token OAuth RS256>`.
- `GET /.well-known/oauth-protected-resource` y `GET /.well-known/oauth-protected-resource/mcp`: metadata del Resource Server.
- `OPTIONS /mcp` y `OPTIONS /.well-known/...`: preflight CORS.
- `GET /mcp` responde `405` (no se ofrece stream SSE). `POST` sin token responde `401` con `WWW-Authenticate` y `resource_metadata`; token inválido o expirado responde `401 invalid_token`; token sin `allfinanz:read` responde `403 insufficient_scope`.

Variables de entorno en Vercel (proyecto `mcp`):

```dotenv
ALLFINANZ_API_URL=https://allfinanz.vercel.app
ALLFINANZ_OAUTH_ISSUER=https://allfinanz.vercel.app
MCP_PUBLIC_URL=https://allfinanz-mcp.vercel.app/mcp
MCP_ALLOWED_ORIGINS=https://chatgpt.com,https://claude.ai,https://muse.ai
ALLFINANZ_MCP_READ_ONLY=1
```

- `MCP_PUBLIC_URL` debe ser la URL pública completa terminando en `/mcp`; si se omite, se usa el dominio de producción de Vercel (`VERCEL_PROJECT_PRODUCTION_URL`) o `VERCEL_URL`, y en local `http://localhost:3000/mcp`. Debe coincidir exactamente con el primer elemento de `OAUTH_ALLOWED_RESOURCES` en el backend.
- `MCP_ALLOWED_ORIGINS` acepta `*` (default) o una lista separada por comas; en producción conviene restringir a los orígenes de los clientes.
- `ALLFINANZ_API_URL` es la API de Allfinanz; `ALLFINANZ_OAUTH_ISSUER` es el issuer OAuth (default: `ALLFINANZ_API_URL`).
- `ALLFINANZ_MCP_READ_ONLY=1` oculta herramientas de escritura aunque el token incluya `allfinanz:write`. Para permitir escrituras remotas se debe poner `0` y el usuario debe autorizar el scope `allfinanz:write` al conectar el cliente.
- El MCP remoto solo acepta access tokens OAuth RS256 firmados por el Authorization Server; no acepta el JWT legado HS256 ni credenciales email/password.

En el backend (`server/`), además de configurar las claves RSA (`OAUTH_PRIVATE_KEY`, `OAUTH_PUBLIC_KEY`, `OAUTH_ISSUER`, `OAUTH_CONSENT_URL`), hay que incluir la URL pública del MCP en `OAUTH_ALLOWED_RESOURCES` (lista separada por comas):

```dotenv
OAUTH_ALLOWED_RESOURCES=https://allfinanz.vercel.app,https://allfinanz-mcp.vercel.app/mcp
```

Así los access tokens emitidos para el MCP llevan `aud` igual a `MCP_PUBLIC_URL` y son aceptados por `/mcp`. El endpoint MCP valida firma RS256, `iss`, `aud`, `exp`, `typ: oauth-access`, `sub` y scopes usando el JWKS del issuer.

Despliegue (desde `mcp/`, con Vercel CLI o integración Git):

```bash
cd mcp
npx vercel --prod
```

En ChatGPT web: crea un conector MCP personalizado con URL `https://allfinanz-mcp.vercel.app/mcp` y deja que el cliente descubra la metadata OAuth; al aprobar el consentimiento en `allfinanz-web`, el flujo usa PKCE S256 y el backend emite tokens con los scopes solicitados. En Claude web y Muse, agrega un conector personalizado con la misma URL y completa el mismo flujo OAuth.

El proyecto Vercel `allfinanz-mcp` requiere una salida estática para el builder; `mcp/public/robots.txt` existe para satisfacer esa comprobación (`STATIC_BUILD_NO_OUT_DIR`).

## Herramientas

### Perfil

| Tool | Tipo | Qué hace |
| --- | --- | --- |
| `get_profile` | lectura | Perfil: nombre, email, salario, día de salario, ahorro |
| `update_profile` | escritura | Actualiza nombre, salario (BRL), `salary_day` (1-31) y ahorro (BRL) |

### Transacciones

| Tool | Tipo | Qué hace |
| --- | --- | --- |
| `list_transactions` | lectura | Transacciones y resumen del ciclo actual (o rango `date_init`/`date_end`) |
| `search_transactions` | lectura | Busca por tipo, categoría, tarjeta, descripción y/o fechas |
| `get_transaction` | lectura | Obtiene una transacción por ID |
| `create_transaction` | escritura | Crea una transacción (monto en BRL, fuente `salary`/`carryover`/`savings`) |
| `update_transaction` | escritura | Actualiza campos de una transacción |
| `delete_transaction` | escritura destructiva | Elimina una transacción verificando antes su pertenencia |
| `copy_transaction_next_month` | escritura | Copia una transacción al próximo mes |

### Tarjetas

| Tool | Tipo | Qué hace |
| --- | --- | --- |
| `list_cards` | lectura | Lista las tarjetas del usuario |
| `list_cards_with_totals` | lectura | Tarjetas con total gastado en el ciclo y transacciones del período |
| `get_card` | lectura | Obtiene una tarjeta por ID o nombre |
| `create_card` | escritura | Crea una tarjeta (`cardCloseDay` 1-31) |
| `update_card` | escritura | Actualiza una tarjeta verificando pertenencia |
| `delete_card` | escritura destructiva | Elimina una tarjeta verificando pertenencia |

### Reportes y cierres

| Tool | Tipo | Qué hace |
| --- | --- | --- |
| `get_report_summary` | lectura | Resumen del ciclo: salario, fijos, variables, total, disponible, límite diario, lazer y ahorro |
| `get_report` | lectura | Reporte detallado del ciclo |
| `list_cycle_closures` | lectura | Lista cierres de ciclo guardados |
| `get_cycle_closure` | lectura | Detalle de un cierre con transacciones congeladas |
| `create_cycle_closure` | escritura | Crea el cierre del ciclo actual o de una fecha indicada |
| `delete_cycle_closure` | escritura destructiva | Elimina un cierre de ciclo |

Categorías válidas: `1=fixed_expenses`, `2=health`, `3=clothing`, `4=groceries`, `5=transport`, `6=gifts`, `7=phone_internet`, `8=travel`, `9=family`, `10=housing`, `11=services`, `12=restaurants`, `13=education`, `14=others`, `15=debt_payment`.

Tipos de pago válidos: `1=credit`, `2=debit`, `3=dinheiro`, `4=pix`.

También puedes pasar la key (por ejemplo `groceries`) o la etiqueta (por ejemplo `Supermercado`); el servidor lo normaliza al ID que espera la API.

Si `ALLFINANZ_MCP_READ_ONLY=1`, las herramientas de escritura ni siquiera se registran: el modelo solo ve las de lectura.

## Ejemplos de uso

Una vez conectado el MCP a tu cliente, habla normal:

- “¿Cuánto gasté este mes?” → `get_report_summary`
- “Muéstrame los gastos de este mes” → `list_transactions`
- “¿Cuánto gasté en supermercado entre el 1 y el 26 de diciembre?” → `search_transactions`
- “¿Cuánto hay en cada tarjeta?” → `list_cards_with_totals`
- “Registra un gasto de R$ 45,90 en supermercado hoy con pix” → `create_transaction`
- “Copia este gasto fijo al próximo mes” → `copy_transaction_next_month`
- “Cierra el ciclo actual” → `create_cycle_closure`

## Configuración de clientes (stdio)

Los clientes MCP lanzan el servidor como subproceso; no necesitas dejar un proceso corriendo aparte. Las credenciales OAuth viven en `~/.config/allfinanz-mcp/credentials.json` y las alternativas en `mcp/.env`, por lo que la configuración del cliente solo necesita el comando y la ruta.

### Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.allfinanz]
command = "node"
args = ["/ruta/absoluta/Allfinanz/mcp/dist/index.js"]
```

### Claude Code

```bash
claude mcp add --scope user allfinanz -- node /ruta/absoluta/Allfinanz/mcp/dist/index.js
```

O en `.mcp.json` del proyecto:

```json
{
  "mcpServers": {
    "allfinanz": {
      "command": "node",
      "args": ["/ruta/absoluta/Allfinanz/mcp/dist/index.js"]
    }
  }
}
```

### Claude Desktop

`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "allfinanz": {
      "command": "node",
      "args": ["/ruta/absoluta/Allfinanz/mcp/dist/index.js"]
    }
  }
}
```

### Gemini CLI

```bash
gemini mcp add allfinanz node /ruta/absoluta/Allfinanz/mcp/dist/index.js
```

O en `settings.json`:

```json
{
  "mcpServers": {
    "allfinanz": {
      "command": "node",
      "args": ["/ruta/absoluta/Allfinanz/mcp/dist/index.js"]
    }
  }
}
```

### Muse / otros clientes MCP

Usa transporte `stdio` con:

- Command: `node`
- Args: `["/ruta/absoluta/Allfinanz/mcp/dist/index.js"]`

No hace falta pasar variables de entorno si `mcp/.env` está configurado; también puedes definirlas en el bloque `env` de tu cliente si prefieres.

## chatgpt.com con Secure MCP Tunnel (alternativa local)

La opción recomendada para ChatGPT web es el despliegue remoto en Vercel descrito arriba, que no requiere tu máquina encendida. Si no quieres o no puedes desplegar el MCP, puedes usar **Secure MCP Tunnel**: un cliente de OpenAI (`tunnel-client`) corre en tu máquina, abre una conexión saliente a OpenAI y reenvía las llamadas MCP a este servidor local sin exponerlo a internet.

Requisitos externos (se crean en tu cuenta de OpenAI):

1. Cuenta/organización en `https://platform.openai.com` con permisos de **Tunnels**.
2. Crear un túnel en `https://platform.openai.com/settings/organization/tunnels` y anotar el `tunnel_id`.
3. Crear una **runtime API key** para `tunnel-client`.
4. Descargar `tunnel-client` desde `https://github.com/openai/tunnel-client` (revisa `tunnel-client help quickstart` para flags actuales).
5. Un workspace de ChatGPT con soporte para **Add custom MCP server** (chatgpt.com web). Según la documentación actual de OpenAI, las acciones de escritura completas en conectores personalizados pueden requerir un workspace Business/Enterprise/Edu.

Pasos:

```bash
export CONTROL_PLANE_API_KEY="sk-..."

tunnel-client init \
  --sample sample_mcp_stdio_local \
  --profile allfinanz-local \
  --tunnel-id tunnel_TU_ID \
  --mcp-command "node /ruta/absoluta/Allfinanz/mcp/dist/index.js"

tunnel-client doctor --profile allfinanz-local --explain
tunnel-client run --profile allfinanz-local
```

Mantén `tunnel-client run` activo mientras uses ChatGPT.

En ChatGPT:

1. Abre `https://chatgpt.com/plugins`.
2. Pulsa `+` → **Add custom MCP server**.
3. En **Connection**, elige **Tunnel** y selecciona el túnel o pega el `tunnel_id`.
4. En autenticación, usa **No authentication** (el canal ya está autenticado por el túnel; el servidor stdio no implementa OAuth). Si tu workspace exige otra opción, revísalo.
5. Acepta el aviso de riesgo y crea el plugin.
6. En una conversación escribe `@` y selecciona el plugin Allfinanz.

Notas:

- Si apagas la máquina o `tunnel-client`, ChatGPT deja de tener acceso.
- El MCP sigue autenticándose contra Allfinanz con OAuth local (`npm run login`) o las credenciales de `mcp/.env`.
- Si tu cuenta aún no tiene acceso a Tunnels, el servidor stdio ya funciona con Codex/Claude/Gemini/Muse; el túnel se conecta cuando tengas el `tunnel_id` y la API key.

## Seguridad

- Nunca subas `mcp/.env` al repo. Contiene credenciales de Allfinanz.
- El archivo de credenciales OAuth se guarda fuera del repo con modo `0600`; no lo compartas. Si usas `ALLFINANZ_MCP_CREDENTIALS_FILE`, protégelo igual.
- El servidor no imprime tokens ni passwords en logs; los errores de red/API se muestran sanitizados.
- Cada tool opera solo con el usuario autenticado. Antes de borrar/editar tarjetas y antes de borrar transacciones se verifica la pertenencia mediante lectura previa.
- `delete_*` están marcadas como `destructiveHint` y las lecturas como `readOnlyHint`, para que los clientes pidan confirmación en escrituras.
- `ALLFINANZ_MCP_READ_ONLY=1` deja el servidor en modo consulta.
- `set_carryover` no se expone: el endpoint `PUT /user/edit-carryover` existe en la API, pero el modelo `User`/`UserGoogle` no persiste el campo `carryover`.

## Notas y solución de problemas

- **Las herramientas no aparecen**: verifica que `mcp/dist/index.js` exista (`npm run build`) y que la ruta en la configuración del cliente sea absoluta.
- **“No hay credenciales de Allfinanz”**: ejecuta `npm run login` en `mcp/` o configura `ALLFINANZ_TOKEN` o `ALLFINANZ_EMAIL`/`ALLFINANZ_PASSWORD`.
- **401 / sesión OAuth expirada o revocada**: vuelve a ejecutar `npm run login`; con el login legado, actualiza `ALLFINANZ_TOKEN` o revisa `ALLFINANZ_EMAIL`/`ALLFINANZ_PASSWORD`.
- **El navegador no se abre durante `npm run login`**: copia la URL impresa en la terminal y ábrela manualmente; el callback escucha solo en `127.0.0.1`.
- **“Este mes” no coincide con el mes calendario**: Allfinanz usa el ciclo salarial; pide un rango con `date_init` y `date_end`.
- **Montos**: los tools devuelven y aceptan BRL (reales). La API internamente usa centavos; la conversión se hace en el servidor MCP.

## Estado del despliegue remoto

La Etapa 4 está **desplegada y verificada en producción**:

- Backend OAuth/API: `https://allfinanz.vercel.app` (discovery y JWKS activos).
- Consentimiento: `https://allfinanz.web.app/oauth/authorize`.
- MCP remoto: `https://allfinanz-mcp.vercel.app/mcp`.
- E2E real con navegador: token RS256 con `aud=https://allfinanz-mcp.vercel.app/mcp`, scope `allfinanz:read`, `initialize` OK, `tools/list` con 11 tools de solo lectura, `get_profile` OK y refresh token revocado.
- Estado actual: `ALLFINANZ_MCP_READ_ONLY=1`; las escrituras remotas quedan deshabilitadas. El proyecto `allfinanz-mcp` no está vinculado a Git, por lo que los cambios futuros se publican por API/CLI o conectando Git.
