import { Injectable, computed, signal } from '@angular/core';
import {
  Expense,
  ExpenseCategory,
  ExpenseSnapshot,
  GoogleDriveSyncService,
} from './google-drive-sync.service';

export interface ParseIssue {
  line: number;
  text: string;
  suggestedCategory?: ExpenseCategory;
}

export interface ParsedExpenses {
  expenses: Expense[];
  issues: ParseIssue[];
}

export interface MonthlyBreakdown {
  key: string;
  label: string;
  total: number;
  count: number;
  categories: Record<ExpenseCategory, number>;
}

const CATEGORIES: ExpenseCategory[] = ['essential', 'non-essential', 'fees', 'one-off'];
const CATEGORY_ALIASES: Record<string, ExpenseCategory> = {
  essential: 'essential',
  nonessential: 'non-essential',
  fees: 'fees',
  oneoff: 'one-off',
};
const STORAGE_KEY = 'pocket-ledger-expenses';

function normalizeCategoryText(value: string): string {
  return value.toLowerCase().replace(/[\s-]/g, '');
}

function categorySuggestion(value: string): ExpenseCategory | undefined {
  const normalized = normalizeCategoryText(value);
  if (normalized.length < 2) return undefined;

  const aliases = Object.keys(CATEGORY_ALIASES);
  const prefixMatches = [
    ...new Set(
      aliases
        .filter((alias) => alias.startsWith(normalized))
        .map((alias) => CATEGORY_ALIASES[alias]),
    ),
  ];
  if (prefixMatches.length === 1) return prefixMatches[0];

  const distances = aliases.map((alias) => ({
    category: CATEGORY_ALIASES[alias],
    distance: editDistance(normalized, alias),
  }));
  const nearest = Math.min(...distances.map((item) => item.distance));
  if (nearest > 2) return undefined;

  const nearestCategories = [
    ...new Set(distances.filter((item) => item.distance === nearest).map((item) => item.category)),
  ];
  return nearestCategories.length === 1 ? nearestCategories[0] : undefined;
}

function editDistance(left: string, right: string): number {
  const distances = Array.from({ length: left.length + 1 }, (_, index) => [index]);
  for (let column = 0; column <= right.length; column++) distances[0][column] = column;

  for (let row = 1; row <= left.length; row++) {
    for (let column = 1; column <= right.length; column++) {
      const substitutionCost = left[row - 1] === right[column - 1] ? 0 : 1;
      distances[row][column] = Math.min(
        distances[row - 1][column] + 1,
        distances[row][column - 1] + 1,
        distances[row - 1][column - 1] + substitutionCost,
      );
    }
  }

  return distances[left.length][right.length];
}

export function parseExpenseText(text: string): ParsedExpenses {
  const expenses: Expense[] = [];
  const issues: ParseIssue[] = [];
  const linePattern = /^(\d+(?:\.\d{1,2})?)\s+(.+?)\s+:([a-z-]+)$/i;

  text.split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (!line) return;

    const match = line.match(linePattern);
    if (!match) {
      issues.push({ line: index + 1, text: rawLine });
      return;
    }

    const amount = Number(match[1]);
    const categoryText = normalizeCategoryText(match[3]);
    const category = CATEGORY_ALIASES[categoryText];
    if (!Number.isFinite(amount) || amount <= 0 || !category) {
      issues.push({
        line: index + 1,
        text: rawLine,
        suggestedCategory:
          Number.isFinite(amount) && amount > 0 ? categorySuggestion(match[3]) : undefined,
      });
      return;
    }

    expenses.push({ amount, description: match[2].trim(), category });
  });

  return { expenses, issues };
}

