import {
  Plugin,
  Notice,
  requestUrl,
  RequestUrlParam,
  TFile,
  normalizePath,
} from 'obsidian';
import {
  SynoSyncSettings,
  DEFAULT_SETTINGS,
  LocalFileItem,
  SyncIndex,
  RemoteFileItem,
} from './types';
import { SynologySyncSettingTab } from './settings/settings-tab';
import { QuickConnectResolver, ServRequestItem } from './syno/qc-resolver';
import {
  SynologyApiClient,
  HttpRequester,
  isSessionExpiredError,
} from './syno/api-client';
import {
  computeDiff,
  isIgnored,
  isSuspiciousMassLocalDeletion,
  normalizeRemoteScope,
  resolveSyncIndexForScope,
  shouldResetLegacyIndex,
} from './sync/diff-engine';
import { SyncManager, VaultAdapter } from './sync/sync-manager';
import { msg } from './i18n';

interface PersistedPluginData {
  settings?: Partial<SynoSyncSettings>;
  syncIndex?: SyncIndex;
  syncIndexScope?: string;
}

export default class SynologySyncPlugin extends Plugin {
  settings: SynoSyncSettings = this.cloneDefaultSettings();
  syncIndex: SyncIndex = {};
  private syncIndexScope: string = '';
  private statusBarEl!: HTMLElement;
  private isSyncing: boolean = false;
  private syncIntervalId: number | null = null;
  private activeClient: SynologyApiClient | null = null;

  private cloneDefaultSettings(): SynoSyncSettings {
    return {
      ...DEFAULT_SETTINGS,
      ignorePatterns: [...DEFAULT_SETTINGS.ignorePatterns],
    };
  }

