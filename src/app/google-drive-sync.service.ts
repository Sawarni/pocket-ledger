import { Injectable, signal } from '@angular/core';
import { GOOGLE_DRIVE_CONFIG } from './google-drive.config';

export type ExpenseCategory = 'essential' | 'non-essential' | 'fees' | 'one-off';

export interface Expense {
  amount: number;
  description: string;
  category: ExpenseCategory;
}

export interface ExpenseSnapshot {
  days: Record<string, Expense[]>;
  updatedAt: Record<string, string>;
}

interface DriveDay {
  expenses: Expense[];
  updatedAt: string;
}

interface DriveBackup {
  version: 1;
  days: Record<string, DriveDay>;
}

interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface GooglePickerDocument {
  id: string;
  name?: string;
}

interface GooglePickerView {
  setIncludeFolders(include: boolean): GooglePickerView;
  setSelectFolderEnabled(enabled: boolean): GooglePickerView;
}

interface GooglePicker {
  setVisible(visible: boolean): void;
}

interface GooglePickerBuilder {
  setAppId(appId: string): GooglePickerBuilder;
  setOAuthToken(token: string): GooglePickerBuilder;
  setDeveloperKey(key: string): GooglePickerBuilder;
  addView(view: GooglePickerView): GooglePickerBuilder;
  setCallback(
    callback: (data: { action?: string; docs?: GooglePickerDocument[] }) => void,
  ): GooglePickerBuilder;
  setOrigin(origin: string): GooglePickerBuilder;
  build(): GooglePicker;
}

interface GoogleWindow extends Window {
  google?: {
    accounts: {
      oauth2: {
        initTokenClient(config: {
          client_id: string;
          scope: string;
          callback: (response: GoogleTokenResponse) => void;
          error_callback: (error: { message?: string }) => void;
        }): { requestAccessToken(options?: { prompt?: string }): void };
      };
    };
    picker: {
      Action: { PICKED: string; CANCEL: string };
      ViewId: { FOLDERS: string };
      DocsView: new (viewId: string) => GooglePickerView;
      PickerBuilder: new () => GooglePickerBuilder;
    };
  };
  gapi?: { load(api: string, callback: () => void): void };
}

const DRIVE_FILE_NAME = 'pocket-ledger-data.json';
const FOLDER_ID_KEY = 'pocket-ledger-drive-folder-id';
const FOLDER_NAME_KEY = 'pocket-ledger-drive-folder-name';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

export function mergeExpenseSnapshots(
  local: ExpenseSnapshot,
  remote: ExpenseSnapshot,
): ExpenseSnapshot {
  const days: Record<string, Expense[]> = {};
  const updatedAt: Record<string, string> = {};

  for (const date of new Set([...Object.keys(local.days), ...Object.keys(remote.days)])) {
    const localDate = local.updatedAt[date] ?? '';
    const remoteDate = remote.updatedAt[date] ?? '';
    const useRemote = !local.days[date] || (!!remote.days[date] && remoteDate > localDate);
    days[date] = useRemote ? remote.days[date] : local.days[date];
    updatedAt[date] = useRemote ? remoteDate : localDate;
  }

  return { days, updatedAt };
}

@Injectable({ providedIn: 'root' })
export class GoogleDriveSyncService {
  readonly storageError = signal<string | null>(null);
  readonly folderId = signal<string | null>(this.readFolderId());
  readonly folderName = signal<string | null>(this.readFolderName());
  readonly connected = signal(false);

  private accessToken: string | null = null;
  private tokenExpiresAt = 0;
  private tokenExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private scriptsReady: Promise<void> | null = null;
  private pickerReady: Promise<void> | null = null;

  get canAutoSync(): boolean {
    return (
      !!this.folderId() &&
      this.connected() &&
      !!this.accessToken &&
      Date.now() < this.tokenExpiresAt
    );
  }

  async sync(local: ExpenseSnapshot, changeFolder = false): Promise<ExpenseSnapshot | null> {
    this.validateConfiguration();
    const token = await this.getAccessToken();
    if (changeFolder || !this.folderId()) {
      const selectedFolder = await this.chooseFolder(token);
      if (!selectedFolder) return null;
      this.saveFolder(selectedFolder);
    }

    const folderId = this.folderId();
    if (!folderId) throw new Error('Choose a Google Drive folder before syncing.');

    const file = await this.findBackupFile(token, folderId);
    const remote = file ? await this.downloadBackup(token, file.id) : { days: {}, updatedAt: {} };
    const merged = mergeExpenseSnapshots(local, remote);
    const backup = this.toDriveBackup(merged);

    if (file) {
      await this.updateBackupFile(token, file.id, backup);
    } else {
      await this.createBackupFile(token, folderId, backup);
    }

    return merged;
  }

