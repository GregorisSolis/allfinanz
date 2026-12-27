import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AllfinanzClient } from './allfinanzClient.js';
import { registerCardTools } from './tools/cards.js';
import { registerReportTools } from './tools/reports.js';
import { registerTransactionTools } from './tools/transactions.js';
import { registerUserTools } from './tools/user.js';

export interface CreateServerOptions {
  client: AllfinanzClient;
  readOnly?: boolean;
}

export function createServer({ client, readOnly = false }: CreateServerOptions): McpServer {
  const server = new McpServer(
    {
      name: 'allfinanz',
      version: '0.1.0',
    },
    {
      instructions:
        'Servidor MCP de Allfinanz (finanzas personales). Llama a las herramientas para consultar o modificar los datos del usuario autenticado. Consulta los gastos del mes/ciclo con get_report_summary o list_transactions. Todos los montos se expresan en BRL (reales), no en centavos. Las fechas se expresan como YYYY-MM-DD en zona horaria de Brasil.',
    },
  );

  registerUserTools(server, client, readOnly);
  registerTransactionTools(server, client, readOnly);
  registerCardTools(server, client, readOnly);
  registerReportTools(server, client, readOnly);

  return server;
}
