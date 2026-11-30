import {
  DiffResult,
  LocalFileItem,
  RecoveryMeta,
  RemoteFileItem,
  SyncActionItem,
  SyncIndex,
} from '../types';
import { SynologyApiClient } from '../syno/api-client';
import { VaultAdapter } from './sync-manager';
import {
  buffersEqual,
  isConflictFilePath,
  parseConflictTimestampMs,
} from './conflict-cleaner';
import {
  isIgnored,
  isLegacy1970Timestamp,
  isLocalModifiedFromBaseline,
} from './diff-engine';

export const RECOVERY_BACKUP_DIR = '.syno-recovery-backups';
export const RECOVERY_META_FILENAME = '.syno-sync-meta.json';
export const RECOVERY_HASH_SIZE_LIMIT = 10 * 1024 * 1024; // 10 MB OOM guard
export const CONFLICT_WATERMARK_SKEW_MS = 5000;

const RECOVERY_TOP_LEVEL_EXCLUDES = new Set([
  RECOVERY_BACKUP_DIR,
  RECOVERY_META_FILENAME,
  '#recycle',
  '@eaDir',
  '.DS_Store',
]);

export function formatBackupTimestamp(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

export function generateRecoveryEpoch(nowMs = Date.now()): string {
  const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  return `${formatBackupTimestamp(nowMs)}-${rand}`;
}

export interface StaleConflictFilterResult {
  filteredRemoteFiles: RemoteFileItem[];
  rejectedPaths: string[];
}

/**
 * Filters out pre-recovery historical `(conflict-syno-...)` copies bounced back by
 * un-updated clients whenever their embedded UTC marker predates `cleanedConflictsAt`.
 */
export function filterStaleRemoteConflicts(
  remoteFiles: RemoteFileItem[],
  localFiles: LocalFileItem[],
  syncIndex: SyncIndex,
  cleanedConflictsAt?: number
): StaleConflictFilterResult {
  if (!cleanedConflictsAt || !Number.isFinite(cleanedConflictsAt) || cleanedConflictsAt <= 0) {
    return { filteredRemoteFiles: remoteFiles, rejectedPaths: [] };
  }

  const localPaths = new Set(localFiles.map((f) => f.path));
  const filteredRemoteFiles: RemoteFileItem[] = [];
  const rejectedPaths: string[] = [];

  for (const file of remoteFiles) {
    if (!file.isdir && isConflictFilePath(file.path) && !localPaths.has(file.path) && !syncIndex[file.path]) {
      const ts = parseConflictTimestampMs(file.path);
      if (ts !== null && ts < cleanedConflictsAt - CONFLICT_WATERMARK_SKEW_MS) {
        rejectedPaths.push(file.path);
        continue;
      }
    }
    filteredRemoteFiles.push(file);
  }

  return { filteredRemoteFiles, rejectedPaths };
}

async function runWithConcurrency<T>(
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

/**
 * Post-processes a baseline-free DiffResult so recovery alignment never silently overwrites
 * modified notes and never re-uploads/re-downloads identical files that merely drifted in mtime.
 */
export async function reconcileBaselineFreeDiff(
  diff: DiffResult,
  client: Pick<SynologyApiClient, 'downloadFile'>,
  vault: Pick<VaultAdapter, 'readBinary'>,
  seedIndex: SyncIndex
): Promise<DiffResult> {
  const reconciled: DiffResult = {
    uploads: [],
    downloads: [],
    conflicts: [],
    deletesRemote: [...diff.deletesRemote],
    deletesLocal: [...diff.deletesLocal],
    skips: [...diff.skips],
  };

  for (const item of diff.skips) {
    if (item.local && item.remote) {
      seedIndex[item.path] = {
        localMtime: item.local.mtime,
        remoteMtime: item.remote.mtime,
        size: item.local.size,
        md5: item.local.md5 || item.remote.md5,
      };
    }
  }

  const bothSideCandidates: Array<{ bucket: 'upload' | 'download' | 'conflict'; item: SyncActionItem }> = [];

  for (const item of diff.uploads) {
    if (item.local && item.remote) {
      bothSideCandidates.push({ bucket: 'upload', item });
    } else {
      reconciled.uploads.push(item);
    }
  }
  for (const item of diff.downloads) {
    if (item.local && item.remote) {
      bothSideCandidates.push({ bucket: 'download', item });
    } else {
      reconciled.downloads.push(item);
    }
  }
  for (const item of diff.conflicts) {
    if (item.local && item.remote) {
      bothSideCandidates.push({ bucket: 'conflict', item });
    } else {
      reconciled.conflicts.push(item);
    }
  }

  await runWithConcurrency(bothSideCandidates, 3, async ({ bucket, item }) => {
    const local = item.local!;
    const remote = item.remote!;
    const legacy1970 = isLegacy1970Timestamp(remote.mtime, local.mtime);

    if (local.size === remote.size) {
      if (local.size <= RECOVERY_HASH_SIZE_LIMIT) {
        try {
          const [localBuf, remoteBuf] = await Promise.all([
            vault.readBinary(item.path),
            client.downloadFile(remote.fullRemotePath),
          ]);

          if (buffersEqual(localBuf, remoteBuf)) {
            if (legacy1970) {
              reconciled.uploads.push({
                path: item.path,
                action: 'upload',
                local,
                remote,
                reason: 'Repair legacy 1970 remote timestamp',
              });
            } else {
              reconciled.skips.push({
                path: item.path,
                action: 'skip',
                local,
                remote,
                reason: 'Verified identical content',
              });
              seedIndex[item.path] = {
                localMtime: local.mtime,
                remoteMtime: remote.mtime,
                size: local.size,
                md5: remote.md5 || local.md5,
              };
            }
            return;
          }

          // Equal size but differing bytes: preserve safe conflict copy unless file is already a conflict copy
          if (isConflictFilePath(item.path)) {
            if (bucket === 'download') {
              reconciled.downloads.push(item);
            } else {
              reconciled.uploads.push({ ...item, action: 'upload' });
            }
          } else {
            reconciled.conflicts.push({
              path: item.path,
              action: 'conflict',
              local,
              remote,
              reason: 'Content differs during baselineless recovery',
            });
          }
          return;
        } catch {
          // If comparison fails transiently, fall back to safe non-destructive conflict unless nested
          if (isConflictFilePath(item.path)) {
            if (bucket === 'download') reconciled.downloads.push(item);
            else reconciled.uploads.push({ ...item, action: 'upload' });
          } else {
            reconciled.conflicts.push({
              path: item.path,
              action: 'conflict',
              local,
              remote,
              reason: 'Fallback safe conflict when content check errored',
            });
          }
          return;
        }
      }

      // Large files (>10MB) with identical size: skip downloading to prevent mobile OOM
      reconciled.skips.push({
        path: item.path,
        action: 'skip',
        local,
        remote,
        reason: legacy1970
          ? 'Large equal-size file aligned (legacy 1970 timestamp accepted)'
          : 'Large equal-size file skipped during recovery',
      });
      seedIndex[item.path] = {
        localMtime: local.mtime,
        remoteMtime: remote.mtime,
        size: local.size,
        md5: remote.md5 || local.md5,
      };
      return;
    }

    // Sizes differ on both sides
    if (
      local.size <= RECOVERY_HASH_SIZE_LIMIT &&
      remote.size <= RECOVERY_HASH_SIZE_LIMIT &&
      !isConflictFilePath(item.path)
    ) {
      reconciled.conflicts.push({
        path: item.path,
        action: 'conflict',
        local,
        remote,
        reason: 'Baselineless recovery preserved both differing versions',
      });
      return;
    }

    if (bucket === 'upload') {
      reconciled.uploads.push(item);
    } else if (bucket === 'download') {
      reconciled.downloads.push(item);
    } else {
      reconciled.conflicts.push(item);
    }
  });

  return reconciled;
}

export interface RebuildPeerClassification {
  trashPaths: string[];
  preservedPaths: string[];
}

/**
 * After another device runs `mode: 'rebuild'`, distinguishes untouched stale local notes
 * (safe to trash because the rebuilder excluded them) from genuine offline edits/new notes.
 */
export function classifyPeerFilesOnRemoteRebuild(
  localFiles: LocalFileItem[],
  remoteFiles: RemoteFileItem[],
  ignorePatterns: string[],
  oldSyncIndex: SyncIndex
): RebuildPeerClassification {
  const remoteBaseSet = new Set<string>();
  for (const file of remoteFiles) {
    if (!file.isdir && !isIgnored(file.path, ignorePatterns)) {
      remoteBaseSet.add(file.path);
    }
  }

  const trashPaths: string[] = [];
  const preservedPaths: string[] = [];

  for (const local of localFiles) {
    if (isIgnored(local.path, ignorePatterns) || isConflictFilePath(local.path)) {
      continue;
    }
    if (remoteBaseSet.has(local.path)) {
      continue;
    }

    const last = oldSyncIndex[local.path];
    if (last && !isLocalModifiedFromBaseline(local, last)) {
      trashPaths.push(local.path);
    } else {
      preservedPaths.push(local.path);
    }
  }

  return { trashPaths, preservedPaths };
}

/**
 * Moves remote archivable `(conflict-syno-...)` files into `.syno-recovery-backups/<run>/conflicts/<relDir>`
 * using zero-download server-side CopyMove grouped by relative parent directory.
 */
export async function archiveRemoteConflicts(
  client: Pick<SynologyApiClient, 'ensureRemoteFolder' | 'moveFiles'>,
  remoteRoot: string,
  archivable: RemoteFileItem[],
  backupRunName: string
): Promise<number> {
  if (archivable.length === 0) return 0;

  const byRelDir = new Map<string, string[]>();
  for (const item of archivable) {
    const slashIdx = item.path.lastIndexOf('/');
    const relDir = slashIdx !== -1 ? item.path.slice(0, slashIdx) : '';
    const existing = byRelDir.get(relDir);
    if (existing) {
      existing.push(item.fullRemotePath);
    } else {
      byRelDir.set(relDir, [item.fullRemotePath]);
    }
  }

  const verifiedFolders = new Set<string>();
  let movedCount = 0;
  for (const [relDir, paths] of byRelDir.entries()) {
    const targetRel = relDir
      ? `${RECOVERY_BACKUP_DIR}/${backupRunName}/conflicts/${relDir}`
      : `${RECOVERY_BACKUP_DIR}/${backupRunName}/conflicts`;
    const destFolder = await client.ensureRemoteFolder(remoteRoot, targetRel, verifiedFolders);
    await client.moveFiles(paths, destFolder);
    movedCount += paths.length;
  }
  return movedCount;
}

/**
 * Moves all non-system direct top-level children of `remoteRoot` into
 * `.syno-recovery-backups/<run>/snapshot` before rebuilding from the current device.
 */
export async function archiveRemoteTopLevelForRebuild(
  client: Pick<SynologyApiClient, 'ensureRemoteFolder' | 'moveFiles'>,
  remoteRoot: string,
  remoteFiles: RemoteFileItem[],
  backupRunName: string,
  extraExcludes: string[] = [],
  alreadyMovedPaths?: Set<string>
): Promise<number> {
  const excluded = new Set([...RECOVERY_TOP_LEVEL_EXCLUDES, ...extraExcludes]);
  const topLevelPaths: string[] = [];

  for (const item of remoteFiles) {
    if (!item.path || item.path.includes('/')) continue;
    if (excluded.has(item.path)) continue;
    if (alreadyMovedPaths?.has(item.fullRemotePath)) continue;
    topLevelPaths.push(item.fullRemotePath);
  }

  if (topLevelPaths.length === 0) return 0;

  const destFolder = await client.ensureRemoteFolder(
    remoteRoot,
    `${RECOVERY_BACKUP_DIR}/${backupRunName}/snapshot`
  );
  await client.moveFiles(topLevelPaths, destFolder);
  return topLevelPaths.length;
}

export async function readRecoveryMeta(
  client: Pick<SynologyApiClient, 'getRemoteFileInfo' | 'downloadFile'>,
  remoteRoot: string
): Promise<RecoveryMeta | null> {
  const cleanRoot = remoteRoot.replace(/\/+$/, '');
  const metaPath = `${cleanRoot}/${RECOVERY_META_FILENAME}`;
  const info = await client.getRemoteFileInfo(metaPath).catch(() => null);
  if (!info) return null;

  try {
    const buf = await client.downloadFile(metaPath);
    const parsed = JSON.parse(new TextDecoder().decode(buf)) as Partial<RecoveryMeta> | null;
    if (
      !parsed ||
      typeof parsed.recoveryEpoch !== 'string' ||
      (parsed.mode !== 'align' && parsed.mode !== 'rebuild') ||
      typeof parsed.cleanedConflictsAt !== 'number'
    ) {
      return null;
    }
    return {
      recoveryEpoch: parsed.recoveryEpoch,
      mode: parsed.mode,
      cleanedConflictsAt: parsed.cleanedConflictsAt,
    };
  } catch {
    return null;
  }
}

export async function writeRecoveryMeta(
  client: Pick<SynologyApiClient, 'uploadFile'>,
  remoteRoot: string,
  meta: RecoveryMeta
): Promise<void> {
  const cleanRoot = remoteRoot.replace(/\/+$/, '');
  const encoded = new TextEncoder().encode(JSON.stringify(meta, null, 2));
  await client.uploadFile(cleanRoot, RECOVERY_META_FILENAME, encoded.buffer, Date.now());
}
