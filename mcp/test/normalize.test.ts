import assert from 'node:assert/strict';
import test from 'node:test';
import {
  brlToCents,
  centsToBRL,
  formatDateBRT,
  normalizeCategory,
  normalizeClosure,
  normalizeDateFilter,
  normalizeDateInput,
  normalizeTransaction,
  normalizeType,
  normalizeUser,
} from '../src/normalize.js';

test('convierte montos entre BRL y centavos', () => {
  assert.equal(brlToCents(45.9), 4590);
  assert.equal(brlToCents(0.1 + 0.2), 30);
  assert.equal(centsToBRL(4590), 45.9);
  assert.equal(centsToBRL(12345), 123.45);
  assert.equal(centsToBRL('500000'), 5000);
});

test('formatea fechas en zona horaria de Brasil', () => {
  assert.equal(formatDateBRT('2026-12-26T12:00:00.000Z'), '2026-12-26');
  assert.equal(formatDateBRT('2026-12-26T01:00:00.000Z'), '2026-12-25');
  assert.equal(formatDateBRT('2026-12-26'), '2026-12-26');
});

test('normaliza fechas de entrada y filtros', () => {
  assert.equal(normalizeDateInput('2026-12-26'), '2026-12-26T12:00:00-03:00');
  assert.equal(normalizeDateInput('2026-12-26T15:00:00.000Z'), '2026-12-26T15:00:00.000Z');
  assert.throws(() => normalizeDateInput('2026-02-30'), /Fecha inválida/);

  assert.equal(normalizeDateFilter('2026-12-01'), '2026-12-01');
  assert.equal(normalizeDateFilter(undefined), undefined);
  assert.throws(() => normalizeDateFilter('01/12/2026'), /Fecha inválida/);
});

test('resuelve categorías y tipos por id, key o etiqueta', () => {
  assert.equal(normalizeCategory('4'), '4');
  assert.equal(normalizeCategory('groceries'), '4');
  assert.equal(normalizeCategory('Supermercado'), '4');
  assert.equal(normalizeCategory('supermercado'), '4');
  assert.equal(normalizeCategory('telefone/internet'), '7');
  assert.throws(() => normalizeCategory('inexistente'), /Categoría inválida/);

  assert.equal(normalizeType('1'), '1');
  assert.equal(normalizeType('pix'), '4');
  assert.equal(normalizeType('PIX'), '4');
  assert.equal(normalizeType('Crédito'), '1');
  assert.throws(() => normalizeType('inexistente'), /Tipo inválido/);
});

test('normaliza transacciones, usuario y cierres', () => {
  const transaction = normalizeTransaction({
    _id: 'tx1',
    __v: 0,
    amount: 4590,
    category: '4',
    type: '4',
    date: '2026-12-26T12:00:00.000Z',
    description: 'Mercado',
    source: 'salary',
  });

  assert.equal(transaction.amount, 45.9);
  assert.equal(transaction.category, '4');
  assert.equal(transaction.categoryLabel, 'Supermercado');
  assert.equal(transaction.typeLabel, 'PIX');
  assert.equal(transaction.date, '2026-12-26');
  assert.equal('__v' in transaction, false);

  const user = normalizeUser({ name: 'Ana', salary: 500000, savings: 25000, password: 'hash' });
  assert.equal(user.salary, 5000);
  assert.equal(user.savings, 250);
  assert.equal('password' in user, false);

  const closure = normalizeClosure({
    _id: 'c1',
    __v: 0,
    cycleStart: '2026-11-05T03:00:00.000Z',
    cycleEnd: '2026-12-04T02:59:59.999Z',
    salarySnapshot: 5000,
    fixedTransactionsSnapshot: [
      { amount: 10000, category: '1', type: '4', date: '2026-11-10T12:00:00.000Z', source: 'salary' },
    ],
    variableTransactionsSnapshot: [],
    totals: { fixed: 100, total: 100 },
  });

  assert.equal(closure.cycleStart, '2026-11-05');
  assert.equal(closure.salarySnapshot, 5000);
  const snapshot = (closure.fixedTransactionsSnapshot as Array<Record<string, unknown>>)[0];
  assert.equal(snapshot.amount, 100);
  assert.equal(snapshot.categoryLabel, 'Despesas Fixas');
  assert.equal(snapshot.date, '2026-11-10');
});
