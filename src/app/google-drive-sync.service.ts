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

interface DriveMonthBackup {
  version: 2;
  month: string;
  days: Record<string, DriveDay>;
}

interface DriveIndex {
  version: 2;
  files: Record<string, string>;
  legacyImported: boolean;
}

interface DriveFile {
  id: string;
  name: string;
  modifiedTime?: string;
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
const DRIVE_INDEX_FILE_NAME = 'pocket-ledger-index.json';
const DRIVE_MONTH_FILE_PREFIX = 'pocket-ledger-data-';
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

export function partitionExpenseSnapshot(
  snapshot: ExpenseSnapshot,
): Record<string, ExpenseSnapshot> {
  const partitions: Record<string, ExpenseSnapshot> = {};

  for (const [date, expenses] of Object.entries(snapshot.days)) {
    const month = date.slice(0, 7);
    const partition = (partitions[month] ??= { days: {}, updatedAt: {} });
    partition.days[date] = expenses;
    partition.updatedAt[date] = snapshot.updatedAt[date] ?? '';
  }

  return partitions;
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

    return this.syncSnapshot(token, folderId, local);
  }

  async autoSync(local: ExpenseSnapshot): Promise<ExpenseSnapshot | null> {
    if (!this.canAutoSync) return null;
    const token = this.accessToken;
    const folderId = this.folderId();
    if (!token || !folderId) return null;

    return this.syncSnapshot(token, folderId, local);
  }

