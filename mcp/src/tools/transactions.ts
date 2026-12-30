import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AllfinanzClient } from '../allfinanzClient.js';
import {
  brlToCents,
  normalizeCategory,
  normalizeDateFilter,
  normalizeDateInput,
  normalizeTransaction,
  normalizeTransactions,
  normalizeType,
} from '../normalize.js';
import { DESTRUCTIVE, READ_ONLY, WRITE, asRecord, runTool } from './helpers.js';

const CATEGORY_HELP =
  'Categoría (id, key o etiqueta): 1=fixed_expenses (Despesas Fixas), 2=health (Saúde), 3=clothing (Roupas), 4=groceries (Supermercado), 5=transport (Transporte), 6=gifts (Presentes), 7=phone_internet (Telefone/Internet), 8=travel (Viagem), 9=family (Família), 10=housing (Moradia), 11=services (Serviços), 12=restaurants (Restaurantes), 13=education (Educação), 14=others (Outros), 15=debt_payment (Renegociação).';

const TYPE_HELP = 'Tipo de pago (id, key o etiqueta): 1=credit (Crédito), 2=debit (Débito), 3=dinheiro (Dinheiro), 4=pix (PIX).';

const SOURCE_HELP = 'source: salary = descontar del salario, carryover = descontar del lazer, savings = descontar del ahorro.';

