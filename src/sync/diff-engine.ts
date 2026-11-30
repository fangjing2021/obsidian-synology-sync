import { LocalFileItem, RemoteFileItem, DiffResult, SyncIndex, SyncIndexEntry } from '../types';
import { isConflictFilePath } from './conflict-cleaner';

export const RECOVERY_SYSTEM_IGNORE_PATTERNS = [
  '.syno-recovery-backups/**',
  '.syno-sync-meta.json',
];

function globToRegExpSource(pattern: string): string {
  return pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\/\*\*\//g, '___SLASH_DOUBLE_STAR_SLASH___')
    .replace(/\*\*/g, '___DOUBLE_STAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/___SLASH_DOUBLE_STAR_SLASH___/g, '(?:/|/.*/)')
    .replace(/___DOUBLE_STAR___/g, '.*');
}

function globToRegExp(pattern: string): RegExp {
  return new RegExp(`^${globToRegExpSource(pattern)}$`);
}

export function isIgnored(path: string, ignorePatterns: string[]): boolean {
  const normalizedPath = path.replace(/\\/g, '/').replace(/^\/+/, '');
  const basename = normalizedPath.split('/').pop() || '';

  for (const pattern of ignorePatterns) {
    if (!pattern || pattern.trim() === '') continue;
    const cleanPattern = pattern.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanPattern) continue;

    // Directory patterns: e.g. "folder/**", ".git/**", ".cache/", "/archive/"
    if (cleanPattern.endsWith('/**') || cleanPattern.endsWith('/')) {
      const dirPrefix = cleanPattern.replace(/(\/\*\*|\/)$/, '');
      if (!dirPrefix) {
        continue;
      }
      const dirSource = globToRegExpSource(dirPrefix);
      // Single-segment folder rule matches at root or any nesting depth; path-qualified rule matches from vault root
      const dirRegex = dirPrefix.includes('/')
        ? new RegExp(`^${dirSource}(?:$|/)`)
        : new RegExp(`(?:^|/)${dirSource}(?:$|/)`);
      if (dirRegex.test(normalizedPath)) {
        return true;
      }
      continue;
    }

    // Wildcard patterns (*, **, ?): e.g. "*.tmp", "._*", "prefix*", "folder/*.md"
    if (cleanPattern.includes('*') || cleanPattern.includes('?')) {
      const regex = globToRegExp(cleanPattern);
      if (cleanPattern.includes('/')) {
        if (regex.test(normalizedPath)) return true;
      } else {
        if (regex.test(basename) || regex.test(normalizedPath)) return true;
      }
      continue;
    }

    // Literal exact match (no wildcards, no trailing slash)
    if (cleanPattern.includes('/')) {
      if (normalizedPath === cleanPattern) return true;
    } else {
      if (basename === cleanPattern) return true;
    }
  }
  return false;
}

const LEGACY_1970_MS_UPPER_BOUND = 1e10;
const YEAR_2000_SEC = 946684800;

/**
 * Normalize millisecond Unix timestamp to integer seconds for +-2s tolerance comparison.
 * Internal contract requires all mtime values to be in milliseconds.
 */
export function toSeconds(mtimeMs: number): number {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return 0;
  return Math.floor(mtimeMs / 1000);
}

/**
 * Detects pre-v1.3.5 seconds-as-ms legacy 1970 remote timestamps when local timestamp is modern (>= year 2000).
 */
export function isLegacy1970Timestamp(remoteMtimeMs: number, localMtimeMs: number): boolean {
  return (
    remoteMtimeMs > 0 &&
    remoteMtimeMs < LEGACY_1970_MS_UPPER_BOUND &&
    toSeconds(localMtimeMs) >= YEAR_2000_SEC
  );
}

/**
 * Checks whether a local file was edited or resized relative to its last baseline record.
 */
