import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { AllfinanzClient } from '../src/allfinanzClient.js';
import { createServer } from '../src/server.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResult(result: CallToolResult): unknown {
  const block = result.content[0];
  assert.ok(block && block.type === 'text');
  return JSON.parse(block.text);
}

async function setup(fetchImpl: typeof fetch, readOnly = false) {
  const apiClient = new AllfinanzClient({
    baseUrl: 'https://api.test',
    token: 'test-token',
    fetchImpl,
  });
  const server = createServer({ client: apiClient, readOnly });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('expone todas las herramientas y anotaciones esperadas', async () => {
  const fetchImpl = (async () => jsonResponse({})) as unknown as typeof fetch;
  const { client, close } = await setup(fetchImpl);

  try {
    const { tools } = await client.listTools();
    const names = tools.map(tool => tool.name);
    const expected = [
      'get_profile',
      'update_profile',
      'list_transactions',
      'search_transactions',
      'get_transaction',
      'create_transaction',
      'update_transaction',
      'delete_transaction',
      'copy_transaction_next_month',
      'list_cards',
      'list_cards_with_totals',
      'get_card',
      'create_card',
      'update_card',
      'delete_card',
      'get_report_summary',
      'get_report',
      'list_cycle_closures',
      'get_cycle_closure',
      'create_cycle_closure',
      'delete_cycle_closure',
    ];

    assert.deepEqual([...names].sort(), [...expected].sort());

    const summary = tools.find(tool => tool.name === 'get_report_summary');
    assert.equal(summary?.annotations?.readOnlyHint, true);
    const deleteTx = tools.find(tool => tool.name === 'delete_transaction');
    assert.equal(deleteTx?.annotations?.destructiveHint, true);
  } finally {
    await close();
  }
});

test('en modo solo lectura oculta las herramientas de escritura', async () => {
  const fetchImpl = (async () => jsonResponse({})) as unknown as typeof fetch;
  const { client, close } = await setup(fetchImpl, true);

  try {
    const { tools } = await client.listTools();
    const names = tools.map(tool => tool.name);

    assert.ok(names.includes('get_report_summary'));
    assert.ok(names.includes('list_transactions'));
    assert.ok(!names.includes('create_transaction'));
    assert.ok(!names.includes('delete_transaction'));
    assert.ok(!names.includes('update_profile'));
    assert.ok(!names.includes('create_card'));
    assert.ok(!names.includes('create_cycle_closure'));
  } finally {
    await close();
  }
});

test('list_transactions normaliza montos, categorías y fechas', async () => {
  const rawTransaction = {
    _id: 'tx1',
    amount: 4590,
    description: 'Mercado',
    category: '4',
    type: '4',
    date: '2026-12-26T12:00:00.000Z',
    source: 'salary',
    fixed: false,
  };
  const statement = {
    period: { start: '2026-11-05', end: '2026-12-04' },
    fixedExpenses: { total: 0, count: 0, items: [] },
    variableExpenses: { total: 45.9, count: 1, items: [rawTransaction] },
    totalExpenses: 45.9,
  };

  let seenUrl = '';
  let seenAuth: string | undefined;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    seenUrl = String(url);
    seenAuth = ((init?.headers ?? {}) as Record<string, string>).Authorization;
    return jsonResponse({
      success: true,
      transactions: { relatives: [rawTransaction], fixed: [] },
      statement,
    });
  }) as typeof fetch;

  const { client, close } = await setup(fetchImpl);
  try {
    const result = (await client.callTool({
      name: 'list_transactions',
      arguments: {},
    })) as CallToolResult;

    assert.notEqual(result.isError, true);
    assert.equal(seenUrl, 'https://api.test/transaction/list');
    assert.equal(seenAuth, 'Bearer test-token');

    const data = textResult(result) as Record<string, any>;
    assert.equal(data.transactions.relatives[0].amount, 45.9);
    assert.equal(data.transactions.relatives[0].categoryLabel, 'Supermercado');
    assert.equal(data.transactions.relatives[0].typeLabel, 'PIX');
    assert.equal(data.transactions.relatives[0].date, '2026-12-26');
    assert.equal(data.statement.variableExpenses.items[0].amount, 45.9);
    assert.equal(data.statement.variableExpenses.total, 45.9);
  } finally {
    await close();
  }
});

