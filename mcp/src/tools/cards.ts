import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AllfinanzClient } from '../allfinanzClient.js';
import {
  formatDateBRT,
  normalizeCard,
  normalizeCards,
  normalizeTransactions,
} from '../normalize.js';
import { DESTRUCTIVE, READ_ONLY, WRITE, asRecord, runTool } from './helpers.js';

async function fetchOwnCards(client: AllfinanzClient): Promise<Record<string, unknown>[]> {
  const response = asRecord(await client.request<unknown>('GET', '/card/all-card/user'));
  const cards = Array.isArray(response.cards) ? response.cards : [];
  return cards.map(card => asRecord(card));
}

function findOwnCard(cards: Record<string, unknown>[], cardId: string): Record<string, unknown> {
  const card = cards.find(item => String(item._id) === cardId);
  if (!card) {
    throw new Error('Tarjeta no encontrada para el usuario autenticado.');
  }
  return card;
}

export function registerCardTools(server: McpServer, client: AllfinanzClient, readOnly: boolean): void {
  server.registerTool(
    'list_cards',
    {
      title: 'Listar tarjetas',
      description: 'Lista las tarjetas del usuario autenticado (id, nombre, colores y día de cierre).',
      annotations: READ_ONLY,
    },
    async () =>
      runTool(async () => {
        const response = asRecord(await client.request<unknown>('GET', '/card/all-card/user'));
        return { cards: normalizeCards(response.cards) };
      }),
  );

  server.registerTool(
    'list_cards_with_totals',
    {
      title: 'Listar tarjetas con totales',
      description:
        'Lista las tarjetas del usuario con el total gastado en cada una en el ciclo salarial actual, más las transacciones y el período. Montos en BRL (reales).',
      annotations: READ_ONLY,
    },
    async () =>
      runTool(async () => {
        const response = asRecord(await client.request<unknown>('GET', '/card/all-card/user/with-total'));
        const transactions = asRecord(response.transactions);
        const period = asRecord(response.period);

        return {
          cards: normalizeCards(response.cards),
          transactions: {
            relatives: normalizeTransactions(transactions.relatives),
            fixed: normalizeTransactions(transactions.fixed),
          },
          period: {
            ...period,
            start: formatDateBRT(period.start),
            end: formatDateBRT(period.end),
          },
        };
      }),
  );

  server.registerTool(
    'get_card',
    {
      title: 'Obtener tarjeta',
      description: 'Obtiene una tarjeta del usuario autenticado por ID o por nombre.',
      annotations: READ_ONLY,
      inputSchema: {
        card: z.string().min(1).describe('ID o nombre de la tarjeta'),
      },
    },
    async ({ card }) =>
      runTool(async () => {
        const cards = await fetchOwnCards(client);
        const byId = cards.find(item => String(item._id) === card);
        const byName = cards.find(
          item => String(item.name).trim().toLowerCase() === card.trim().toLowerCase(),
        );
        const found = byId ?? byName;
        if (!found) {
          throw new Error(`Tarjeta "${card}" no encontrada para el usuario autenticado.`);
        }
        return { card: normalizeCard(found) };
      }),
  );

  if (readOnly) return;

  server.registerTool(
    'create_card',
    {
      title: 'Crear tarjeta',
      description:
        'Crea una tarjeta para el usuario autenticado. cardCloseDay es el día de cierre (1-31). Si no indicas colores se usan valores por defecto.',
      annotations: WRITE,
      inputSchema: {
        name: z.string().min(1).describe('Nombre de la tarjeta'),
        cardCloseDay: z.number().int().min(1).max(31).describe('Día de cierre de la tarjeta (1-31)'),
        color: z.string().optional().describe('Color de fondo (hex o nombre CSS). Default #1e293b'),
        colorFont: z.string().optional().describe('Color del texto (hex o nombre CSS). Default #ffffff'),
      },
    },
    async ({ name, cardCloseDay, color, colorFont }) =>
      runTool(async () => {
        const body = {
          name,
          cardCloseDay,
          color: color ?? '#1e293b',
          colorFont: colorFont ?? '#ffffff',
        };
        const response = asRecord(await client.request<unknown>('POST', '/card/new-card', { body }));
        return { card: normalizeCard(response.card) };
      }),
  );

  server.registerTool(
    'update_card',
    {
      title: 'Actualizar tarjeta',
      description:
        'Actualiza una tarjeta del usuario autenticado. Envía solo los campos a cambiar. Verifica antes que la tarjeta pertenezca al usuario.',
      annotations: WRITE,
      inputSchema: {
        card_id: z.string().min(1).describe('ID de la tarjeta'),
        name: z.string().min(1).optional().describe('Nuevo nombre'),
        cardCloseDay: z.number().int().min(1).max(31).optional().describe('Nuevo día de cierre (1-31)'),
        color: z.string().optional().describe('Nuevo color de fondo'),
        colorFont: z.string().optional().describe('Nuevo color del texto'),
      },
    },
    async ({ card_id, name, cardCloseDay, color, colorFont }) =>
      runTool(async () => {
        const body: Record<string, unknown> = {};
        if (name !== undefined) body.name = name;
        if (cardCloseDay !== undefined) body.cardCloseDay = cardCloseDay;
        if (color !== undefined) body.color = color;
        if (colorFont !== undefined) body.colorFont = colorFont;

        if (Object.keys(body).length === 0) {
          throw new Error('Indica al menos un campo para actualizar: name, cardCloseDay, color o colorFont.');
        }

        const cards = await fetchOwnCards(client);
        findOwnCard(cards, card_id);

        const response = asRecord(
          await client.request<unknown>('PATCH', `/card/edit-card/${encodeURIComponent(card_id)}`, { body }),
        );
        return { card: normalizeCard(response.card) };
      }),
  );

  server.registerTool(
    'delete_card',
    {
      title: 'Eliminar tarjeta',
      description:
        'Elimina una tarjeta del usuario autenticado. Verifica antes que la tarjeta pertenezca al usuario.',
      annotations: DESTRUCTIVE,
      inputSchema: {
        card_id: z.string().min(1).describe('ID de la tarjeta'),
      },
    },
    async ({ card_id }) =>
      runTool(async () => {
        const cards = await fetchOwnCards(client);
        findOwnCard(cards, card_id);

        const response = await client.request<unknown>(
          'DELETE',
          `/card/remove-card/${encodeURIComponent(card_id)}`,
        );
        return { success: true, id: card_id, response };
      }),
  );
}