  async autoSync(local: ExpenseSnapshot): Promise<ExpenseSnapshot | null> {
    if (!this.canAutoSync) return null;
    const token = this.accessToken;
    const folderId = this.folderId();
    if (!token || !folderId) return null;

    const file = await this.findBackupFile(token, folderId);
    const remote = file ? await this.downloadBackup(token, file.id) : { days: {}, updatedAt: {} };
    const merged = mergeExpenseSnapshots(local, remote);
    const backup = this.toDriveBackup(merged);

    if (file) {
      await this.updateBackupFile(token, file.id, backup);
    } else {
      await this.createBackupFile(token, folderId, backup);
    }

    return merged;
  }

  private validateConfiguration(): void {
    if (
      !GOOGLE_DRIVE_CONFIG.clientId ||
      !GOOGLE_DRIVE_CONFIG.apiKey ||
      !GOOGLE_DRIVE_CONFIG.appId
    ) {
      throw new Error(
        'Google Drive sync needs a client ID, API key, and project number. Add them to src/app/google-drive.config.ts first.',
      );
    }
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiresAt) return this.accessToken;

    await this.loadGoogleScripts();
    const google = (window as GoogleWindow).google;
    if (!google)
      throw new Error('Google sign-in did not load. Check your connection and try again.');

    return new Promise((resolve, reject) => {
      const client = google.accounts.oauth2.initTokenClient({
        client_id: GOOGLE_DRIVE_CONFIG.clientId,
        scope: DRIVE_SCOPE,
        callback: (response) => {
          if (response.error || !response.access_token) {
            reject(
              new Error(
                response.error_description ||
                  response.error ||
                  'Google sign-in did not return an access token.',
              ),
            );
            return;
          }

          this.accessToken = response.access_token;
          const expiresIn = Math.max((response.expires_in ?? 3600) - 60, 0);
          this.tokenExpiresAt = Date.now() + expiresIn * 1000;
          this.connected.set(true);
          if (this.tokenExpiryTimer) clearTimeout(this.tokenExpiryTimer);
          this.tokenExpiryTimer = setTimeout(() => this.clearAccessToken(), expiresIn * 1000);
          resolve(response.access_token);
        },
        error_callback: (error) => reject(new Error(error.message || 'Google sign-in failed.')),
      });

      client.requestAccessToken({ prompt: '' });
    });
  }

  private async chooseFolder(token: string): Promise<{ id: string; name: string } | null> {
    await this.loadGoogleScripts();
    await this.loadPicker();

    const google = (window as GoogleWindow).google;
    if (!google)
      throw new Error('Google Drive Picker did not load. Check your connection and try again.');

    return new Promise((resolve) => {
      const folderView = new google.picker.DocsView(google.picker.ViewId.FOLDERS)
        .setIncludeFolders(true)
        .setSelectFolderEnabled(true);
      const picker = new google.picker.PickerBuilder()
        .setAppId(GOOGLE_DRIVE_CONFIG.appId)
        .setOAuthToken(token)
        .setDeveloperKey(GOOGLE_DRIVE_CONFIG.apiKey)
        .addView(folderView)
        .setOrigin(window.location.origin)
        .setCallback((data) => {
          if (data.action === google.picker.Action.CANCEL) {
            resolve(null);
          } else if (data.action === google.picker.Action.PICKED && data.docs?.[0]?.id) {
            resolve({
              id: data.docs[0].id,
              name: data.docs[0].name || 'Selected Google Drive folder',
            });
          }
        })
        .build();

      picker.setVisible(true);
    });
  }

  private async loadGoogleScripts(): Promise<void> {
    if (!this.scriptsReady) {
      this.scriptsReady = Promise.all([
        this.loadScript('google-identity-services', 'https://accounts.google.com/gsi/client'),
        this.loadScript('google-api-client', 'https://apis.google.com/js/api.js'),
      ]).then(() => undefined);
    }
    await this.scriptsReady;
  }

  private loadScript(id: string, source: string): Promise<void> {
    const existing = document.getElementById(id) as HTMLScriptElement | null;
    if (existing?.dataset['loaded'] === 'true') return Promise.resolve();

    return new Promise((resolve, reject) => {
      const script = existing ?? document.createElement('script');
      script.id = id;
      script.src = source;
      script.async = true;
      script.defer = true;
      script.addEventListener(
        'load',
        () => {
          script.dataset['loaded'] = 'true';
          resolve();
        },
        { once: true },
      );
      script.addEventListener('error', () => reject(new Error(`Could not load ${source}.`)), {
        once: true,
      });
      if (!existing) document.head.appendChild(script);
    });
  }

  private async loadPicker(): Promise<void> {
    if (!this.pickerReady) {
      this.pickerReady = new Promise((resolve, reject) => {
        const gapi = (window as GoogleWindow).gapi;
        if (!gapi) {
          reject(new Error('Google API client did not load. Check your connection and try again.'));
          return;
        }
        gapi.load('picker', resolve);
      });
    }
    await this.pickerReady;
  }

  private saveFolder(folder: { id: string; name: string }): void {
    localStorage.setItem(FOLDER_ID_KEY, folder.id);
    localStorage.setItem(FOLDER_NAME_KEY, folder.name);
    this.folderId.set(folder.id);
    this.folderName.set(folder.name);
  }

  private readFolderId(): string | null {
    try {
      return localStorage.getItem(FOLDER_ID_KEY);
    } catch {
      this.storageError.set('The saved Google Drive folder could not be read from this browser.');
      return null;
    }
  }

  private readFolderName(): string | null {
    try {
      return localStorage.getItem(FOLDER_NAME_KEY);
    } catch {
      this.storageError.set(
        'The saved Google Drive folder name could not be read from this browser.',
      );
      return null;
    }
  }

  private async findBackupFile(token: string, folderId: string): Promise<{ id: string } | null> {
    const query = `'${folderId}' in parents and name='${DRIVE_FILE_NAME}' and trashed=false`;
    const url = new URL('https://www.googleapis.com/drive/v3/files');
    url.searchParams.set('q', query);
    url.searchParams.set('fields', 'files(id,name,modifiedTime)');
    url.searchParams.set('orderBy', 'modifiedTime desc');
    url.searchParams.set('pageSize', '10');
    const response = await this.driveRequest(token, url.toString());
    const result: unknown = await response.json();
    if (
      !result ||
      typeof result !== 'object' ||
      !('files' in result) ||
      !Array.isArray(result.files)
    ) {
      throw new Error('Google Drive returned an invalid file listing.');
    }
    const first = result.files[0];
    return first && typeof first === 'object' && 'id' in first && typeof first.id === 'string'
      ? { id: first.id }
      : null;
  }

  private async downloadBackup(token: string, fileId: string): Promise<ExpenseSnapshot> {
    const response = await this.driveRequest(
      token,
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    );
    const value: unknown = await response.json();
    return this.fromDriveBackup(value);
  }

  private async createBackupFile(
    token: string,
    folderId: string,
    backup: DriveBackup,
  ): Promise<void> {
    const boundary = `ledger_${crypto.randomUUID().replaceAll('-', '')}`;
    const metadata = JSON.stringify({
      name: DRIVE_FILE_NAME,
      mimeType: 'application/json',
      parents: [folderId],
    });
    const body = new Blob(
      [
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`,
        `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(backup)}\r\n`,
        `--${boundary}--`,
      ],
      { type: `multipart/related; boundary=${boundary}` },
    );
    await this.driveRequest(
      token,
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart',
      {
        method: 'POST',
        body,
      },
    );
  }

  private async updateBackupFile(
    token: string,
    fileId: string,
    backup: DriveBackup,
  ): Promise<void> {
    await this.driveRequest(
      token,
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(backup),
      },
    );
  }

  private async driveRequest(
    token: string,
    url: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const response = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...init.headers,
      },
    });
    if (!response.ok) {
      if (response.status === 401) this.clearAccessToken();
      const detail = await response.text();
      throw new Error(
        `Google Drive sync failed (${response.status}): ${detail || response.statusText}`,
      );
    }
    return response;
  }

  private clearAccessToken(): void {
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.connected.set(false);
    if (this.tokenExpiryTimer) clearTimeout(this.tokenExpiryTimer);
    this.tokenExpiryTimer = null;
  }

  private fromDriveBackup(value: unknown): ExpenseSnapshot {
    if (
      !value ||
      typeof value !== 'object' ||
      !('version' in value) ||
      value.version !== 1 ||
      !('days' in value)
    ) {
      throw new Error('The selected Drive file is not a Pocket Ledger backup.');
    }
    if (!value.days || typeof value.days !== 'object' || Array.isArray(value.days)) {
      throw new Error('The selected Drive backup has an invalid format.');
    }

    const snapshot: ExpenseSnapshot = { days: {}, updatedAt: {} };
    for (const [date, entry] of Object.entries(value.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !entry || typeof entry !== 'object') {
        throw new Error('The selected Drive backup has an invalid format.');
      }
      const day = entry as { expenses?: unknown; updatedAt?: unknown };
      if (
        !Array.isArray(day.expenses) ||
        typeof day.updatedAt !== 'string' ||
        day.expenses.some((expense) => !this.isExpense(expense))
      ) {
        throw new Error('The selected Drive backup has an invalid format.');
      }
      snapshot.days[date] = day.expenses;
      snapshot.updatedAt[date] = day.updatedAt;
    }
    return snapshot;
  }

  private toDriveBackup(snapshot: ExpenseSnapshot): DriveBackup {
    const days: Record<string, DriveDay> = {};
    for (const [date, expenses] of Object.entries(snapshot.days)) {
      days[date] = { expenses, updatedAt: snapshot.updatedAt[date] ?? '' };
    }
    return { version: 1, days };
  }

  private isExpense(value: unknown): value is Expense {
    if (!value || typeof value !== 'object') return false;
    const expense = value as { amount?: unknown; description?: unknown; category?: unknown };
    return (
      typeof expense.amount === 'number' &&
      Number.isFinite(expense.amount) &&
      expense.amount > 0 &&
      typeof expense.description === 'string' &&
      !!expense.description.trim() &&
      typeof expense.category === 'string' &&
      ['essential', 'non-essential', 'fees', 'one-off'].includes(expense.category)
    );
  }
}
