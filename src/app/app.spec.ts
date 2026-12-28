import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { App } from './app';
import { ExpenseStore, parseExpenseText } from './expense-store';
import { mergeExpenseSnapshots, GoogleDriveSyncService } from './google-drive-sync.service';
import { DailyEntryPage } from './daily-entry-page';
import { routes } from './app.routes';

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
});