  async onload() {
    await this.loadSettings();

    // 1. Register Setting Tab
    this.addSettingTab(new SynologySyncSettingTab(this.app, this));

    // 2. Register Status Bar Item
    this.statusBarEl = this.addStatusBarItem();
    this.setStatusBar('idle');

    // 3. Register Ribbon Icon
    this.addRibbonIcon('refresh-cw', 'Synology QuickSync', async () => {
      await this.runSync();
    });

    // 4. Register Sync Command
    this.addCommand({
      id: 'sync-now',
      name: 'Sync now',
      callback: async () => {
        await this.runSync();
      },
    });

    // 5. Register Test Connection Command
    this.addCommand({
      id: 'test-connection',
      name: 'Test connection',
      callback: async () => {
        try {
          new Notice(msg('Testing connection to Synology NAS...', '正在测试群晖 NAS 连接...'));
          await this.testConnection();
          new Notice(msg('✓ Successfully connected to Synology NAS!', '✓ 群晖 NAS 连接成功！'));
        } catch (e: unknown) {
          const errMsg = e instanceof Error ? e.message : String(e);
          new Notice(msg(`✗ Connection failed: ${errMsg}`, `✗ 连接失败：${errMsg}`));
        }
      },
    });

    // 6. Auto sync on startup using official onLayoutReady hook
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.autoSyncOnStartup) {
        this.runSync().catch(console.error);
      }
    });

    // 7. Setup periodic interval sync
    this.setupSyncInterval();
  }

  onunload() {
    if (this.syncIntervalId !== null) {
      window.clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
    if (this.activeClient) {
      this.activeClient.logout().catch(console.error);
      this.activeClient = null;
    }
    this.setStatusBar('offline');
  }

  async loadSettings() {
    const rawData = (await this.loadData()) as (PersistedPluginData & Partial<SynoSyncSettings>) | null;
    if (rawData) {
      const rawSettings: Partial<SynoSyncSettings> =
        rawData.settings && typeof rawData.settings === 'object'
          ? rawData.settings
          : rawData;

      this.settings = {
        ...this.cloneDefaultSettings(),
        ...rawSettings,
        ignorePatterns: Array.isArray(rawSettings.ignorePatterns)
          ? [...rawSettings.ignorePatterns]
          : [...DEFAULT_SETTINGS.ignorePatterns],
      };

      if (shouldResetLegacyIndex(rawData.syncIndex, rawData.syncIndexScope)) {
        // Safely migrate pre-1.3.5 installs whose syncIndex lacked scope and may hold corrupted timestamps
        this.syncIndex = {};
        this.syncIndexScope = normalizeRemoteScope(this.settings.remotePath);
        await this.saveData({
          settings: this.settings,
          syncIndex: {},
          syncIndexScope: this.syncIndexScope,
        });
      } else {
        const resolved = resolveSyncIndexForScope(
          rawData.syncIndex,
          rawData.syncIndexScope,
          this.settings.remotePath
        );
        this.syncIndex = resolved.syncIndex;
        this.syncIndexScope = resolved.scope;
      }
    } else {
      this.settings = this.cloneDefaultSettings();
      this.syncIndex = {};
      this.syncIndexScope = normalizeRemoteScope(this.settings.remotePath);
    }
  }

  async saveSettings() {
    const resolved = resolveSyncIndexForScope(
      this.syncIndex,
      this.syncIndexScope,
      this.settings.remotePath
    );
    this.syncIndex = resolved.syncIndex;
    this.syncIndexScope = resolved.scope;

    await this.saveData({
      settings: this.settings,
      syncIndex: this.syncIndex,
      syncIndexScope: resolved.scope,
    });
  }

  isSyncRunning(): boolean {
    return this.isSyncing;
  }

  async resetSyncBaseline(): Promise<boolean> {
    if (this.isSyncing) {
      return false;
    }
    this.syncIndex = {};
    this.syncIndexScope = normalizeRemoteScope(this.settings.remotePath);
    await this.saveSettings();
    return true;
  }

  resetActiveSession() {
    if (this.activeClient) {
      this.activeClient.logout().catch(console.error);
      this.activeClient = null;
    }
  }

  setupSyncInterval() {
    if (this.syncIntervalId !== null) {
      window.clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
    if (this.settings.syncIntervalMinutes > 0) {
      this.syncIntervalId = this.registerInterval(
        window.setInterval(() => {
          this.runSync().catch(console.error);
        }, this.settings.syncIntervalMinutes * 60 * 1000)
      );
    }
  }

  private setStatusBar(
    state: 'idle' | 'syncing' | 'error' | 'offline' | 'partial-error',
    text?: string
  ) {
    if (!this.statusBarEl) return;
    if (state === 'idle') {
      this.statusBarEl.setText(text ? `✓ Syno: ${text}` : '✓ Syno: Idle');
    } else if (state === 'syncing') {
      this.statusBarEl.setText('⏳ Syno: Syncing...');
    } else if (state === 'error') {
      this.statusBarEl.setText('✗ Syno: Error');
    } else if (state === 'partial-error') {
      this.statusBarEl.setText('! Syno: Partial Error');
    } else {
      this.statusBarEl.setText('');
    }
  }

  private parseJsonResponse(res: { text?: string; json?: unknown }): unknown {
    if (typeof res.text === 'string' && res.text.trim()) {
      try {
        return JSON.parse(res.text.trim()) as unknown;
      } catch {
        // Response is binary or plain text (e.g. Markdown note), not JSON
        return undefined;
      }
    }
    try {
      return res.json;
    } catch {
      return undefined;
    }
  }

  private createResolver(): QuickConnectResolver {
    const pingFn = async (url: string, timeoutMs: number = 2000): Promise<boolean> => {
      let timeoutHandle: number | null = null;
      const timeoutPromise = new Promise<boolean>((resolve) => {
        timeoutHandle = window.setTimeout(() => resolve(false), timeoutMs);
      });

      const pingPromise = (async () => {
        try {
          const res = await requestUrl({
            url: `${url}/webapi/entry.cgi?api=SYNO.API.Info&version=1&method=query&query=SYNO.API.Auth`,
            method: 'GET',
            throw: false,
          });
          const data = this.parseJsonResponse(res) as { success?: boolean } | undefined;
          if (data && data.success === true) return true;

          if (res.status === 200 || res.status === 404 || res.status === 302) {
            const fallback = await requestUrl({
              url: `${url}/webapi/auth.cgi?api=SYNO.API.Auth&version=1&method=query`,
              method: 'GET',
              throw: false,
            });
            const fbData = this.parseJsonResponse(fallback) as { success?: boolean } | undefined;
            return Boolean(fbData && fbData.success === true);
          }
          return false;
        } catch {
          return false;
        } finally {
          if (timeoutHandle !== null) {
            window.clearTimeout(timeoutHandle);
          }
        }
      })();
      return Promise.race([pingPromise, timeoutPromise]);
    };

    const qcFetcher = async (url: string, body: ServRequestItem[]): Promise<unknown> => {
      try {
        const res = await requestUrl({
          url,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          throw: false,
        });
        return this.parseJsonResponse(res);
      } catch {
        return null;
      }
    };

    return new QuickConnectResolver(pingFn, qcFetcher);
  }

  private getHttpRequester(): HttpRequester {
    return async (options) => {
      const param: RequestUrlParam = {
        url: options.url,
        method: options.method || 'GET',
        headers: options.headers,
        body: options.body,
        throw: false,
      };
      const res = await requestUrl(param);
      const parsedJson = this.parseJsonResponse(res);
      return {
        status: res.status,
        headers: res.headers,
        json: parsedJson,
        text: res.text,
        arrayBuffer: res.arrayBuffer,
      };
    };
  }

  private getVaultAdapter(): VaultAdapter {
    return {
      readBinary: async (path: string) => {
        const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
        if (file instanceof TFile) {
          return await this.app.vault.readBinary(file);
        }
        throw new Error(`File not found: ${path}`);
      },
      writeBinaryAtomic: async (
        path: string,
        content: ArrayBuffer,
        mtime?: number
      ): Promise<number> => {
        const norm = normalizePath(path);
        const slashIdx = norm.lastIndexOf('/');
        if (slashIdx !== -1) {
          const parentDir = norm.substring(0, slashIdx);
          const parts = parentDir.split('/');
          let current = '';
          for (const part of parts) {
            current = current ? `${current}/${part}` : part;
            if (!this.app.vault.getAbstractFileByPath(current)) {
              try {
                await this.app.vault.createFolder(current);
              } catch {
                // Ignore if already created concurrently
              }
            }
          }
        }

        const writeOpts =
          typeof mtime === 'number' && Number.isFinite(mtime) && mtime > 0
            ? { mtime }
            : undefined;
        const existing = this.app.vault.getAbstractFileByPath(norm);
        let targetFile: TFile;
        if (existing instanceof TFile) {
          await this.app.vault.modifyBinary(existing, content, writeOpts);
          targetFile = existing;
        } else {
          targetFile = await this.app.vault.createBinary(norm, content, writeOpts);
        }

        // Read back the actual mtime written to disk (guards against OS/mobile FS ignoring DataWriteOptions.mtime)
        const stat = await this.app.vault.adapter.stat(norm);
        return stat?.mtime ?? targetFile.stat.mtime ?? Date.now();
      },
      deleteFile: async (path: string) => {
        const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
        if (file instanceof TFile) {
          // Move to trash, honoring Obsidian user deletion preferences
          await this.app.fileManager.trashFile(file);
        }
      },
    };
  }

  private getLocalFiles(): LocalFileItem[] {
    const files = this.app.vault.getFiles();
    return files.map((f) => ({
      path: f.path,
      mtime: f.stat.mtime,
      size: f.stat.size,
    }));
  }

  private async getAuthenticatedClient(): Promise<SynologyApiClient> {
    if (this.activeClient && this.activeClient.getSid()) {
      return this.activeClient;
    }

    const http = this.getHttpRequester();
    const resolver = this.createResolver();

    const baseUrl = await resolver.resolveBaseUrl(
      this.settings.quickConnectId,
      this.settings.lanAddress
    );
    const client = new SynologyApiClient(baseUrl, http);
    client.setOnSessionExpired(() =>
      client.login(this.settings.account, this.settings.password)
    );
    await client.login(this.settings.account, this.settings.password);

    this.activeClient = client;
    return client;
  }

  async testConnection(): Promise<void> {
    if (!this.settings.quickConnectId && !this.settings.lanAddress) {
      throw new Error(
        msg(
          'Please configure a QuickConnect ID or LAN address in settings.',
          '请先在插件设置中填写 QuickConnect ID 或局域网地址。'
        )
      );
    }
    if (!this.settings.account || !this.settings.password) {
      throw new Error(
        msg(
          'Please configure your Synology DSM account and password in settings.',
          '请先在插件设置中填写群晖 DSM 账号和密码。'
        )
      );
    }

    const http = this.getHttpRequester();
    const resolver = this.createResolver();

    const baseUrl = await resolver.resolveBaseUrl(
      this.settings.quickConnectId,
      this.settings.lanAddress
    );
    const client = new SynologyApiClient(baseUrl, http);
    await client.login(this.settings.account, this.settings.password);
    try {
      // Login successful
    } finally {
      await client.logout().catch(console.error);
    }
  }

  async runSync(): Promise<void> {
    if (this.isSyncing) {
      new Notice(msg('Sync is already in progress.', '同步正在进行中，请稍候。'));
      return;
    }

    if (!this.settings.quickConnectId && !this.settings.lanAddress) {
      new Notice(
        msg(
          'Please configure a QuickConnect ID or LAN address in settings.',
          '请先在设置中填写 QuickConnect ID 或局域网地址。'
        )
      );
      return;
    }
    if (!this.settings.account || !this.settings.password) {
      new Notice(
        msg(
          'Please configure your Synology DSM account and password in settings.',
          '请先在设置中填写群晖 DSM 账号和密码。'
        )
      );
      return;
    }
    if (!this.settings.remotePath) {
      new Notice(
        msg(
          'Please configure the remote folder path on your Synology NAS.',
          '请先在设置中配置群晖远端目录路径。'
        )
      );
      return;
    }

    const scopeCheck = resolveSyncIndexForScope(
      this.syncIndex,
      this.syncIndexScope,
      this.settings.remotePath
    );
    if (scopeCheck.reset) {
      this.syncIndex = scopeCheck.syncIndex;
      this.syncIndexScope = scopeCheck.scope;
      new Notice(
        msg(
          'Remote path changed; sync baseline index reset safely.',
          '检测到远端目录变更，已安全重置同步基准索引。'
        )
      );
    } else if (!this.syncIndexScope) {
      this.syncIndexScope = scopeCheck.scope;
    }

    this.isSyncing = true;
    this.setStatusBar('syncing');

    try {
      let client = await this.getAuthenticatedClient();
      const effectiveIgnore = [
        ...(this.settings.ignorePatterns || []),
        `${this.app.vault.configDir}/**`,
      ];
      const shouldIgnoreRemote = (relPath: string, isdir: boolean) =>
        isIgnored(isdir ? `${relPath}/` : relPath, effectiveIgnore);

      let remoteFiles: RemoteFileItem[];
      try {
        remoteFiles = await client.listFiles(
          this.settings.remotePath,
          undefined,
          0,
          new Set<string>(),
          '',
          shouldIgnoreRemote
        );
      } catch (err: unknown) {
        // Fallback: if session still fails with expired code (105/106/107/119), rebuild client and retry once
        if (isSessionExpiredError(err)) {
          this.activeClient = null;
          client = await this.getAuthenticatedClient();
          remoteFiles = await client.listFiles(
            this.settings.remotePath,
            undefined,
            0,
            new Set<string>(),
            '',
            shouldIgnoreRemote
          );
        } else {
          throw err;
        }
      }

      // 1. Fetch local files
      const localFiles = this.getLocalFiles();

      // 2. Compute 3-way diff
      const diff = computeDiff(localFiles, remoteFiles, effectiveIgnore, this.syncIndex);

      const remoteFileCount = remoteFiles.filter(
        (f) => !f.isdir && !isIgnored(f.path, effectiveIgnore)
      ).length;
      const trackedLocalCount = localFiles.filter(
        (f) => !isIgnored(f.path, effectiveIgnore) && Boolean(this.syncIndex[f.path])
      ).length;
      if (
        isSuspiciousMassLocalDeletion(
          remoteFileCount,
          trackedLocalCount,
          diff.deletesLocal.length
        )
      ) {
        this.setStatusBar('partial-error');
        new Notice(
          msg(
            'Sync paused for safety: Synology folder is empty while your vault has local notes. To re-upload all notes cleanly, open Settings → Synology QuickSync → Reset sync baseline.',
            '安全保护已暂停同步：群晖远端目录为空但本地仍有笔记。如需重新安全上传所有笔记，请到插件设置点击「重置同步记录」后再点同步。'
          ),
          12000
        );
        return;
      }

      // 3. Execute sync
      const manager = new SyncManager(
        client,
        this.getVaultAdapter(),
        this.settings.remotePath,
        this.syncIndex
      );
      const report = await manager.executeSync(diff);

      // 4. Clean zombie index entries (deleted on both sides) & persist syncIndex
      if (report.updatedIndex) {
        const activePaths = new Set<string>([
          ...localFiles.map((f) => f.path),
          ...remoteFiles.filter((f) => !f.isdir).map((f) => f.path),
          ...report.errors.map((e) => e.path),
        ]);
        for (const key of Object.keys(report.updatedIndex)) {
          if (!activePaths.has(key)) {
            delete report.updatedIndex[key];
          }
        }
        this.syncIndex = report.updatedIndex;
        await this.saveSettings();
      }

      if (report.errors.length > 0) {
        this.setStatusBar('partial-error');
        const firstErr = report.errors[0] ? ` (${report.errors[0].error})` : '';
        new Notice(
          msg(
            `Sync finished with errors: ↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} 🗑️${report.deletedRemoteCount + report.deletedLocalCount} ❌${report.errors.length} failed.${firstErr}`,
            `同步完成（部分失败）：↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} 🗑️${report.deletedRemoteCount + report.deletedLocalCount} ❌${report.errors.length} 项失败。${firstErr}`
          ),
          10000
        );
        console.warn('[SynologySync] Sync completed with errors:', report.errors);
      } else {
        this.setStatusBar('idle', 'Synced');
        new Notice(
          msg(
            `Sync done: ↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} 🗑️${report.deletedRemoteCount + report.deletedLocalCount}`,
            `同步完成：↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} 🗑️${report.deletedRemoteCount + report.deletedLocalCount}`
          )
        );
      }
    } catch (e: unknown) {
      this.setStatusBar('error');
      const errMsg = e instanceof Error ? e.message : String(e);
      new Notice(msg(`Sync failed: ${errMsg}`, `同步失败：${errMsg}`));
      console.error('[SynologySync]', e);
      // Reset cached client so next sync re-probes network route
      this.activeClient = null;
    } finally {
      this.isSyncing = false;
    }
  }
}