@Injectable({ providedIn: 'root' })
export class ExpenseStore {
  readonly categories = CATEGORIES;
  readonly categoryLabels: Record<ExpenseCategory, string> = {
    essential: 'Essential',
    'non-essential': 'Non-essential',
    fees: 'Fees',
    'one-off': 'One-off',
  };
  readonly todayDate = this.today();
  readonly selectedDate = signal(this.todayDate);
  readonly selectedMonth = signal(this.todayDate.slice(0, 7));
  readonly draft = signal('');
  readonly storageError = signal<string | null>(null);
  readonly notice = signal<string | null>(null);
  readonly syncError = signal<string | null>(null);
  readonly syncMessage = signal<string | null>(null);
  readonly syncing = signal(false);
  readonly savedDays = signal<Record<string, Expense[]>>({});
  readonly updatedAt = signal<Record<string, string>>({});
  readonly parsed = computed(() => parseExpenseText(this.draft()));
  readonly monthEntries = computed(() => {
    const month = this.selectedMonth();
    return Object.entries(this.savedDays())
      .filter(([date]) => date.startsWith(`${month}-`))
      .sort(([dateA], [dateB]) => dateB.localeCompare(dateA));
  });
  readonly monthTotal = computed(() => this.total(this.monthEntries()));
  readonly monthExpenseCount = computed(() =>
    this.monthEntries().reduce((count, [, expenses]) => count + expenses.length, 0),
  );
  readonly categoryTotals = computed(() => this.categoryTotalsFor(this.monthEntries()));
  readonly savedDayCount = computed(() => this.monthEntries().length);
  readonly yearToDateEntries = computed(() =>
    Object.entries(this.savedDays())
      .filter(
        ([date]) => date.startsWith(`${this.todayDate.slice(0, 4)}-`) && date <= this.todayDate,
      )
      .sort(([dateA], [dateB]) => dateA.localeCompare(dateB)),
  );
  readonly yearToDateTotal = computed(() => this.total(this.yearToDateEntries()));
  readonly yearToDateCategories = computed(() => this.categoryTotalsFor(this.yearToDateEntries()));
  readonly currentMonthTotal = computed(() =>
    this.total(
      Object.entries(this.savedDays()).filter(
        ([date]) => date.startsWith(this.todayDate.slice(0, 7)) && date <= this.todayDate,
      ),
    ),
  );
  readonly yearToDateMonths = computed(() => {
    const year = this.todayDate.slice(0, 4);
    const currentMonth = Number(this.todayDate.slice(5, 7));
    const result: MonthlyBreakdown[] = [];

    for (let month = 1; month <= currentMonth; month++) {
      const key = `${year}-${String(month).padStart(2, '0')}`;
      const entries = this.yearToDateEntries().filter(([date]) => date.startsWith(`${key}-`));
      const categories = this.categoryTotalsFor(entries);
      result.push({
        key,
        label: new Date(Number(year), month - 1, 1).toLocaleString(undefined, { month: 'long' }),
        total: this.total(entries),
        count: entries.reduce((count, [, expenses]) => count + expenses.length, 0),
        categories,
      });
    }
    return result;
  });
  readonly largestMonthTotal = computed(() =>
    Math.max(0, ...this.yearToDateMonths().map((month) => month.total)),
  );

  constructor(private readonly drive: GoogleDriveSyncService) {
    const snapshot = this.readSavedDays();
    this.savedDays.set(snapshot.days);
    this.updatedAt.set(snapshot.updatedAt);
    this.loadSelectedDay();
  }

  onDateChange(event: Event): void {
    const date = (event.currentTarget as HTMLInputElement).value;
    if (!date) return;
    this.selectedDate.set(date);
    this.selectedMonth.set(date.slice(0, 7));
    this.loadSelectedDay();
  }

  onMonthChange(event: Event): void {
    const month = (event.currentTarget as HTMLInputElement).value;
    if (month) this.selectedMonth.set(month);
  }

  onDraftInput(event: Event): void {
    this.draft.set((event.currentTarget as HTMLTextAreaElement).value);
    this.notice.set(null);
  }

  applyCategorySuggestion(lineNumber: number, category: ExpenseCategory): void {
    const lines = this.draft().split(/\r?\n/);
    const lineIndex = lineNumber - 1;
    if (lineIndex < 0 || lineIndex >= lines.length) return;

    const corrected = lines[lineIndex].replace(/(:\s*)[a-z-]+\s*$/i, `$1${category}`);
    if (corrected === lines[lineIndex]) return;

    lines[lineIndex] = corrected;
    this.draft.set(lines.join('\n'));
    this.notice.set(null);
  }

  selectDay(date: string): void {
    this.selectedDate.set(date);
    this.loadSelectedDay();
  }

  async saveDay(): Promise<void> {
    const result = this.parsed();
    if (result.issues.length) return;

    const days = { ...this.savedDays() };
    const updatedAt = { ...this.updatedAt() };
    if (result.expenses.length) {
      days[this.selectedDate()] = result.expenses;
      updatedAt[this.selectedDate()] = new Date().toISOString();
    } else {
      delete days[this.selectedDate()];
      delete updatedAt[this.selectedDate()];
    }

    if (!this.persist({ days, updatedAt })) return;
    this.notice.set(
      result.expenses.length
        ? `Saved ${result.expenses.length} ${result.expenses.length === 1 ? 'expense' : 'expenses'} for ${this.selectedDate()}.`
        : `Cleared expenses for ${this.selectedDate()}.`,
    );

    if (this.drive.canAutoSync) await this.autoSyncWithDrive();
  }

  async syncWithDrive(changeFolder = false): Promise<void> {
    await this.syncWithDriveInternal(changeFolder, false);
  }

