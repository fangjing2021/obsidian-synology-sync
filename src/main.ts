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
  RecoveryMode,
} from './types';
import { RecoveryModal, SynologySyncSettingTab } from './settings/settings-tab';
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
  RECOVERY_SYSTEM_IGNORE_PATTERNS,
  resolveSyncIndexForScope,
  shouldResetLegacyIndex,
} from './sync/diff-engine';
import {
  isConflictFilePath,
  LocalConflictCleanupPlan,
  partitionRemoteConflicts,
  planLocalConflictCleanup,
} from './sync/conflict-cleaner';
import {
  archiveRemoteConflicts,
  archiveRemoteTopLevelForRebuild,
  classifyPeerFilesOnRemoteRebuild,
  filterStaleRemoteConflicts,
  formatBackupTimestamp,
  generateRecoveryEpoch,
  readRecoveryMeta,
  reconcileBaselineFreeDiff,
  writeRecoveryMeta,
} from './sync/recovery-manager';
import { SyncManager, VaultAdapter } from './sync/sync-manager';
import { msg } from './i18n';

interface PersistedPluginData {
  settings?: Partial<SynoSyncSettings>;
  syncIndex?: SyncIndex;
  syncIndexScope?: string;
  lastSeenRecoveryEpoch?: string;
}

export default class SynologySyncPlugin extends Plugin {
  settings: SynoSyncSettings = this.cloneDefaultSettings();
  syncIndex: SyncIndex = {};
  private syncIndexScope: string = '';
  private lastSeenRecoveryEpoch: string = '';
  private statusBarEl!: HTMLElement;
  private lastStatusState: 'idle' | 'syncing' | 'error' | 'offline' | 'partial-error' = 'idle';
  private isSyncing: boolean = false;
  private syncIntervalId: number | null = null;
  private activeClient: SynologyApiClient | null = null;
  private hasPromptedConflictRecovery: boolean = false;
  private hasPromptedStaleClientWarning: boolean = false;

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

    // 2. Register Status Bar Item (clickable in error states to launch recovery)
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addEventListener('click', () => {
      if (this.lastStatusState === 'error' || this.lastStatusState === 'partial-error') {
        this.openRecoveryModal();
      }
    });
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

    // 6. Register One-click Safe Recovery Command
    this.addCommand({
      id: 'repair-recover-sync',
      name: msg('Repair and recover sync', '一键安全恢复同步'),
      callback: () => {
        this.openRecoveryModal();
      },
    });