  private async syncSnapshot(
    token: string,
    folderId: string,
    local: ExpenseSnapshot,
  ): Promise<ExpenseSnapshot> {
    const indexFile = await this.findFile(token, folderId, DRIVE_INDEX_FILE_NAME);
    const index = indexFile
      ? this.fromDriveIndex(await this.downloadJson(token, indexFile.id))
      : null;
    const listedMonthFiles = await this.findMonthFiles(token, folderId);
    const monthFiles = new Map<string, DriveFile>();

    for (const [month, fileId] of Object.entries(index?.files ?? {})) {
      const candidates = listedMonthFiles.get(month);
      const indexedFile = candidates?.find((file) => file.id === fileId);
      if (!indexedFile) {
        throw new Error(
          `Google Drive is missing the backup file for ${month}. No data was changed.`,
        );
      }
      monthFiles.set(month, indexedFile);
    }

    let remote: ExpenseSnapshot = { days: {}, updatedAt: {} };
    const shardSnapshots = new Map<string, ExpenseSnapshot>();
    for (const [month, candidates] of listedMonthFiles) {
      const indexedFile = monthFiles.get(month);
      const file = indexedFile ?? candidates[0];
      if (!file) continue;
      monthFiles.set(month, file);

      let shard: ExpenseSnapshot = { days: {}, updatedAt: {} };
      for (const candidate of candidates) {
        const candidateShard = this.fromDriveMonthBackup(
          await this.downloadJson(token, candidate.id),
          month,
        );
        shard = mergeExpenseSnapshots(shard, candidateShard);
      }
      shardSnapshots.set(month, shard);
      remote = mergeExpenseSnapshots(remote, shard);
    }

    if (!index?.legacyImported) {
      const legacyFile = await this.findFile(token, folderId, DRIVE_FILE_NAME);
      if (legacyFile) {
        remote = mergeExpenseSnapshots(remote, await this.downloadBackup(token, legacyFile.id));
      }
    }

    const merged = mergeExpenseSnapshots(local, remote);
    const partitions = partitionExpenseSnapshot(merged);
    const changedShards: Array<{ month: string; fileId: string; snapshot: ExpenseSnapshot }> = [];
    for (const [month, partition] of Object.entries(partitions)) {
      const currentShard = shardSnapshots.get(month) ?? { days: {}, updatedAt: {} };
      if (this.snapshotsEqual(currentShard, partition)) continue;

      const file = monthFiles.get(month);
      const backup = this.toDriveMonthBackup(month, partition);
      if (file) {
        await this.updateJsonFile(token, file.id, backup);
        changedShards.push({ month, fileId: file.id, snapshot: partition });
      } else {
        const id = await this.createJsonFile(
          token,
          folderId,
          `${DRIVE_MONTH_FILE_PREFIX}${month}.json`,
          backup,
        );
        monthFiles.set(month, {
          id,
          name: `${DRIVE_MONTH_FILE_PREFIX}${month}.json`,
        });
        changedShards.push({ month, fileId: id, snapshot: partition });
      }
    }

    if (!index?.legacyImported) {
      for (const { month, fileId, snapshot } of changedShards) {
        const verified = this.fromDriveMonthBackup(await this.downloadJson(token, fileId), month);
        if (!this.snapshotsEqual(snapshot, verified)) {
          throw new Error(
            `The Google Drive backup for ${month} could not be verified. The legacy backup was kept unchanged.`,
          );
        }
      }
    }

    const nextIndex: DriveIndex = {
      version: 2,
      files: Object.fromEntries(
        [...monthFiles.entries()]
          .sort(([monthA], [monthB]) => monthA.localeCompare(monthB))
          .map(([month, file]) => [month, file.id]),
      ),
      legacyImported: true,
    };
    if (!index || !this.indexesEqual(index, nextIndex)) {
      if (indexFile) {
        await this.updateJsonFile(token, indexFile.id, nextIndex);
      } else {
        await this.createJsonFile(token, folderId, DRIVE_INDEX_FILE_NAME, nextIndex);
      }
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

  private async findFile(token: string, folderId: string, name: string): Promise<DriveFile | null> {
    const files = await this.listFiles(token, folderId, `name='${name}'`);
    return files[0] ?? null;
  }

  private async findMonthFiles(token: string, folderId: string): Promise<Map<string, DriveFile[]>> {
    const files = await this.listFiles(
      token,
      folderId,
      `name contains '${DRIVE_MONTH_FILE_PREFIX}'`,
    );
    const monthFiles = new Map<string, DriveFile[]>();
    for (const file of files) {
      const month = file.name.match(/^pocket-ledger-data-(\d{4}-\d{2})\.json$/)?.[1];
      if (!month || !this.isMonth(month)) continue;
      const monthFilesForKey = monthFiles.get(month) ?? [];
      monthFilesForKey.push(file);
      monthFiles.set(month, monthFilesForKey);
    }
    return monthFiles;
  }

  private async listFiles(
    token: string,
    folderId: string,
    nameFilter: string,
  ): Promise<DriveFile[]> {
    const query = `'${folderId}' in parents and ${nameFilter} and trashed=false`;
    const url = new URL('https://www.googleapis.com/drive/v3/files');
    url.searchParams.set('q', query);
    url.searchParams.set('fields', 'nextPageToken,files(id,name,modifiedTime)');
    url.searchParams.set('orderBy', 'modifiedTime desc');
    url.searchParams.set('pageSize', '1000');

    const files: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      if (pageToken) url.searchParams.set('pageToken', pageToken);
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

      for (const entry of result.files) {
        if (
          !entry ||
          typeof entry !== 'object' ||
          !('id' in entry) ||
          typeof entry.id !== 'string' ||
          !('name' in entry) ||
          typeof entry.name !== 'string'
        ) {
          throw new Error('Google Drive returned an invalid file listing.');
        }
        files.push({
          id: entry.id,
          name: entry.name,
          modifiedTime:
            'modifiedTime' in entry && typeof entry.modifiedTime === 'string'
              ? entry.modifiedTime
              : undefined,
        });
      }

      if ('nextPageToken' in result) {
        if (typeof result.nextPageToken !== 'string') {
          throw new Error('Google Drive returned an invalid file listing.');
        }
        pageToken = result.nextPageToken;
      } else {
        pageToken = undefined;
      }
    } while (pageToken);

    return files;
  }

  private async downloadBackup(token: string, fileId: string): Promise<ExpenseSnapshot> {
    return this.fromDriveBackup(await this.downloadJson(token, fileId));
  }

  private async downloadJson(token: string, fileId: string): Promise<unknown> {
    const response = await this.driveRequest(
      token,
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    );
    return response.json();
  }

  private async createJsonFile(
    token: string,
    folderId: string,
    name: string,
    value: DriveIndex | DriveMonthBackup,
  ): Promise<string> {
    const boundary = `ledger_${crypto.randomUUID().replaceAll('-', '')}`;
    const metadata = JSON.stringify({
      name,
      mimeType: 'application/json',
      parents: [folderId],
    });
    const body = new Blob(
      [
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`,
        `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(value)}\r\n`,
        `--${boundary}--`,
      ],
      { type: `multipart/related; boundary=${boundary}` },
    );
    const response = await this.driveRequest(
      token,
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      {
        method: 'POST',
        body,
      },
    );
    const created: unknown = await response.json();
    if (
      !created ||
      typeof created !== 'object' ||
      !('id' in created) ||
      typeof created.id !== 'string'
    ) {
      throw new Error('Google Drive did not return an ID for the new backup file.');
    }
    return created.id;
  }

  private async updateJsonFile(
    token: string,
    fileId: string,
    value: DriveIndex | DriveMonthBackup,
  ): Promise<void> {
    await this.driveRequest(
      token,
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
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

  private fromDriveMonthBackup(value: unknown, month: string): ExpenseSnapshot {
    if (
      !value ||
      typeof value !== 'object' ||
      !('version' in value) ||
      value.version !== 2 ||
      !('month' in value) ||
      value.month !== month ||
      !('days' in value) ||
      !value.days ||
      typeof value.days !== 'object' ||
      Array.isArray(value.days)
    ) {
      throw new Error(`The Google Drive backup for ${month} has an invalid format.`);
    }

    const snapshot: ExpenseSnapshot = { days: {}, updatedAt: {} };
    for (const [date, entry] of Object.entries(value.days)) {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        date.slice(0, 7) !== month ||
        !entry ||
        typeof entry !== 'object'
      ) {
        throw new Error(`The Google Drive backup for ${month} has an invalid format.`);
      }
      const day = entry as { expenses?: unknown; updatedAt?: unknown };
      if (
        !Array.isArray(day.expenses) ||
        typeof day.updatedAt !== 'string' ||
        day.expenses.some((expense) => !this.isExpense(expense))
      ) {
        throw new Error(`The Google Drive backup for ${month} has an invalid format.`);
      }
      snapshot.days[date] = day.expenses;
      snapshot.updatedAt[date] = day.updatedAt;
    }
    return snapshot;
  }

  private fromDriveIndex(value: unknown): DriveIndex {
    if (
      !value ||
      typeof value !== 'object' ||
      !('version' in value) ||
      value.version !== 2 ||
      !('files' in value) ||
      !value.files ||
      typeof value.files !== 'object' ||
      Array.isArray(value.files) ||
      !Object.entries(value.files).every(
        ([month, fileId]) => this.isMonth(month) && typeof fileId === 'string' && !!fileId,
      ) ||
      !('legacyImported' in value) ||
      typeof value.legacyImported !== 'boolean'
    ) {
      throw new Error('The Google Drive backup index has an invalid format.');
    }
    const files: Record<string, string> = {};
    for (const [month, fileId] of Object.entries(value.files)) {
      if (!this.isMonth(month) || typeof fileId !== 'string' || !fileId) {
        throw new Error('The Google Drive backup index has an invalid format.');
      }
      files[month] = fileId;
    }
    return {
      version: 2,
      files,
      legacyImported: value.legacyImported,
    };
  }

  private toDriveMonthBackup(month: string, snapshot: ExpenseSnapshot): DriveMonthBackup {
    const days: Record<string, DriveDay> = {};
    for (const [date, expenses] of Object.entries(snapshot.days)) {
      days[date] = { expenses, updatedAt: snapshot.updatedAt[date] ?? '' };
    }
    return { version: 2, month, days };
  }

  private snapshotsEqual(left: ExpenseSnapshot, right: ExpenseSnapshot): boolean {
    const serialize = (snapshot: ExpenseSnapshot) =>
      Object.keys(snapshot.days)
        .sort()
        .map((date) => [date, snapshot.days[date], snapshot.updatedAt[date] ?? '']);
    return JSON.stringify(serialize(left)) === JSON.stringify(serialize(right));
  }

  private indexesEqual(left: DriveIndex, right: DriveIndex): boolean {
    const serializeFiles = (files: Record<string, string>) =>
      Object.entries(files).sort(([monthA], [monthB]) => monthA.localeCompare(monthB));
    return (
      left.legacyImported === right.legacyImported &&
      JSON.stringify(serializeFiles(left.files)) === JSON.stringify(serializeFiles(right.files))
    );
  }

  private isMonth(value: string): boolean {
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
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