  formatMoney(amount: number): string {
    return new Intl.NumberFormat(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  }

  dayTotal(expenses: Expense[]): number {
    return expenses.reduce((total, expense) => total + expense.amount, 0);
  }

  private async autoSyncWithDrive(): Promise<void> {
    await this.syncWithDriveInternal(false, true);
  }

  private async syncWithDriveInternal(changeFolder: boolean, automatic: boolean): Promise<void> {
    if (this.syncing()) return;
    this.syncing.set(true);
    this.syncError.set(null);
    this.syncMessage.set(null);

    try {
      const result = automatic
        ? await this.drive.autoSync(this.snapshot())
        : await this.drive.sync(this.snapshot(), changeFolder);

      if (!result) {
        this.syncMessage.set('Folder selection canceled. Your local expenses are unchanged.');
        return;
      }

      if (!this.persist(result)) {
        throw new Error(
          this.storageError() || 'The merged data could not be saved in this browser.',
        );
      }
      this.loadSelectedDay();
      this.syncMessage.set(`Synced with ${this.drive.folderName() || 'Google Drive'}.`);
    } catch (error) {
      this.syncError.set(error instanceof Error ? error.message : 'Google Drive sync failed.');
    } finally {
      this.syncing.set(false);
    }
  }

  private snapshot(): ExpenseSnapshot {
    return { days: this.savedDays(), updatedAt: this.updatedAt() };
  }

  private persist(snapshot: ExpenseSnapshot): boolean {
    const days: Record<string, { expenses: Expense[]; updatedAt: string }> = {};
    for (const [date, expenses] of Object.entries(snapshot.days)) {
      days[date] = { expenses, updatedAt: snapshot.updatedAt[date] ?? '' };
    }

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 2, days }));
      this.savedDays.set(snapshot.days);
      this.updatedAt.set(snapshot.updatedAt);
      this.storageError.set(null);
      return true;
    } catch {
      this.storageError.set(
        'Your changes could not be saved in this browser. Check your storage settings and try again.',
      );
      return false;
    }
  }

  private readSavedDays(): ExpenseSnapshot {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (!saved) return { days: {}, updatedAt: {} };

      const parsed: unknown = JSON.parse(saved);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Stored expenses have an invalid format.');
      }

      const isVersioned = 'version' in parsed && 'days' in parsed && parsed.version === 2;
      const rawDays = isVersioned ? parsed.days : parsed;
      if (!rawDays || typeof rawDays !== 'object' || Array.isArray(rawDays)) {
        throw new Error('Stored expenses have an invalid format.');
      }

      const days: Record<string, Expense[]> = {};
      const updatedAt: Record<string, string> = {};
      for (const [date, value] of Object.entries(rawDays)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !value || typeof value !== 'object') {
          throw new Error('Stored expenses have an invalid format.');
        }

        const day = value as { expenses?: unknown; updatedAt?: unknown };
        const expenses = isVersioned && Array.isArray(day.expenses) ? day.expenses : value;
        if (!Array.isArray(expenses) || expenses.some((expense) => !this.isExpense(expense))) {
          throw new Error('Stored expenses have an invalid format.');
        }

        days[date] = expenses;
        updatedAt[date] =
          isVersioned && typeof day.updatedAt === 'string'
            ? day.updatedAt
            : new Date(0).toISOString();
      }
      return { days, updatedAt };
    } catch {
      this.storageError.set(
        'Saved expenses could not be read. They may be unavailable or stored in an invalid format.',
      );
      return { days: {}, updatedAt: {} };
    }
  }

  private loadSelectedDay(): void {
    const expenses = this.savedDays()[this.selectedDate()] ?? [];
    this.draft.set(
      expenses
        .map((expense) => `${expense.amount} ${expense.description} :${expense.category}`)
        .join('\n'),
    );
    this.notice.set(null);
  }

  private total(entries: Array<[string, Expense[]]>): number {
    return entries.reduce((sum, [, expenses]) => sum + this.dayTotal(expenses), 0);
  }

  private categoryTotalsFor(entries: Array<[string, Expense[]]>): Record<ExpenseCategory, number> {
    const totals: Record<ExpenseCategory, number> = {
      essential: 0,
      'non-essential': 0,
      fees: 0,
      'one-off': 0,
    };
    for (const [, expenses] of entries) {
      for (const expense of expenses) totals[expense.category] += expense.amount;
    }
    return totals;
  }

  private isExpense(value: unknown): value is Expense {
    if (!value || typeof value !== 'object') return false;
    const expense = value as { amount?: unknown; description?: unknown; category?: unknown };
    return (
      typeof expense.description === 'string' &&
      !!expense.description.trim() &&
      typeof expense.amount === 'number' &&
      Number.isFinite(expense.amount) &&
      expense.amount > 0 &&
      typeof expense.category === 'string' &&
      CATEGORIES.some((category) => category === expense.category)
    );
  }

  private today(): string {
    const now = new Date();
    const localDate = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
    return localDate.toISOString().slice(0, 10);
  }
}
