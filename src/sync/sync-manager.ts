import { DiffResult, SyncActionItem, SyncIndex } from '../types';
import { SynologyApiClient } from '../syno/api-client';
import { buffersEqual, stripConflictSuffixes } from './conflict-cleaner';
import { isLegacy1970Timestamp } from './diff-engine';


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

  async executeSync(
    diff: DiffResult,
    onCheckpoint?: (snapshot: SyncIndex) => Promise<void> | void
  ): Promise<SyncReport> {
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

    const checkpoint = async () => {
      if (onCheckpoint) {
        await onCheckpoint({ ...updatedIndex });
      }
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
      if (uploads.length > 0) await checkpoint();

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
      if (downloads.length > 0) await checkpoint();

      // 3. Process Conflicts (short-circuit identical bytes; otherwise save backup copy, push both safely & update index)
      const conflicts = diff.conflicts || [];
      for (const item of conflicts) {
        if (!item.remote) continue;
        try {
          const remoteContent = await this.client.downloadFile(item.remote.fullRemotePath);
          const localContent = item.local ? await this.vault.readBinary(item.path) : null;

          const slashIdx = item.path.lastIndexOf('/');
          const folder =
            slashIdx !== -1
              ? `${this.remoteRoot}/${item.path.substring(0, slashIdx)}`
              : this.remoteRoot;
          const fileName =
            slashIdx !== -1 ? item.path.substring(slashIdx + 1) : item.path;

          // Zero-overhead byte short-circuit: skip creating redundant conflict copies when content matches
          if (localContent && item.local && buffersEqual(localContent, remoteContent)) {
            let remoteMtime = item.remote.mtime;
            let md5 = item.remote.md5 || item.local.md5;
            if (isLegacy1970Timestamp(item.remote.mtime, item.local.mtime)) {
              const localMtime = item.local.mtime || Date.now();
              await this.client.uploadFile(folder, fileName, localContent, localMtime);
              const remoteInfo =
                typeof this.client.getRemoteFileInfo === 'function'
                  ? await this.client.getRemoteFileInfo(`${folder}/${fileName}`).catch(() => null)
                  : null;
              remoteMtime = remoteInfo?.mtime || localMtime;
              md5 = remoteInfo?.md5 || md5;
            }
            updatedIndex[item.path] = {
              localMtime: item.local.mtime,
              remoteMtime,
              size: localContent.byteLength,
              md5,
            };
            continue;
          }

          const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const cleanBasePath = stripConflictSuffixes(item.path);
          const cleanSlashIdx = cleanBasePath.lastIndexOf('/');
          const cleanDir =
            cleanSlashIdx !== -1 ? cleanBasePath.substring(0, cleanSlashIdx + 1) : '';
          const cleanFileName =
            cleanSlashIdx !== -1 ? cleanBasePath.substring(cleanSlashIdx + 1) : cleanBasePath;

          const extIdx = cleanFileName.lastIndexOf('.');
          const baseName = extIdx > 0 ? cleanFileName.substring(0, extIdx) : cleanFileName;
          const ext = extIdx > 0 ? cleanFileName.substring(extIdx) : '';
          const conflictFileName = `${baseName} (conflict-syno-${timestamp})${ext}`;
          const conflictPath = `${cleanDir}${conflictFileName}`;

          const conflictWrittenMtime = await this.vault.writeBinaryAtomic(
            conflictPath,
            remoteContent,
            item.remote.mtime
          );
          const actualConflictLocalMtime =
            typeof conflictWrittenMtime === 'number' &&
            Number.isFinite(conflictWrittenMtime) &&
            conflictWrittenMtime > 0
              ? conflictWrittenMtime
              : Date.now();

          if (item.local && localContent) {
            try {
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

          // Immediately push conflict snapshot to NAS & record index so multi-device edits stay visible
          // without risking false remote-deletion removal on the next sync
          try {
            await this.client.uploadFile(
              folder,
              conflictFileName,
              remoteContent,
              actualConflictLocalMtime
            );
            const conflictRemoteInfo =
              typeof this.client.getRemoteFileInfo === 'function'
                ? await this.client
                    .getRemoteFileInfo(`${folder}/${conflictFileName}`)
                    .catch(() => null)
                : null;

            updatedIndex[conflictPath] = {
              localMtime: actualConflictLocalMtime,
              remoteMtime: conflictRemoteInfo?.mtime || actualConflictLocalMtime,
              size: remoteContent.byteLength,
              md5: conflictRemoteInfo?.md5,
            };
          } catch (conflictUploadErr: unknown) {
            report.errors.push({
              path: conflictPath,
              error: formatError(conflictUploadErr),
            });
          }

          report.conflictCount++;
        } catch (e: unknown) {
          report.errors.push({ path: item.path, error: formatError(e) });
        }
      }
      if (conflicts.length > 0) await checkpoint();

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
      if (deletesRemote.length > 0) await checkpoint();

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
      if (deletesLocal.length > 0) await checkpoint();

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