export function isLocalModifiedFromBaseline(
  local: Pick<LocalFileItem, 'mtime' | 'size'>,
  last: Pick<SyncIndexEntry, 'localMtime' | 'size'>
): boolean {
  const localMtimeSec = toSeconds(local.mtime);
  const lastLocalMtimeSec = toSeconds(last.localMtime);
  return Math.abs(localMtimeSec - lastLocalMtimeSec) > 2 || local.size !== last.size;
}

function pushDivergence(
  result: DiffResult,
  path: string,
  local: LocalFileItem,
  remote: RemoteFileItem,
  reason: string
): void {
  // Never generate nested "(conflict-syno-A) (conflict-syno-B)" copies on existing conflict files
  if (isConflictFilePath(path)) {
    const localSec = toSeconds(local.mtime);
    const remoteSec = toSeconds(remote.mtime);
    if (localSec > remoteSec || (localSec === remoteSec && local.size >= remote.size)) {
      result.uploads.push({
        path,
        action: 'upload',
        local,
        remote,
        reason: 'Converge conflict copy without nesting',
      });
    } else {
      result.downloads.push({
        path,
        action: 'download',
        local,
        remote,
        reason: 'Converge conflict copy without nesting',
      });
    }
    return;
  }

  result.conflicts.push({ path, action: 'conflict', local, remote, reason });
}

export function computeDiff(
  localFiles: LocalFileItem[],
  remoteFiles: RemoteFileItem[],
  ignorePatterns: string[],
  lastSyncIndex?: SyncIndex
): DiffResult {
  const result: DiffResult = {
    uploads: [],
    downloads: [],
    conflicts: [],
    deletesRemote: [],
    deletesLocal: [],
    skips: [],
  };

  const localMap = new Map<string, LocalFileItem>();
  for (const f of localFiles) {
    if (!isIgnored(f.path, ignorePatterns)) {
      localMap.set(f.path, f);
    }
  }

  const remoteMap = new Map<string, RemoteFileItem>();
  for (const f of remoteFiles) {
    if (!f.isdir && !isIgnored(f.path, ignorePatterns)) {
      remoteMap.set(f.path, f);
    }
  }

  // 1. Process Local Files
  for (const [path, local] of localMap.entries()) {
    const remote = remoteMap.get(path);
    const last = lastSyncIndex?.[path];

    if (!remote) {
      // Local exists, Remote does not exist
      if (last) {
        const localModified = isLocalModifiedFromBaseline(local, last);

        if (!localModified) {
          result.deletesLocal.push({ path, action: 'delete_local', local, reason: 'Deleted on remote' });
        } else {
          result.uploads.push({ path, action: 'upload', local, reason: 'Modified locally after remote deletion' });
        }
      } else {
        result.uploads.push({ path, action: 'upload', local, reason: 'New local file' });
      }
    } else {
      // Both Local and Remote exist
      if (local.md5 && remote.md5 && local.md5 === remote.md5) {
        result.skips.push({ path, action: 'skip', local, remote, reason: 'Identical MD5' });
        continue;
      }

      const localMtimeSec = toSeconds(local.mtime);
      const remoteMtimeSec = toSeconds(remote.mtime);

      if (last) {
        // Auto-heal unchanged <= v1.3.4 1970 NAS timestamps instead of triggering false downloads/conflicts
        if (isLegacy1970Timestamp(remote.mtime, local.mtime) && remote.size === last.size) {
          result.uploads.push({
            path,
            action: 'upload',
            local,
            remote,
            reason: 'Repair legacy 1970 remote timestamp',
          });
          continue;
        }

        // 3-way comparison against last sync baseline
        const lastRemoteMtimeSec = toSeconds(last.remoteMtime);

        const localChanged =
          isLocalModifiedFromBaseline(local, last) &&
          !(local.md5 && last.md5 && local.md5 === last.md5);

        const remoteChanged =
          (Math.abs(remoteMtimeSec - lastRemoteMtimeSec) > 2 || remote.size !== last.size) &&
          !(remote.md5 && last.md5 && remote.md5 === last.md5);

        if (!localChanged && !remoteChanged) {
          result.skips.push({ path, action: 'skip', local, remote, reason: 'Neither modified since last sync' });
        } else if (localChanged && !remoteChanged) {
          result.uploads.push({ path, action: 'upload', local, remote, reason: 'Local modified since last sync' });
        } else if (!localChanged && remoteChanged) {
          result.downloads.push({ path, action: 'download', local, remote, reason: 'Remote modified since last sync' });
        } else {
          if (Math.abs(localMtimeSec - remoteMtimeSec) <= 2 && local.size === remote.size) {
            result.skips.push({ path, action: 'skip', local, remote, reason: 'Both modified to identical size and timestamp' });
          } else {
            pushDivergence(result, path, local, remote, 'Concurrent modification on both sides');
          }
        }
      } else {
        // Fallback: 2-way comparison (first sync without index)
        if (isLegacy1970Timestamp(remote.mtime, local.mtime)) {
          result.uploads.push({
            path,
            action: 'upload',
            local,
            remote,
            reason: 'Repair legacy 1970 remote timestamp',
          });
        } else if (localMtimeSec > remoteMtimeSec + 2) {
          result.uploads.push({ path, action: 'upload', local, remote, reason: 'Local newer' });
        } else if (remoteMtimeSec > localMtimeSec + 2) {
          result.downloads.push({ path, action: 'download', local, remote, reason: 'Remote newer' });
        } else {
          if (local.md5 && remote.md5) {
            pushDivergence(result, path, local, remote, 'Concurrent modification');
          } else {
            if (local.size !== remote.size) {
              pushDivergence(result, path, local, remote, 'Concurrent modification');
            } else {
              result.skips.push({ path, action: 'skip', local, remote, reason: 'Same mtime and size (assumed unchanged)' });
            }
          }
        }
      }
    }
  }

  // 2. Process Remote-only Files
  for (const [path, remote] of remoteMap.entries()) {
    if (localMap.has(path)) continue;
    const last = lastSyncIndex?.[path];

    if (last) {
      const remoteMtimeSec = toSeconds(remote.mtime);
      const lastRemoteMtimeSec = toSeconds(last.remoteMtime);
      const remoteModified = Math.abs(remoteMtimeSec - lastRemoteMtimeSec) > 2 || remote.size !== last.size;

      if (!remoteModified) {
        result.deletesRemote.push({ path, action: 'delete_remote', remote, reason: 'Deleted on local' });
      } else {
        result.downloads.push({ path, action: 'download', remote, reason: 'Modified on remote after local deletion' });
      }
    } else {
      result.downloads.push({ path, action: 'download', remote, reason: 'New remote file' });
    }
  }

  return result;
}

