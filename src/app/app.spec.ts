import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { App, themeForExpenseTotal } from './app';
import { ExpenseStore, parseExpenseText } from './expense-store';
import {
  mergeExpenseSnapshots,
  partitionExpenseSnapshot,
  GoogleDriveSyncService,
} from './google-drive-sync.service';
import { DailyEntryPage } from './daily-entry-page';
import { routes } from './app.routes';
import { vi } from 'vitest';

describe('App', () => {
  beforeEach(async () => {
    localStorage.clear();
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideRouter(routes)],
    }).compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it('should render daily entry and dashboard navigation', () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('a[href="/dashboard"]')?.textContent).toContain('Dashboard');
    expect(compiled.querySelector('router-outlet')).toBeTruthy();
  });

  it('keeps the existing green theme as the default', () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();

    expect(fixture.nativeElement.getAttribute('data-theme')).toBe('green');
    expect(fixture.nativeElement.querySelector('.theme-picker select')?.value).toBe('green');
  });

  it('saves the selected theme and restores it when the app is recreated', () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const select = fixture.nativeElement.querySelector('.theme-picker select') as HTMLSelectElement;
    select.value = 'pink';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(fixture.nativeElement.getAttribute('data-theme')).toBe('pink');
    expect(localStorage.getItem('pocket-ledger-theme')).toBe('pink');
    fixture.destroy();

    const restoredFixture = TestBed.createComponent(App);
    restoredFixture.detectChanges();
    expect(restoredFixture.nativeElement.getAttribute('data-theme')).toBe('pink');
    expect(
      (restoredFixture.nativeElement.querySelector('.theme-picker select') as HTMLSelectElement)
        .value,
    ).toBe('pink');
  });

  it('maps expense totals to the automatic theme ranges', () => {
    expect(themeForExpenseTotal(25_000)).toBe('green');
    expect(themeForExpenseTotal(25_001)).toBe('blue');
    expect(themeForExpenseTotal(50_000)).toBe('blue');
    expect(themeForExpenseTotal(50_001)).toBe('orange');
    expect(themeForExpenseTotal(75_000)).toBe('orange');
    expect(themeForExpenseTotal(75_001)).toBe('pink');
    expect(themeForExpenseTotal(100_000)).toBe('pink');
    expect(themeForExpenseTotal(100_001)).toBe('red');
  });

  it('updates the active theme from the current month total when Auto is selected', () => {
    const store = TestBed.inject(ExpenseStore);
    const fixture = TestBed.createComponent(App);
    store.savedDays.set({
      [store.todayDate]: [{ amount: 25_001, description: 'Spending', category: 'essential' }],
    });
    fixture.detectChanges();

    const select = fixture.nativeElement.querySelector('.theme-picker select') as HTMLSelectElement;
    select.value = 'auto';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(fixture.nativeElement.getAttribute('data-theme')).toBe('blue');

    store.savedDays.set({
      [store.todayDate]: [{ amount: 75_001, description: 'Spending', category: 'essential' }],
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.getAttribute('data-theme')).toBe('pink');
    expect(localStorage.getItem('pocket-ledger-theme')).toBe('auto');
  });

  it('shows whether the saved Drive folder has an active sign-in', () => {
    const drive = TestBed.inject(GoogleDriveSyncService);
    drive.folderId.set('folder-id');
    drive.folderName.set('Pocket Ledger');

    const fixture = TestBed.createComponent(DailyEntryPage);
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;

    expect(compiled.querySelector('.drive-status')?.textContent).toContain('Sign-in required');
    expect(compiled.querySelector('.drive-session-note')?.textContent).toContain(
      'Google sign-in is temporary',
    );
    expect(compiled.querySelector('.drive-button')?.textContent).toContain('Sign in & sync');

    drive.connected.set(true);
    fixture.detectChanges();

    expect(compiled.querySelector('.drive-status')?.textContent).toContain('Connected');
    expect(compiled.querySelector('.drive-session-note')).toBeNull();
    expect(compiled.querySelector('.drive-button')?.textContent).toContain('Sync now');

    fixture.destroy();
  });

  it('shows each category share in the monthly glance', () => {
    const store = TestBed.inject(ExpenseStore);
    store.savedDays.set({
      [store.todayDate]: [
        { amount: 200, description: 'Groceries', category: 'essential' },
        { amount: 100, description: 'Internet', category: 'fees' },
      ],
    });

    const fixture = TestBed.createComponent(DailyEntryPage);
    fixture.detectChanges();
    const summaries = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('.category-summary'),
    );

    expect(summaries[0].querySelector('.category-share')?.textContent?.trim()).toBe('67%');
    expect(summaries[2].querySelector('.category-share')?.textContent?.trim()).toBe('33%');
    fixture.destroy();
  });

  it('expands a category bar to show only matching expenses for the selected month', () => {
    const store = TestBed.inject(ExpenseStore);
    store.savedDays.set({
      [store.todayDate]: [
        { amount: 75, description: 'Birthday gift', category: 'one-off' },
        { amount: 250, description: 'Groceries', category: 'essential' },
      ],
      '2020-01-01': [{ amount: 30, description: 'Old gift', category: 'one-off' }],
    });

    const fixture = TestBed.createComponent(DailyEntryPage);
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    const oneOffToggle = compiled.querySelector(
      'button[aria-controls="category-details-one-off"]',
    ) as HTMLButtonElement;

    oneOffToggle.click();
    fixture.detectChanges();

    const details = compiled.querySelector('#category-details-one-off') as HTMLElement;
    expect(oneOffToggle.getAttribute('aria-expanded')).toBe('true');
    expect(details.hidden).toBe(false);
    expect(details.textContent).toContain('Birthday gift');
    expect(details.textContent).not.toContain('Groceries');
    expect(details.textContent).not.toContain('Old gift');

    oneOffToggle.click();
    fixture.detectChanges();
    expect(oneOffToggle.getAttribute('aria-expanded')).toBe('false');
    expect(details.hidden).toBe(true);
    fixture.destroy();
  });

  it('parses expense lines and normalizes category aliases', () => {
    const result = parseExpenseText(
      '200 OnWatch :essential\n45 Coffee :nonessential\n1200 Internet :fees\n75 Gift :oneoff',
    );

    expect(result.issues).toEqual([]);
    expect(result.expenses).toEqual([
      { amount: 200, description: 'OnWatch', category: 'essential' },
      { amount: 45, description: 'Coffee', category: 'non-essential' },
      { amount: 1200, description: 'Internet', category: 'fees' },
      { amount: 75, description: 'Gift', category: 'one-off' },
    ]);
  });

  it('reports malformed lines without dropping valid line items', () => {
    const result = parseExpenseText('200 Groceries :essential\nnot an expense\n-5 Refund :fees');

    expect(result.expenses).toEqual([
      { amount: 200, description: 'Groceries', category: 'essential' },
    ]);
    expect(result.issues.map((issue) => issue.line)).toEqual([2, 3]);
  });

  it('suggests a category for partial names and common spelling mistakes', () => {
    const result = parseExpenseText('200 Groceries :essentail\n45 Coffee :non');

    expect(result.issues.map((issue) => issue.suggestedCategory)).toEqual([
      'essential',
      'non-essential',
    ]);
  });

  it('applies a category suggestion to only the selected expense line', () => {
    const store = TestBed.inject(ExpenseStore);
    store.draft.set('200 Groceries :essentail\n45 Coffee :fees');
    store.applyCategorySuggestion(1, 'essential');

    expect(store.parsed().issues).toEqual([]);
    expect(store.parsed().expenses).toEqual([
      { amount: 200, description: 'Groceries', category: 'essential' },
      { amount: 45, description: 'Coffee', category: 'fees' },
    ]);
  });

  it('saves the parsed day and updates the month and year-to-date totals', async () => {
    const store = TestBed.inject(ExpenseStore);
    store.draft.set('200 Groceries :essential\n45 Coffee :non-essential');
    await store.saveDay();

    expect(store.monthTotal()).toBe(245);
    expect(store.yearToDateTotal()).toBe(245);
    expect(store.categoryTotals().essential).toBe(200);
    expect(
      store.yearToDateMonths().find((month) => month.key === store.todayDate.slice(0, 7))?.total,
    ).toBe(245);
    expect(localStorage.getItem('pocket-ledger-expenses')).toContain('Groceries');
  });

  it('keeps the newest version of each day when merging devices', () => {
    const merged = mergeExpenseSnapshots(
      {
        days: {
          '2026-01-01': [{ amount: 10, description: 'Old local', category: 'essential' }],
          '2026-01-02': [{ amount: 20, description: 'Local only', category: 'fees' }],
        },
        updatedAt: {
          '2026-01-01': '2026-01-01T10:00:00.000Z',
          '2026-01-02': '2026-01-02T10:00:00.000Z',
        },
      },
      {
        days: {
          '2026-01-01': [{ amount: 15, description: 'New cloud', category: 'essential' }],
          '2026-01-03': [{ amount: 30, description: 'Cloud only', category: 'one-off' }],
        },
        updatedAt: {
          '2026-01-01': '2026-01-01T11:00:00.000Z',
          '2026-01-03': '2026-01-03T10:00:00.000Z',
        },
      },
    );

    expect(merged.days['2026-01-01'][0].description).toBe('New cloud');
    expect(merged.days['2026-01-02'][0].description).toBe('Local only');
    expect(merged.days['2026-01-03'][0].description).toBe('Cloud only');
  });

  it('partitions expense snapshots by month and preserves each day timestamp', () => {
    const partitions = partitionExpenseSnapshot({
      days: {
        '2026-01-31': [{ amount: 10, description: 'January', category: 'essential' }],
        '2026-02-01': [{ amount: 20, description: 'February', category: 'fees' }],
      },
      updatedAt: {
        '2026-01-31': '2026-01-31T10:00:00.000Z',
        '2026-02-01': '2026-02-01T10:00:00.000Z',
      },
    });

    expect(Object.keys(partitions).sort()).toEqual(['2026-01', '2026-02']);
    expect(partitions['2026-01'].days['2026-01-31'][0].description).toBe('January');
    expect(partitions['2026-01'].updatedAt['2026-01-31']).toBe('2026-01-31T10:00:00.000Z');
    expect(partitions['2026-02'].days['2026-02-01'][0].description).toBe('February');
  });

  it('migrates the legacy Drive backup into month files and leaves it unchanged', async () => {
    const drive = TestBed.inject(GoogleDriveSyncService);
    drive.folderId.set('folder-id');
    Object.defineProperty(drive, 'accessToken', { value: 'test-token', writable: true });
    Object.defineProperty(drive, 'tokenExpiresAt', {
      value: Date.now() + 60_000,
      writable: true,
    });

    const legacyBackup = {
      version: 1,
      days: {
        '2026-03-04': {
          expenses: [{ amount: 25, description: 'Lunch', category: 'essential' }],
          updatedAt: '2026-03-04T10:00:00.000Z',
        },
      },
    };
    const uploadedFiles = new Map<string, { name: string; value: unknown }>();
    let uploadCount = 0;
    let legacyListReads = 0;
    const patchedFileIds: string[] = [];
    const jsonResponse = (value: unknown) =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';

      if (url.pathname === '/drive/v3/files' && method === 'GET') {
        const query = url.searchParams.get('q') ?? '';
        const files = [...uploadedFiles.entries()].map(([id, file]) => ({
          id,
          name: file.name,
          modifiedTime: '2026-03-04T10:00:00.000Z',
        }));
        if (query.includes("name='pocket-ledger-index.json'")) {
          return jsonResponse({
            files: files.filter((file) => file.name === 'pocket-ledger-index.json'),
          });
        }
        if (query.includes("name contains 'pocket-ledger-data-'")) {
          return jsonResponse({
            files: files.filter((file) => /^pocket-ledger-data-\d{4}-\d{2}\.json$/.test(file.name)),
          });
        }
        if (query.includes("name='pocket-ledger-data.json'")) {
          legacyListReads++;
          return jsonResponse({
            files: [{ id: 'legacy-file', name: 'pocket-ledger-data.json' }],
          });
        }
        throw new Error(`Unexpected Drive file query: ${query}`);
      }

      if (url.pathname.endsWith('/legacy-file') && url.searchParams.has('alt')) {
        return jsonResponse(legacyBackup);
      }

      const fileId = url.pathname.split('/').pop() ?? '';
      if (url.searchParams.has('alt')) {
        const file = uploadedFiles.get(fileId);
        if (!file) throw new Error(`Unexpected Drive file download: ${fileId}`);
        return jsonResponse(file.value);
      }

      if (method === 'POST') {
        const requestBody = init?.body;
        if (!(requestBody instanceof Blob)) throw new Error('Expected multipart Drive upload.');
        const body = await requestBody.text();
        const payloadHeader = 'Content-Type: application/json\r\n\r\n';
        const payloadStart = body.indexOf(payloadHeader) + payloadHeader.length;
        const payloadEnd = body.indexOf('\r\n--', payloadStart);
        const value: unknown = JSON.parse(body.slice(payloadStart, payloadEnd));
        const month =
          value && typeof value === 'object' && 'month' in value && typeof value.month === 'string'
            ? value.month
            : null;
        const id = `uploaded-${++uploadCount}`;
        uploadedFiles.set(id, {
          name: month ? `pocket-ledger-data-${month}.json` : 'pocket-ledger-index.json',
          value,
        });
        return jsonResponse({ id });
      }

      if (method === 'PATCH') {
        patchedFileIds.push(fileId);
        return jsonResponse({});
      }

      throw new Error(`Unexpected Drive request: ${method} ${url}`);
    });

    try {
      const local = { days: {}, updatedAt: {} };
      const migrated = await drive.sync(local);
      expect(migrated?.days['2026-03-04'][0].description).toBe('Lunch');

      const monthFile = [...uploadedFiles.entries()].find(([, file]) =>
        file.name.startsWith('pocket-ledger-data-'),
      );
      expect(monthFile?.[1].value).toEqual({
        version: 2,
        month: '2026-03',
        days: legacyBackup.days,
      });

      const indexFile = [...uploadedFiles.values()].find(
        (file) => file.name === 'pocket-ledger-index.json',
      );
      expect(indexFile?.value).toEqual({
        version: 2,
        files: { '2026-03': monthFile?.[0] },
        legacyImported: true,
      });
      expect(patchedFileIds).not.toContain('legacy-file');

      await drive.sync(local);
      expect(legacyListReads).toBe(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
