import { DiffResult, SyncActionItem, SyncIndex } from '../types';
import { SynologyApiClient } from '../syno/api-client';

export interface VaultAdapter {
  readBinary(path: string): Promise<ArrayBuffer>;
  /**
   * Write binary content while attempting to preserve desired mtime,
   * and return the actual local file mtime (ms) recorded by the filesystem.
   */
  writeBinaryAtomic(path: string, content: ArrayBuffer, mtime?: number): Promise<number>;
  deleteFile(path: string): Promise<void>;
}

export interface SyncReport {
  uploadedCount: number;
  downloadedCount: number;
  conflictCount: number;
  deletedRemoteCount: number;
  deletedLocalCount: number;
  errors: Array<{ path: string; error: string }>;
  updatedIndex?: SyncIndex;
}

const CONCURRENCY_LIMIT = 3;
const LARGE_FILE_THRESHOLD_BYTES = 10 * 1024 * 1024; // 10 MB

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function runConcurrent<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item !== undefined) {
        await fn(item);
      }
    }
  });
  await Promise.all(workers);
}

export class SyncManager {
  private client: SynologyApiClient;
  private vault: VaultAdapter;
  private remoteRoot: string;
  private currentIndex: SyncIndex;
  private isRunning: boolean = false;

  constructor(
    client: SynologyApiClient,
    vault: VaultAdapter,
    remoteRoot: string,
    currentIndex?: SyncIndex
  ) {
    this.client = client;
    this.vault = vault;
    this.remoteRoot = remoteRoot.replace(/\/+$/, '');
    this.currentIndex = currentIndex ? { ...currentIndex } : {};
  }