export function normalizeRemoteScope(remotePath: string | undefined): string {
  return (remotePath || '').trim().replace(/\/+$/, '');
}

export function resolveSyncIndexForScope(
  savedIndex: SyncIndex | undefined,
  savedScope: string | undefined,
  currentRemotePath: string | undefined
): { syncIndex: SyncIndex; scope: string; reset: boolean } {
  const currentScope = normalizeRemoteScope(currentRemotePath);
  const cleanSavedScope = normalizeRemoteScope(savedScope);
  if (cleanSavedScope && cleanSavedScope !== currentScope) {
    return { syncIndex: {}, scope: currentScope, reset: true };
  }
  return { syncIndex: savedIndex || {}, scope: currentScope, reset: false };
}

export function shouldResetLegacyIndex(
  savedIndex: SyncIndex | undefined,
  savedScope: string | undefined
): boolean {
  const hasEntries = Boolean(savedIndex && Object.keys(savedIndex).length > 0);
  const hasScope = normalizeRemoteScope(savedScope).length > 0;
  return hasEntries && !hasScope;
}

export function isSuspiciousMassLocalDeletion(
  remoteFileCount: number,
  trackedLocalCount: number,
  deletesLocalCount: number
): boolean {
  return remoteFileCount === 0 && trackedLocalCount >= 2 && deletesLocalCount >= trackedLocalCount;
}