test('create_transaction convierte BRL a centavos y la fecha a mediodía BRT', async () => {
  let sentBody: Record<string, unknown> | undefined;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), 'https://api.test/transaction');
    assert.equal(init?.method, 'POST');
    sentBody = JSON.parse(String(init?.body));
    return jsonResponse({
      transaction: {
        _id: 'new-tx',
        ...sentBody,
        date: '2026-12-26T12:00:00.000Z',
      },
    });
  }) as typeof fetch;

  const { client, close } = await setup(fetchImpl);
  try {
    const result = (await client.callTool({
      name: 'create_transaction',
      arguments: {
        amount: 45.9,
        description: 'Mercado',
        category: 'Supermercado',
        source: 'salary',
        date: '2026-12-26',
        type: 'pix',
        card: 'card-1',
      },
    })) as CallToolResult;

    assert.notEqual(result.isError, true);
    assert.equal(sentBody?.amount, 4590);
    assert.equal(sentBody?.category, '4');
    assert.equal(sentBody?.type, '4');
    assert.equal(sentBody?.date, '2026-12-26T12:00:00-03:00');
    assert.equal(sentBody?.card, 'card-1');

    const data = textResult(result) as Record<string, any>;
    assert.equal(data.transaction.amount, 45.9);
    assert.equal(data.transaction.categoryLabel, 'Supermercado');
  } finally {
    await close();
  }
});

test('devuelve error legible si la categoría es inválida', async () => {
  const fetchImpl = (async () => jsonResponse({})) as unknown as typeof fetch;
  const { client, close } = await setup(fetchImpl);

  try {
    const result = (await client.callTool({
      name: 'create_transaction',
      arguments: {
        amount: 10,
        description: 'Test',
        category: 'no-existe',
        source: 'salary',
        date: '2026-12-26',
      },
    })) as CallToolResult;

    assert.equal(result.isError, true);
    const block = result.content[0];
    assert.ok(block && block.type === 'text');
    assert.match(block.text, /Categoría inválida/);
  } finally {
    await close();
  }
});

test('delete_transaction verifica propiedad antes de eliminar', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method} ${String(url)}`);
    if (init?.method === 'GET') {
      return jsonResponse({ transaction: { _id: 'tx1', description: 'Mercado' } });
    }
    return jsonResponse({ success: true });
  }) as typeof fetch;

  const { client, close } = await setup(fetchImpl);
  try {
    const result = (await client.callTool({
      name: 'delete_transaction',
      arguments: { transaction_id: 'tx1' },
    })) as CallToolResult;

    assert.notEqual(result.isError, true);
    assert.deepEqual(calls, [
      'GET https://api.test/transaction/tx1',
      'DELETE https://api.test/transaction/tx1',
    ]);
  } finally {
    await close();
  }
});

test('delete_transaction no elimina si la transacción no pertenece al usuario', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method} ${String(url)}`);
    return jsonResponse({ message: 'Transação não encontrada para este usuário.' }, 404);
  }) as typeof fetch;

  const { client, close } = await setup(fetchImpl);
  try {
    const result = (await client.callTool({
      name: 'delete_transaction',
      arguments: { transaction_id: 'tx-ajena' },
    })) as CallToolResult;

    assert.equal(result.isError, true);
    assert.deepEqual(calls, ['GET https://api.test/transaction/tx-ajena']);
  } finally {
    await close();
  }
});

test('get_report_summary rechaza rango de fechas incompleto', async () => {
  let called = false;
  const fetchImpl = (async () => {
    called = true;
    return jsonResponse({});
  }) as unknown as typeof fetch;

  const { client, close } = await setup(fetchImpl);
  try {
    const result = (await client.callTool({
      name: 'get_report_summary',
      arguments: { date_init: '2026-12-01' },
    })) as CallToolResult;

    assert.equal(result.isError, true);
    assert.equal(called, false);
  } finally {
    await close();
  }
});

test('copy_transaction_next_month usa el preview y crea la copia', async () => {
  const calls: string[] = [];
  let postedBody: Record<string, unknown> | undefined;
  const preview = {
    _id: 'tx1',
    amount: 10000,
    description: 'Aluguel',
    category: '10',
    type: '4',
    source: 'salary',
    date: '2027-01-15T12:00:00.000Z',
    fixed: false,
    dividedIn: 0,
    isDivided: false,
  };

  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(`${init?.method} ${String(url)}`);
    if (init?.method === 'GET') {
      assert.match(String(url), /copy=next-month/);
      return jsonResponse({ transaction: preview });
    }
    postedBody = JSON.parse(String(init?.body));
    return jsonResponse({ transaction: { ...postedBody, _id: 'tx-copy' } });
  }) as typeof fetch;

  const { client, close } = await setup(fetchImpl);
  try {
    const result = (await client.callTool({
      name: 'copy_transaction_next_month',
      arguments: { transaction_id: 'tx1' },
    })) as CallToolResult;

    assert.notEqual(result.isError, true);
    assert.equal(postedBody?.copyFromTransactionId, 'tx1');
    assert.equal(postedBody?.fixed, false);
    assert.equal(postedBody?.dividedIn, 0);
    assert.equal(calls.length, 2);
  } finally {
    await close();
  }
});
