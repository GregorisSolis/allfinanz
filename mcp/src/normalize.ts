export interface OptionInfo {
  id: string;
  key: string;
  label: string;
}

export const CATEGORIES: readonly OptionInfo[] = [
  { id: '1', key: 'fixed_expenses', label: 'Despesas Fixas' },
  { id: '2', key: 'health', label: 'Saúde' },
  { id: '3', key: 'clothing', label: 'Roupas' },
  { id: '4', key: 'groceries', label: 'Supermercado' },
  { id: '5', key: 'transport', label: 'Transporte' },
  { id: '6', key: 'gifts', label: 'Presentes' },
  { id: '7', key: 'phone_internet', label: 'Telefone/Internet' },
  { id: '8', key: 'travel', label: 'Viagem' },
  { id: '9', key: 'family', label: 'Família' },
  { id: '10', key: 'housing', label: 'Moradia' },
  { id: '11', key: 'services', label: 'Serviços' },
  { id: '12', key: 'restaurants', label: 'Restaurantes' },
  { id: '13', key: 'education', label: 'Educação' },
  { id: '14', key: 'others', label: 'Outros' },
  { id: '15', key: 'debt_payment', label: 'Renegociação' },
];

export const TYPES: readonly OptionInfo[] = [
  { id: '1', key: 'credit', label: 'Crédito' },
  { id: '2', key: 'debit', label: 'Débito' },
  { id: '3', key: 'dinheiro', label: 'Dinheiro' },
  { id: '4', key: 'pix', label: 'PIX' },
];

export const SOURCES = ['salary', 'carryover', 'savings'] as const;

function normalizeLookup(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_\-/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findOption(options: readonly OptionInfo[], value: string): OptionInfo | undefined {
  const raw = value.trim();
  if (!raw) return undefined;

  const byId = options.find(option => option.id === raw);
  if (byId) return byId;

  const normalized = normalizeLookup(raw);
  return options.find(
    option => normalizeLookup(option.key) === normalized || normalizeLookup(option.label) === normalized,
  );
}

function formatOptions(options: readonly OptionInfo[]): string {
  return options.map(option => `${option.id}=${option.key} (${option.label})`).join(', ');
}

export function normalizeCategory(value: string): string {
  const option = findOption(CATEGORIES, value);
  if (!option) {
    throw new Error(`Categoría inválida "${value}". Valores permitidos: ${formatOptions(CATEGORIES)}.`);
  }
  return option.id;
}

export function normalizeType(value: string): string {
  const option = findOption(TYPES, value);
  if (!option) {
    throw new Error(`Tipo inválido "${value}". Valores permitidos: ${formatOptions(TYPES)}.`);
  }
  return option.id;
}

function optionLabel(options: readonly OptionInfo[], id: string | undefined): string | undefined {
  if (id === undefined) return undefined;
  return options.find(option => option.id === String(id))?.label;
}

export function centsToBRL(value: unknown): number {
  const numberValue = typeof value === 'string' ? Number(value) : value;
  if (typeof numberValue !== 'number' || !Number.isFinite(numberValue)) return 0;
  return Number((numberValue / 100).toFixed(2));
}

export function brlToCents(value: number): number {
  return Math.round(value * 100);
}

export function formatDateBRT(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;

  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return typeof value === 'string' ? value : undefined;

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const year = parts.find(part => part.type === 'year')?.value;
  const month = parts.find(part => part.type === 'month')?.value;
  const day = parts.find(part => part.type === 'day')?.value;
  if (!year || !month || !day) return undefined;
  return `${year}-${month}-${day}`;
}

export function normalizeDateInput(value: string): string {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [year, month, day] = trimmed.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      throw new Error(`Fecha inválida "${value}". Usa YYYY-MM-DD.`);
    }
    return `${trimmed}T12:00:00-03:00`;
  }

  if (!/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    throw new Error(`Fecha inválida "${value}". Usa YYYY-MM-DD o formato ISO 8601.`);
  }

  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Fecha inválida "${value}". Usa YYYY-MM-DD o formato ISO 8601.`);
  }
  return date.toISOString();
}

export function normalizeDateFilter(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [year, month, day] = trimmed.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      throw new Error(`Fecha inválida "${value}". Usa YYYY-MM-DD.`);
    }
    return trimmed;
  }

  if (!/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    throw new Error(`Fecha inválida "${value}". Usa YYYY-MM-DD o formato ISO 8601.`);
  }

  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Fecha inválida "${value}". Usa YYYY-MM-DD o formato ISO 8601.`);
  }
  return date.toISOString();
}

type JsonRecord = Record<string, unknown>;

function stripInternalFields(record: JsonRecord): JsonRecord {
  const copy: JsonRecord = { ...record };
  delete copy.__v;
  return copy;
}

export function normalizeTransaction(value: unknown): JsonRecord {
  const transaction = stripInternalFields(value as JsonRecord);
  if (transaction.amount !== undefined) {
    transaction.amount = centsToBRL(transaction.amount);
  }
  if (transaction.date !== undefined) {
    transaction.date = formatDateBRT(transaction.date);
  }
  if (transaction.category !== undefined) {
    const category = String(transaction.category);
    transaction.category = category;
    transaction.categoryLabel = optionLabel(CATEGORIES, category);
  }
  if (transaction.type !== undefined) {
    const type = String(transaction.type);
    transaction.type = type;
    transaction.typeLabel = optionLabel(TYPES, type);
  }
  return transaction;
}

export function normalizeTransactions(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeTransaction);
}

export function normalizeUser(value: unknown): JsonRecord {
  const user = stripInternalFields(value as JsonRecord);
  delete user.password;
  if (user.salary !== undefined) user.salary = centsToBRL(user.salary);
  if (user.savings !== undefined) user.savings = centsToBRL(user.savings);
  return user;
}

export function normalizeCard(value: unknown): JsonRecord {
  const card = stripInternalFields(value as JsonRecord);
  delete card.user;
  if (card.totalCost !== undefined) card.totalCost = centsToBRL(card.totalCost);
  return card;
}

export function normalizeCards(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) return [];
  return value.map(normalizeCard);
}

export function normalizeClosure(value: unknown): JsonRecord {
  const closure = stripInternalFields(value as JsonRecord);

  if (closure.cycleStart !== undefined) closure.cycleStart = formatDateBRT(closure.cycleStart);
  if (closure.cycleEnd !== undefined) closure.cycleEnd = formatDateBRT(closure.cycleEnd);

  if (Array.isArray(closure.fixedTransactionsSnapshot)) {
    closure.fixedTransactionsSnapshot = closure.fixedTransactionsSnapshot.map(normalizeTransaction);
  }
  if (Array.isArray(closure.variableTransactionsSnapshot)) {
    closure.variableTransactionsSnapshot = closure.variableTransactionsSnapshot.map(normalizeTransaction);
  }

  return closure;
}
