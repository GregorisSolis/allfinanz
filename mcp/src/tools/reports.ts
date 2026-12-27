import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AllfinanzClient } from '../allfinanzClient.js';
import {
  brlToCents,
  normalizeClosure,
  normalizeDateFilter,
} from '../normalize.js';
import { DESTRUCTIVE, READ_ONLY, WRITE, asRecord, runTool } from './helpers.js';

function normalizeReportRange(dateInit: string | undefined, dateEnd: string | undefined): {
  date_init?: string;
  date_end?: string;
} {
  const normalizedInit = normalizeDateFilter(dateInit);
  const normalizedEnd = normalizeDateFilter(dateEnd);

  if ((normalizedInit && !normalizedEnd) || (!normalizedInit && normalizedEnd)) {
    throw new Error('Indica date_init y date_end juntos, o ninguno de los dos.');
  }

  return { date_init: normalizedInit, date_end: normalizedEnd };
}

export function registerReportTools(server: McpServer, client: AllfinanzClient, readOnly: boolean): void {
  server.registerTool(
    'get_report_summary',
    {
      title: 'Resumen del reporte',
      description:
        'Devuelve el resumen financiero del ciclo salarial actual (o de un rango si envías date_init y date_end): salario, gastos fijos y variables, total, disponible, límite diario, lazer y ahorro. Montos en BRL (reales).',
      annotations: READ_ONLY,
      inputSchema: {
        date_init: z.string().optional().describe('Fecha inicial inclusive en formato YYYY-MM-DD'),
        date_end: z.string().optional().describe('Fecha final inclusive en formato YYYY-MM-DD'),
      },
    },
    async ({ date_init, date_end }) =>
      runTool(async () => {
        const query = normalizeReportRange(date_init, date_end);
        return client.request<unknown>('GET', '/report/summary', { query });
      }),
  );

  server.registerTool(
    'get_report',
    {
      title: 'Reporte detallado',
      description:
        'Devuelve el reporte financiero detallado del ciclo salarial actual (o de un rango con date_init y date_end), incluyendo período, salario, gastos fijos/variables, lazer y ahorro. Montos en BRL (reales).',
      annotations: READ_ONLY,
      inputSchema: {
        date_init: z.string().optional().describe('Fecha inicial inclusive en formato YYYY-MM-DD'),
        date_end: z.string().optional().describe('Fecha final inclusive en formato YYYY-MM-DD'),
      },
    },
    async ({ date_init, date_end }) =>
      runTool(async () => {
        const query = normalizeReportRange(date_init, date_end);
        return client.request<unknown>('GET', '/report', { query });
      }),
  );

  server.registerTool(
    'list_cycle_closures',
    {
      title: 'Listar cierres de ciclo',
      description:
        'Lista los cierres de ciclo guardados del usuario autenticado. Montos en BRL (reales).',
      annotations: READ_ONLY,
    },
    async () =>
      runTool(async () =>
        client.request<unknown>('GET', '/report/closures'),
      ),
  );

  server.registerTool(
    'get_cycle_closure',
    {
      title: 'Obtener cierre de ciclo',
      description:
        'Obtiene un cierre de ciclo del usuario autenticado por su ID, incluyendo las transacciones congeladas. Montos en BRL (reales).',
      annotations: READ_ONLY,
      inputSchema: {
        closure_id: z.string().min(1).describe('ID del cierre de ciclo'),
      },
    },
    async ({ closure_id }) =>
      runTool(async () => {
        const response = asRecord(
          await client.request<unknown>('GET', `/report/closures/${encodeURIComponent(closure_id)}`),
        );
        return { success: response.success, closure: normalizeClosure(response.closure) };
      }),
  );

  if (readOnly) return;

  server.registerTool(
    'create_cycle_closure',
    {
      title: 'Crear cierre de ciclo',
      description:
        'Crea un cierre del ciclo salarial actual o de un ciclo indicado. cycle_start (YYYY-MM-DD) debe ser el día del salario; cycle_salary es opcional en BRL (reales) y por defecto usa el salario del perfil.',
      annotations: WRITE,
      inputSchema: {
        cycle_start: z
          .string()
          .optional()
          .describe('Fecha de inicio del ciclo en YYYY-MM-DD; debe coincidir con el día del salario'),
        cycle_salary: z
          .number()
          .positive()
          .optional()
          .describe('Salario del ciclo en BRL (reales). Si no se indica usa el salario del perfil'),
      },
    },
    async ({ cycle_start, cycle_salary }) =>
      runTool(async () => {
        const body: Record<string, unknown> = {};
        if (cycle_start !== undefined) body.cycle_start = normalizeDateFilter(cycle_start);
        if (cycle_salary !== undefined) body.cycle_salary = brlToCents(cycle_salary);

        const response = asRecord(await client.request<unknown>('POST', '/report/closures', { body }));
        return { success: response.success, closure: normalizeClosure(response.closure) };
      }),
  );

  server.registerTool(
    'delete_cycle_closure',
    {
      title: 'Eliminar cierre de ciclo',
      description: 'Elimina un cierre de ciclo del usuario autenticado por su ID.',
      annotations: DESTRUCTIVE,
      inputSchema: {
        closure_id: z.string().min(1).describe('ID del cierre de ciclo'),
      },
    },
    async ({ closure_id }) =>
      runTool(async () => {
        const response = await client.request<unknown>(
          'DELETE',
          `/report/closures/${encodeURIComponent(closure_id)}`,
        );
        return { success: true, id: closure_id, response };
      }),
  );
}