    // 7. Auto sync on startup using official onLayoutReady hook
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.autoSyncOnStartup) {
        this.runSync().catch(console.error);
      }
    });

    // 8. Setup periodic interval sync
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
      this.lastSeenRecoveryEpoch =
        typeof rawData.lastSeenRecoveryEpoch === 'string' ? rawData.lastSeenRecoveryEpoch : '';

      if (shouldResetLegacyIndex(rawData.syncIndex, rawData.syncIndexScope)) {
        // Safely migrate pre-1.3.5 installs whose syncIndex lacked scope and may hold corrupted timestamps
        this.syncIndex = {};
        this.syncIndexScope = normalizeRemoteScope(this.settings.remotePath);
        await this.saveData({
          settings: this.settings,
          syncIndex: {},
          syncIndexScope: this.syncIndexScope,
          lastSeenRecoveryEpoch: this.lastSeenRecoveryEpoch,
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
      this.lastSeenRecoveryEpoch = '';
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
      lastSeenRecoveryEpoch: this.lastSeenRecoveryEpoch,
    });
  }

  isSyncRunning(): boolean {
    return this.isSyncing;
  }

  private getEffectiveIgnorePatterns(): string[] {
    return [
      ...(this.settings.ignorePatterns || []),
      `${this.app.vault.configDir}/**`,
      ...RECOVERY_SYSTEM_IGNORE_PATTERNS,
    ];
  }

  countLocalConflictFiles(): number {
    const ignore = this.getEffectiveIgnorePatterns();
    return this.getLocalFiles().filter(
      (f) => !isIgnored(f.path, ignore) && isConflictFilePath(f.path)
    ).length;
  }

  openRecoveryModal(): void {
    if (this.isSyncing) {
      new Notice(
        msg(
          'Sync or recovery is currently running. Please wait until it finishes.',
          '当前正在同步或恢复中，请等待本次操作结束后再试。'
        )
      );
      return;
    }
    new RecoveryModal(this.app, this).open();
  }

  showRecoveryNotice(message: string, duration = 12000): void {
    const fragment = createFragment();
    fragment.createSpan({ text: `${message} ` });
    const btn = fragment.createEl('button', {
      text: msg('Safe recovery', '一键安全恢复'),
      cls: 'mod-cta',
    });
    const notice = new Notice(fragment, duration);
    btn.addEventListener('click', () => {
      notice.hide();
      this.openRecoveryModal();
    });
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
    this.lastStatusState = state;
    const clickable = state === 'error' || state === 'partial-error';
    this.statusBarEl.setCssStyles({ cursor: clickable ? 'pointer' : '' });
    this.statusBarEl.setAttribute(
      'aria-label',
      clickable ? msg('Click to open One-click Safe Recovery', '点击打开一键安全恢复') : ''
    );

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

  private validateSettingsConfigured(): boolean {
    if (!this.settings.quickConnectId && !this.settings.lanAddress) {
      new Notice(
        msg(
          'Please configure a QuickConnect ID or LAN address in settings.',
          '请先在设置中填写 QuickConnect ID 或局域网地址。'
        )
      );
      return false;
    }
    if (!this.settings.account || !this.settings.password) {
      new Notice(
        msg(
          'Please configure your Synology DSM account and password in settings.',
          '请先在设置中填写群晖 DSM 账号和密码。'
        )
      );
      return false;
    }
    if (!this.settings.remotePath) {
      new Notice(
        msg(
          'Please configure the remote folder path on your Synology NAS.',
          '请先在设置中配置群晖远端目录路径。'
        )
      );
      return false;
    }
    return true;
  }

  private ensureScopeAligned(): void {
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
  }

  private async fetchRemoteFilesWithSessionFallback(
    effectiveIgnore: string[]
  ): Promise<{ client: SynologyApiClient; remoteFiles: RemoteFileItem[] }> {
    let client = await this.getAuthenticatedClient();
    const shouldIgnoreRemote = (relPath: string, isdir: boolean) =>
      isIgnored(isdir ? `${relPath}/` : relPath, effectiveIgnore);

    try {
      const remoteFiles = await client.listFiles(
        this.settings.remotePath,
        undefined,
        0,
        new Set<string>(),
        '',
        shouldIgnoreRemote
      );
      return { client, remoteFiles };
    } catch (err: unknown) {
      // Fallback: if session still fails with expired code (105/106/107/119), rebuild client and retry once
      if (isSessionExpiredError(err)) {
        this.activeClient = null;
        client = await this.getAuthenticatedClient();
        const remoteFiles = await client.listFiles(
          this.settings.remotePath,
          undefined,
          0,
          new Set<string>(),
          '',
          shouldIgnoreRemote
        );
        return { client, remoteFiles };
      }
      throw err;
    }
  }

  private async executeLocalConflictCleanup(
    vaultAdapter: VaultAdapter,
    effectiveIgnore: string[],
    remoteBasePaths: Set<string>
  ): Promise<{ plan: LocalConflictCleanupPlan; trashedCount: number }> {
    const nonIgnoredLocal = this.getLocalFiles().filter((f) => !isIgnored(f.path, effectiveIgnore));
    const plan = await planLocalConflictCleanup(nonIgnoredLocal, remoteBasePaths, (p) =>
      vaultAdapter.readBinary(p)
    );
    let trashedCount = 0;
    for (const trashPath of plan.trashPaths) {
      await vaultAdapter.deleteFile(trashPath);
      trashedCount++;
    }
    return { plan, trashedCount };
  }

  private pruneZombieIndexEntries(
    updatedIndex: SyncIndex,
    remoteFiles: RemoteFileItem[],
    errorPaths: string[]
  ): SyncIndex {
    const postLocalFiles = this.getLocalFiles();
    const activePaths = new Set<string>([
      ...postLocalFiles.map((f) => f.path),
      ...remoteFiles.filter((f) => !f.isdir).map((f) => f.path),
      ...errorPaths,
    ]);
    for (const key of Object.keys(updatedIndex)) {
      if (!activePaths.has(key)) {
        delete updatedIndex[key];
      }
    }
    return updatedIndex;
  }

  async runSafeRecovery(options?: { mode?: RecoveryMode }): Promise<void> {
    if (this.isSyncing) {
      new Notice(
        msg(
          'Sync or recovery is already in progress.',
          '当前正在同步或恢复中，请稍候。'
        )
      );
      return;
    }
    if (!this.validateSettingsConfigured()) return;

    const mode: RecoveryMode = options?.mode ?? 'align';
    this.ensureScopeAligned();

    this.isSyncing = true;
    this.setStatusBar('syncing');

    const effectiveIgnore = this.getEffectiveIgnorePatterns();
    const vaultAdapter = this.getVaultAdapter();
    const cleanedConflictsAt = Date.now();
    const backupRunName = formatBackupTimestamp(cleanedConflictsAt);

    try {
      new Notice(
        msg(
          'Connecting to Synology NAS and scanning files for safe recovery...',
          '正在连接群晖 NAS 并安全扫描双端文件...'
        )
      );

      // Step 1: Reset cached connection first & verify reachability before mutating syncIndex
      this.resetActiveSession();
      let { client, remoteFiles } = await this.fetchRemoteFilesWithSessionFallback(effectiveIgnore);

      // Step 2: Deduplicate & safely isolate both local (.trash) and remote (CopyMove backup) conflicts
      const localBeforeCleanup = this.getLocalFiles().filter(
        (f) => !isIgnored(f.path, effectiveIgnore)
      );
      const localBasePaths = new Set<string>(
        localBeforeCleanup.filter((f) => !isConflictFilePath(f.path)).map((f) => f.path)
      );
      const remotePart = partitionRemoteConflicts(remoteFiles, localBasePaths);

      const { plan, trashedCount } = await this.executeLocalConflictCleanup(
        vaultAdapter,
        effectiveIgnore,
        remotePart.remoteBasePaths
      );
      const movedRemoteConflictsCount = await archiveRemoteConflicts(
        client,
        this.settings.remotePath,
        remotePart.archivable,
        backupRunName
      );

      // Step 3: Optional in-place remote snapshot archive when rebuilding from current device
      let movedRebuildCount = 0;
      if (mode === 'rebuild') {
        const alreadyMovedPaths = new Set(
          remotePart.archivable.map((f) => f.fullRemotePath)
        );
        movedRebuildCount = await archiveRemoteTopLevelForRebuild(
          client,
          this.settings.remotePath,
          remoteFiles,
          backupRunName,
          [this.app.vault.configDir],
          alreadyMovedPaths
        );
      }

      // Refresh remote listing only when remote files were actually moved
      if (movedRemoteConflictsCount > 0 || movedRebuildCount > 0) {
        remoteFiles = (await this.fetchRemoteFilesWithSessionFallback(effectiveIgnore)).remoteFiles;
      }

      // Step 4: Baselineless content-verified reconciliation (0 silent overwrites; repairs 1970 mtimes)
      const localFiles = this.getLocalFiles();
      const rawDiff = computeDiff(localFiles, remoteFiles, effectiveIgnore, {});
      const seedIndex: SyncIndex = {};
      const safeDiff = await reconcileBaselineFreeDiff(
        rawDiff,
        client,
        vaultAdapter,
        seedIndex
      );

      const manager = new SyncManager(
        client,
        vaultAdapter,
        this.settings.remotePath,
        seedIndex
      );
      const report = await manager.executeSync(safeDiff, async (snapshot) => {
        this.syncIndex = snapshot;
        await this.saveSettings();
      });

      // Step 5: Publish recovery epoch marker to coordinate peers & persist clean baseline
      const nextEpoch = generateRecoveryEpoch(cleanedConflictsAt);
      try {
        await writeRecoveryMeta(client, this.settings.remotePath, {
          recoveryEpoch: nextEpoch,
          mode,
          cleanedConflictsAt,
        });
        this.lastSeenRecoveryEpoch = nextEpoch;
      } catch (metaErr: unknown) {
        report.errors.push({
          path: '.syno-sync-meta.json',
          error: metaErr instanceof Error ? metaErr.message : String(metaErr),
        });
      }

      if (report.updatedIndex) {
        this.syncIndex = this.pruneZombieIndexEntries(
          report.updatedIndex,
          remoteFiles,
          report.errors.map((e) => e.path)
        );
        await this.saveSettings();
      }

      if (report.errors.length > 0) {
        this.setStatusBar('partial-error');
        const firstErr = report.errors[0] ? ` (${report.errors[0].error})` : '';
        this.showRecoveryNotice(
          msg(
            `Recovery completed with ${report.errors.length} error(s): ↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount}.${firstErr}`,
            `安全恢复完成（部分失败 ${report.errors.length} 项）：清理本机冲突 ${trashedCount} 个，归档群晖冲突 ${movedRemoteConflictsCount} 个，↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount}。${firstErr}`
          )
        );
        console.warn('[SynologySync] Safe recovery completed with errors:', report.errors);
      } else {
        this.hasPromptedConflictRecovery = true;
        this.setStatusBar('idle', 'Synced');
        const diffHintEn =
          plan.diffBasePaths.length > 0
            ? ` Historical diffs backed up in .trash & .syno-recovery-backups/${backupRunName}/ for: ${plan.diffBasePaths.slice(0, 3).join(', ')}${plan.diffBasePaths.length > 3 ? '...' : ''}.`
            : '';
        const diffHintZh =
          plan.diffBasePaths.length > 0
            ? ` 其中 ${plan.diffBasePaths.length} 篇含差异版本（${plan.diffBasePaths.slice(0, 3).join('、')}${plan.diffBasePaths.length > 3 ? ' 等' : ''}）已备留至本地回收站及群晖 .syno-recovery-backups/${backupRunName}/。`
            : '';
        const rebuildHintEn =
          mode === 'rebuild' && movedRebuildCount > 0
            ? ` Archived ${movedRebuildCount} remote root items.`
            : '';
        const rebuildHintZh =
          mode === 'rebuild' && movedRebuildCount > 0
            ? `，已归档原云端顶层项 ${movedRebuildCount} 个`
            : '';

        new Notice(
          msg(
            `✓ Recovery complete: cleaned ${trashedCount} local & ${movedRemoteConflictsCount} remote conflicts${rebuildHintEn}. Synced ↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount}.${diffHintEn}`,
            `✓ 一键安全恢复完成：清理本机冲突 ${trashedCount} 个、归档群晖冲突 ${movedRemoteConflictsCount} 个${rebuildHintZh}，同步 ↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount}。${diffHintZh}`
          ),
          12000
        );
      }
    } catch (e: unknown) {
      this.setStatusBar('error');
      this.activeClient = null;
      const errMsg = e instanceof Error ? e.message : String(e);
      this.showRecoveryNotice(
        msg(
          `Safe recovery paused (existing sync index kept intact): ${errMsg}`,
          `安全恢复未能连上群晖（原有同步记录已完整保留）：${errMsg}`
        )
      );
      console.error('[SynologySync] Safe recovery failed:', e);
    } finally {
      this.isSyncing = false;
    }
  }

  async runSync(): Promise<void> {
    if (this.isSyncing) {
      new Notice(msg('Sync is already in progress.', '同步正在进行中，请稍候。'));
      return;
    }
    if (!this.validateSettingsConfigured()) return;

    this.ensureScopeAligned();
    this.isSyncing = true;
    this.setStatusBar('syncing');

    const effectiveIgnore = this.getEffectiveIgnorePatterns();
    const vaultAdapter = this.getVaultAdapter();

    try {
      const { client, remoteFiles } = await this.fetchRemoteFilesWithSessionFallback(effectiveIgnore);

      // Check recovery epoch coordinate file so peer recoveries cleanly converge this device too
      const remoteMeta = await readRecoveryMeta(client, this.settings.remotePath);
      let localFiles = this.getLocalFiles();
      let baselineForDiff: SyncIndex = this.syncIndex;
      let forceContentReconcile = false;
      let peerTrashedConflicts = 0;
      let peerTrashedStaleNotes = 0;

      if (remoteMeta && remoteMeta.recoveryEpoch !== this.lastSeenRecoveryEpoch) {
        const remoteBasePaths = partitionRemoteConflicts(remoteFiles, new Set()).remoteBasePaths;
        const { plan, trashedCount } = await this.executeLocalConflictCleanup(
          vaultAdapter,
          effectiveIgnore,
          remoteBasePaths
        );
        peerTrashedConflicts = trashedCount;

        if (trashedCount > 0) {
          const updatedBaseline = { ...baselineForDiff };
          for (const trashedPath of plan.trashPaths) {
            delete updatedBaseline[trashedPath];
          }
          baselineForDiff = updatedBaseline;
          localFiles = this.getLocalFiles();
        }

        if (remoteMeta.mode === 'rebuild') {
          const { trashPaths } = classifyPeerFilesOnRemoteRebuild(
            localFiles,
            remoteFiles,
            effectiveIgnore,
            baselineForDiff
          );
          for (const stalePath of trashPaths) {
            await vaultAdapter.deleteFile(stalePath);
            peerTrashedStaleNotes++;
          }
          if (peerTrashedStaleNotes > 0) {
            localFiles = this.getLocalFiles();
          }
          baselineForDiff = {};
          forceContentReconcile = true;
        }
      }

      // Guard against stale conflict copies re-uploaded by un-updated <= v1.3.7 devices
      const { filteredRemoteFiles, rejectedPaths } = filterStaleRemoteConflicts(
        remoteFiles,
        localFiles,
        baselineForDiff,
        remoteMeta?.cleanedConflictsAt
      );
      if (rejectedPaths.length > 0 && !this.hasPromptedStaleClientWarning) {
        this.hasPromptedStaleClientWarning = true;
        new Notice(
          msg(
            `Blocked ${rejectedPaths.length} legacy conflict copies uploaded by an older device. Please update that device's plugin to v1.3.8+.`,
            `已自动拦截 ${rejectedPaths.length} 个由旧版设备重新上传的历史冲突副本，建议将该设备插件升级至 v1.3.8+。`
          ),
          10000
        );
      }

      // Compute diff (with optional safe baselineless content check after peer rebuild)
      let diff = computeDiff(localFiles, filteredRemoteFiles, effectiveIgnore, baselineForDiff);
      let managerIndex: SyncIndex = baselineForDiff;
      if (forceContentReconcile) {
        const seedIndex: SyncIndex = {};
        diff = await reconcileBaselineFreeDiff(diff, client, vaultAdapter, seedIndex);
        managerIndex = seedIndex;
      }

      const remoteFileCount = filteredRemoteFiles.filter(
        (f) => !f.isdir && !isIgnored(f.path, effectiveIgnore)
      ).length;
      const trackedLocalCount = localFiles.filter(
        (f) => !isIgnored(f.path, effectiveIgnore) && Boolean(baselineForDiff[f.path])
      ).length;
      if (
        isSuspiciousMassLocalDeletion(
          remoteFileCount,
          trackedLocalCount,
          diff.deletesLocal.length
        )
      ) {
        this.setStatusBar('partial-error');
        this.showRecoveryNotice(
          msg(
            'Sync paused for safety: Synology folder is empty while your vault has local notes.',
            '安全保护已暂停同步：群晖远端目录为空但本地仍有笔记，请点击安全恢复重新对齐或上传。'
          ),
          14000
        );
        return;
      }

      // Execute sync
      const manager = new SyncManager(
        client,
        vaultAdapter,
        this.settings.remotePath,
        managerIndex
      );
      const report = await manager.executeSync(diff);

      // Clean zombie index entries (deleted on both sides) & persist syncIndex
      if (report.updatedIndex) {
        this.syncIndex = this.pruneZombieIndexEntries(
          report.updatedIndex,
          filteredRemoteFiles,
          report.errors.map((e) => e.path)
        );
        if (remoteMeta && report.errors.length === 0) {
          this.lastSeenRecoveryEpoch = remoteMeta.recoveryEpoch;
        }
        await this.saveSettings();
      }

      if (peerTrashedConflicts > 0 || peerTrashedStaleNotes > 0) {
        new Notice(
          msg(
            `Aligned with recent recovery on another device: moved ${peerTrashedConflicts} redundant conflict copies and ${peerTrashedStaleNotes} removed notes to .trash.`,
            `检测到其他设备已完成恢复：已自动将本机 ${peerTrashedConflicts} 个历史冲突副本与 ${peerTrashedStaleNotes} 篇已移除旧笔记安全移入回收站。`
          ),
          10000
        );
      }

      if (report.errors.length > 0) {
        this.setStatusBar('partial-error');
        const firstErr = report.errors[0] ? ` (${report.errors[0].error})` : '';
        this.showRecoveryNotice(
          msg(
            `Sync finished with errors: ↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} 🗑️${report.deletedRemoteCount + report.deletedLocalCount} ❌${report.errors.length} failed.${firstErr}`,
            `同步完成（部分失败）：↑${report.uploadedCount} ↓${report.downloadedCount} ⚡${report.conflictCount} 🗑️${report.deletedRemoteCount + report.deletedLocalCount} ❌${report.errors.length} 项失败。${firstErr}`
          ),
          12000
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

        // Single-session gentle prompt if legacy conflict accumulation (>= 5) is present
        if (!this.hasPromptedConflictRecovery) {
          const postLocalConflicts = this.countLocalConflictFiles();
          const remoteConflictCount = filteredRemoteFiles.filter(
            (f) => !f.isdir && !isIgnored(f.path, effectiveIgnore) && isConflictFilePath(f.path)
          ).length;
          const totalLegacyConflicts = Math.max(postLocalConflicts, remoteConflictCount);
          if (totalLegacyConflicts >= 5) {
            this.hasPromptedConflictRecovery = true;
            this.showRecoveryNotice(
              msg(
                `Found ${totalLegacyConflicts} legacy conflict copies in your vault.`,
                `检测到库中残留 ${totalLegacyConflicts} 个历史冲突副本，可一键自动去重整理。`
              ),
              14000
            );
          }
        }
      }
    } catch (e: unknown) {
      this.setStatusBar('error');
      const errMsg = e instanceof Error ? e.message : String(e);
      this.showRecoveryNotice(msg(`Sync failed: ${errMsg}`, `同步失败：${errMsg}`));
      console.error('[SynologySync]', e);
      // Reset cached client so next sync re-probes network route
      this.activeClient = null;
    } finally {
      this.isSyncing = false;
    }
  }
}