  async executeSync(diff: DiffResult): Promise<SyncReport> {
    if (this.isRunning) {
      throw new Error('Sync is already in progress.');
    }
    this.isRunning = true;

    const updatedIndex: SyncIndex = { ...this.currentIndex };

    const report: SyncReport = {
      uploadedCount: 0,
      downloadedCount: 0,
      conflictCount: 0,
      deletedRemoteCount: 0,
      deletedLocalCount: 0,
      errors: [],
      updatedIndex,
    };

    try {
      // 1. Process Uploads (concurrency 3 for normal files, sequential 1 for >10MB files to reduce mobile memory pressure)
      const uploads = diff.uploads || [];
      const uploadOne = async (item: SyncActionItem) => {
        try {
          const content = await this.vault.readBinary(item.path);
          const slashIdx = item.path.lastIndexOf('/');
          const folder =
            slashIdx !== -1
              ? `${this.remoteRoot}/${item.path.substring(0, slashIdx)}`
              : this.remoteRoot;
          const fileName =
            slashIdx !== -1 ? item.path.substring(slashIdx + 1) : item.path;

          const explicitLocalMtime = item.local?.mtime;
          if (explicitLocalMtime !== undefined) {
            await this.client.uploadFile(folder, fileName, content, explicitLocalMtime);
          } else {
            await this.client.uploadFile(folder, fileName, content);
          }
          report.uploadedCount++;

          const localMtime = explicitLocalMtime || Date.now();
          const fullRemotePath = `${folder}/${fileName}`;
          const remoteInfo =
            typeof this.client.getRemoteFileInfo === 'function'
              ? await this.client.getRemoteFileInfo(fullRemotePath).catch(() => null)
              : null;

          updatedIndex[item.path] = {
            localMtime,
            remoteMtime: remoteInfo?.mtime || localMtime,
            size: content.byteLength,
            md5: remoteInfo?.md5 || item.local?.md5,
          };
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
      };

      const normalUploads = uploads.filter(
        (item) => (item.local?.size ?? 0) <= LARGE_FILE_THRESHOLD_BYTES
      );
      const largeUploads = uploads.filter(
        (item) => (item.local?.size ?? 0) > LARGE_FILE_THRESHOLD_BYTES
      );
      await runConcurrent(normalUploads, CONCURRENCY_LIMIT, uploadOne);
      await runConcurrent(largeUploads, 1, uploadOne);

      // 2. Process Downloads (concurrency 3 for normal files, sequential 1 for >10MB files)
      const downloads = diff.downloads || [];
      const downloadOne = async (item: SyncActionItem) => {
        if (!item.remote) return;
        try {
          const content = await this.client.downloadFile(item.remote.fullRemotePath);
          const writtenMtime = await this.vault.writeBinaryAtomic(
            item.path,
            content,
            item.remote.mtime
          );
          report.downloadedCount++;

          const actualLocalMtime =
            typeof writtenMtime === 'number' && Number.isFinite(writtenMtime) && writtenMtime > 0
              ? writtenMtime
              : Date.now();

          updatedIndex[item.path] = {
            localMtime: actualLocalMtime,
            remoteMtime: item.remote.mtime,
            size: content.byteLength,
            md5: item.remote.md5,
          };
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
      };

      const normalDownloads = downloads.filter(
        (item) => (item.remote?.size ?? 0) <= LARGE_FILE_THRESHOLD_BYTES
      );
      const largeDownloads = downloads.filter(
        (item) => (item.remote?.size ?? 0) > LARGE_FILE_THRESHOLD_BYTES
      );
      await runConcurrent(normalDownloads, CONCURRENCY_LIMIT, downloadOne);
      await runConcurrent(largeDownloads, 1, downloadOne);

      // 3. Process Conflicts (save safe remote conflict copy, then converge with local copy & update baseline)
      const conflicts = diff.conflicts || [];
      for (const item of conflicts) {
        if (!item.remote) continue;
        try {
          const remoteContent = await this.client.downloadFile(item.remote.fullRemotePath);
          const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const slashIdx = item.path.lastIndexOf('/');
          const dir = slashIdx !== -1 ? item.path.substring(0, slashIdx + 1) : '';
          const fileName =
            slashIdx !== -1 ? item.path.substring(slashIdx + 1) : item.path;

          const extIdx = fileName.lastIndexOf('.');
          const rawBaseName = extIdx > 0 ? fileName.substring(0, extIdx) : fileName;
          const ext = extIdx > 0 ? fileName.substring(extIdx) : '';
          const baseName = rawBaseName.replace(/ \(conflict-syno-[^)]+\)$/, '');
          const conflictPath = `${dir}${baseName} (conflict-syno-${timestamp})${ext}`;

          const localContent = item.local ? await this.vault.readBinary(item.path) : null;

          await this.vault.writeBinaryAtomic(conflictPath, remoteContent, item.remote.mtime);

          if (item.local && localContent) {
            try {
              const folder =
                slashIdx !== -1
                  ? `${this.remoteRoot}/${item.path.substring(0, slashIdx)}`
                  : this.remoteRoot;
              const localMtime = item.local.mtime || Date.now();
              await this.client.uploadFile(folder, fileName, localContent, localMtime);

              const remoteInfo =
                typeof this.client.getRemoteFileInfo === 'function'
                  ? await this.client.getRemoteFileInfo(`${folder}/${fileName}`).catch(() => null)
                  : null;

              updatedIndex[item.path] = {
                localMtime,
                remoteMtime: remoteInfo?.mtime || localMtime,
                size: localContent.byteLength,
                md5: remoteInfo?.md5 || item.local.md5,
              };
            } catch (uploadErr: unknown) {
              throw new Error(
                `Conflict copy saved to ${conflictPath}, but uploading local version failed: ${formatError(uploadErr)}`
              );
            }
          }

          report.conflictCount++;
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
      }

      // 4. Process Remote Deletions
      const deletesRemote = diff.deletesRemote || [];
      for (const item of deletesRemote) {
        try {
          const fullPath =
            item.remote?.fullRemotePath || `${this.remoteRoot}/${item.path}`;
          await this.client.deleteFile(fullPath);
          delete updatedIndex[item.path];
          report.deletedRemoteCount++;
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
      }

      // 5. Process Local Deletions
      const deletesLocal = diff.deletesLocal || [];
      for (const item of deletesLocal) {
        try {
          await this.vault.deleteFile(item.path);
          delete updatedIndex[item.path];
          report.deletedLocalCount++;
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
      }

      // 6. Record/refresh Skips into baseline index so converged files stay up-to-date
      const skips = diff.skips || [];
      for (const item of skips) {
        if (item.local && item.remote) {
          updatedIndex[item.path] = {
            localMtime: item.local.mtime,
            remoteMtime: item.remote.mtime,
            size: item.local.size,
            md5: item.local.md5 || item.remote.md5,
          };
        }
      }
    } finally {
      this.isRunning = false;
    }

    return report;
  }
}

export async function executeSyncCycle(
  client: SynologyApiClient,
  vault: VaultAdapter,
  remoteRoot: string,
  diff: DiffResult,
  currentIndex?: SyncIndex
): Promise<SyncReport> {
  const manager = new SyncManager(client, vault, remoteRoot, currentIndex);
  return await manager.executeSync(diff);
}