function validateDateRange(dateInit: string | undefined, dateEnd: string | undefined): {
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

function normalizeStatement(value: unknown): Record<string, unknown> {
  const statement = asRecord(value);
  const fixedExpenses = asRecord(statement.fixedExpenses);
  const variableExpenses = asRecord(statement.variableExpenses);

  return {
    ...statement,
    fixedExpenses: {
      ...fixedExpenses,
      items: normalizeTransactions(fixedExpenses.items),
    },
    variableExpenses: {
      ...variableExpenses,
      items: normalizeTransactions(variableExpenses.items),
    },
  };
}

export function registerTransactionTools(
  server: McpServer,
  client: AllfinanzClient,
  readOnly: boolean,
  allowDelete = true,
): void {
  server.registerTool(
    'list_transactions',
    {
      title: 'Listar transacciones',
      description:
        'Lista las transacciones del usuario autenticado y el resumen del ciclo. Sin fechas usa el ciclo salarial actual. Si indicas fechas, envía date_init y date_end juntos. Los montos se devuelven en BRL (reales).',
      annotations: READ_ONLY,
      inputSchema: {
        date_init: z.string().optional().describe('Fecha inicial inclusive en formato YYYY-MM-DD'),
        date_end: z.string().optional().describe('Fecha final inclusive en formato YYYY-MM-DD'),
      },
    },
    async ({ date_init, date_end }) =>
      runTool(async () => {
        const range = validateDateRange(date_init, date_end);
        const response = asRecord(
          await client.request<unknown>('GET', '/transaction/list', { query: range }),
        );
        const transactions = asRecord(response.transactions);

        return {
          transactions: {
            relatives: normalizeTransactions(transactions.relatives),
            fixed: normalizeTransactions(transactions.fixed),
          },
          statement: normalizeStatement(response.statement),
        };
      }),
  );

  server.registerTool(
    'search_transactions',
    {
      title: 'Buscar transacciones',
      description:
        'Busca transacciones del usuario autenticado por tipo, categoría, tarjeta, descripción y/o rango de fechas. Requiere al menos un filtro. Los montos se devuelven en BRL (reales).',
      annotations: READ_ONLY,
      inputSchema: {
        type: z.string().optional().describe(TYPE_HELP),
        category: z.string().optional().describe(CATEGORY_HELP),
        card: z.string().optional().describe('ID de la tarjeta'),
        description: z.string().optional().describe('Texto a buscar en la descripción (sin distinguir mayúsculas)'),
        date_init: z.string().optional().describe('Fecha inicial inclusive en formato YYYY-MM-DD'),
        date_end: z.string().optional().describe('Fecha final inclusive en formato YYYY-MM-DD'),
      },
    },
    async ({ type, category, card, description, date_init, date_end }) =>
      runTool(async () => {
        const query: Record<string, string | undefined> = {
          type: type !== undefined ? normalizeType(type) : undefined,
          category: category !== undefined ? normalizeCategory(category) : undefined,
          card,
          description,
          date_init: normalizeDateFilter(date_init),
          date_end: normalizeDateFilter(date_end),
        };

        const hasFilter = Object.values(query).some(value => value !== undefined && value !== '');
        if (!hasFilter) {
          throw new Error('Indica al menos un filtro: type, category, card, description, date_init o date_end.');
        }

        const response = asRecord(
          await client.request<unknown>('GET', '/transaction/search', { query }),
        );
        return { transactions: normalizeTransactions(response.transactions) };
      }),
  );

  server.registerTool(
    'get_transaction',
    {
      title: 'Obtener transacción',
      description: 'Obtiene una transacción del usuario autenticado por su ID. El monto se devuelve en BRL (reales).',
      annotations: READ_ONLY,
      inputSchema: {
        transaction_id: z.string().min(1).describe('ID de la transacción'),
      },
    },
    async ({ transaction_id }) =>
      runTool(async () => {
        const response = asRecord(
          await client.request<unknown>('GET', `/transaction/${encodeURIComponent(transaction_id)}`),
        );
        return { transaction: normalizeTransaction(response.transaction) };
      }),
  );

  if (readOnly) return;

  server.registerTool(
    'create_transaction',
    {
      title: 'Crear transacción',
      description:
        'Crea una transacción. El monto se indica en BRL (reales) y la fecha en YYYY-MM-DD. ' + CATEGORY_HELP + ' ' + TYPE_HELP + ' ' + SOURCE_HELP,
      annotations: WRITE,
      inputSchema: {
        amount: z.number().positive().describe('Monto en BRL (reales), por ejemplo 45.90'),
        description: z.string().min(1).describe('Descripción de la transacción'),
        category: z.string().describe(CATEGORY_HELP),
        source: z.enum(['salary', 'carryover', 'savings']).describe(SOURCE_HELP),
        date: z.string().describe('Fecha de la transacción en formato YYYY-MM-DD (o ISO 8601)'),
        type: z.string().optional().describe(TYPE_HELP),
        fixed: z.boolean().optional().describe('true si es un gasto fijo mensual (default false)'),
        observation: z.string().optional().describe('Observación libre'),
        dividedIn: z.number().int().min(0).optional().describe('Número de cuotas: 0 o >= 2 (no se permite 1)'),
        card: z.string().optional().describe('ID de la tarjeta (consulta list_cards)'),
      },
    },
    async args =>
      runTool(async () => {
        if (args.dividedIn === 1) {
          throw new Error('dividedIn no puede ser 1. Usa 0 o un número >= 2.');
        }

        const body: Record<string, unknown> = {
          amount: brlToCents(args.amount),
          description: args.description,
          category: normalizeCategory(args.category),
          source: args.source,
          date: normalizeDateInput(args.date),
        };
        if (args.type !== undefined) body.type = normalizeType(args.type);
        if (args.fixed !== undefined) body.fixed = args.fixed;
        if (args.observation !== undefined) body.observation = args.observation;
        if (args.dividedIn !== undefined) body.dividedIn = args.dividedIn;
        if (args.card !== undefined) body.card = args.card;

        const response = asRecord(await client.request<unknown>('POST', '/transaction', { body }));
        return { transaction: normalizeTransaction(response.transaction) };
      }),
  );

  server.registerTool(
    'update_transaction',
    {
      title: 'Actualizar transacción',
      description:
        'Actualiza una transacción del usuario autenticado. Envía solo los campos a cambiar. amount en BRL (reales); date en YYYY-MM-DD. ' +
        CATEGORY_HELP +
        ' ' +
        TYPE_HELP,
      annotations: WRITE,
      inputSchema: {
        transaction_id: z.string().min(1).describe('ID de la transacción'),
        amount: z.number().positive().optional().describe('Nuevo monto en BRL (reales)'),
        description: z.string().min(1).optional().describe('Nueva descripción'),
        category: z.string().optional().describe(CATEGORY_HELP),
        source: z.enum(['salary', 'carryover', 'savings']).optional().describe(SOURCE_HELP),
        date: z.string().optional().describe('Nueva fecha en formato YYYY-MM-DD (o ISO 8601)'),
        type: z.string().optional().describe(TYPE_HELP),
        fixed: z.boolean().optional().describe('true si es gasto fijo mensual'),
        observation: z.string().optional().describe('Observación libre'),
        dividedIn: z.number().int().min(0).optional().describe('Número de cuotas: 0 o >= 2 (no se permite 1)'),
        card: z.string().optional().describe('ID de la tarjeta (cadena vacía para quitarla)'),
      },
    },
    async args =>
      runTool(async () => {
        if (args.dividedIn === 1) {
          throw new Error('dividedIn no puede ser 1. Usa 0 o un número >= 2.');
        }

        const body: Record<string, unknown> = {};
        if (args.amount !== undefined) body.amount = brlToCents(args.amount);
        if (args.description !== undefined) body.description = args.description;
        if (args.category !== undefined) body.category = normalizeCategory(args.category);
        if (args.source !== undefined) body.source = args.source;
        if (args.date !== undefined) body.date = normalizeDateInput(args.date);
        if (args.type !== undefined) body.type = normalizeType(args.type);
        if (args.fixed !== undefined) body.fixed = args.fixed;
        if (args.observation !== undefined) body.observation = args.observation;
        if (args.dividedIn !== undefined) body.dividedIn = args.dividedIn;
        if (args.card !== undefined) body.card = args.card;

        if (Object.keys(body).length === 0) {
          throw new Error('Indica al menos un campo para actualizar.');
        }

        const response = asRecord(
          await client.request<unknown>('PATCH', `/transaction/${encodeURIComponent(args.transaction_id)}`, { body }),
        );
        return { transaction: normalizeTransaction(response.transaction) };
      }),
  );

  if (!allowDelete) return;

  server.registerTool(
    'delete_transaction',
    {
      title: 'Eliminar transacción',
      description:
        'Elimina una transacción del usuario autenticado. Antes verifica que la transacción pertenezca al usuario.',
      annotations: DESTRUCTIVE,
      inputSchema: {
        transaction_id: z.string().min(1).describe('ID de la transacción'),
      },
    },
    async ({ transaction_id }) =>
      runTool(async () => {
        await client.request<unknown>('GET', `/transaction/${encodeURIComponent(transaction_id)}`);
        const response = await client.request<unknown>(
          'DELETE',
          `/transaction/${encodeURIComponent(transaction_id)}`,
        );
        return { success: true, id: transaction_id, response };
      }),
  );

  server.registerTool(
    'copy_transaction_next_month',
    {
      title: 'Copiar transacción al próximo mes',
      description:
        'Copia una transacción del usuario autenticado al próximo mes. La copia no queda fija ni dividida en cuotas.',
      annotations: WRITE,
      inputSchema: {
        transaction_id: z.string().min(1).describe('ID de la transacción original'),
      },
    },
    async ({ transaction_id }) =>
      runTool(async () => {
        const previewResponse = asRecord(
          await client.request<unknown>('GET', `/transaction/${encodeURIComponent(transaction_id)}`, {
            query: { copy: 'next-month' },
          }),
        );
        const preview = asRecord(previewResponse.transaction);
        if (Object.keys(preview).length === 0) {
          throw new Error('Transacción original no encontrada para este usuario.');
        }

        const body: Record<string, unknown> = {
          amount: preview.amount,
          description: preview.description,
          category: preview.category,
          source: preview.source,
          date: preview.date,
          fixed: false,
          dividedIn: 0,
          isDivided: false,
          copyFromTransactionId: transaction_id,
        };
        if (preview.type !== undefined) body.type = preview.type;
        if (preview.card !== undefined) body.card = preview.card;
        if (preview.observation !== undefined) body.observation = preview.observation;

        const response = asRecord(await client.request<unknown>('POST', '/transaction', { body }));
        return { transaction: normalizeTransaction(response.transaction) };
      }),
  );
}
