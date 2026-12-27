import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AllfinanzClient } from '../allfinanzClient.js';
import { brlToCents, normalizeUser } from '../normalize.js';
import { READ_ONLY, WRITE, asRecord, runTool } from './helpers.js';

export function registerUserTools(server: McpServer, client: AllfinanzClient, readOnly: boolean): void {
  server.registerTool(
    'get_profile',
    {
      title: 'Obtener perfil',
      description:
        'Obtiene el perfil del usuario autenticado en Allfinanz: nombre, email, salario mensual, día de salario y ahorro. Los valores monetarios se devuelven en BRL (reales).',
      annotations: READ_ONLY,
    },
    async () =>
      runTool(async () => {
        const response = asRecord(await client.request<unknown>('GET', '/user/info-user'));
        return { user: normalizeUser(response.user) };
      }),
  );

  if (readOnly) return;

  server.registerTool(
    'update_profile',
    {
      title: 'Actualizar perfil',
      description:
        'Actualiza datos del perfil financiero: nombre, salario mensual (BRL), día de salario (1-31) y ahorro (BRL). Envía solo los campos que quieras cambiar.',
      annotations: WRITE,
      inputSchema: {
        name: z.string().min(1).optional().describe('Nombre del usuario'),
        salary: z.number().positive().optional().describe('Salario mensual en BRL (reales), por ejemplo 5000.50'),
        salary_day: z.number().int().min(1).max(31).optional().describe('Día del mes en que se recibe el salario'),
        savings: z.number().nonnegative().optional().describe('Ahorro en BRL (reales)'),
      },
    },
    async ({ name, salary, salary_day, savings }) =>
      runTool(async () => {
        const body: Record<string, unknown> = {};
        if (name !== undefined) body.name = name;
        if (salary !== undefined) body.salary = brlToCents(salary);
        if (salary_day !== undefined) body.salary_day = salary_day;
        if (savings !== undefined) body.savings = brlToCents(savings);

        if (Object.keys(body).length === 0) {
          throw new Error('Indica al menos un campo para actualizar: name, salary, salary_day o savings.');
        }

        const response = asRecord(await client.request<unknown>('PUT', '/user/edit', { body }));
        const user = response.user ?? response.userGoogle;
        return { user: normalizeUser(user) };
      }),
  );
}
