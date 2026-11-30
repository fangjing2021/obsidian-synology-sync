import { LocalFileItem, RemoteFileItem } from '../types';

const CONFLICT_SUFFIX_RE = /(?: \(conflict-syno-[^)]+\))+$/;
const CONFLICT_TAG_PRESENT_RE = / \(conflict-syno-[^)]+\)$/;
const CONFLICT_TIMESTAMP_TAG_RE =
  / \(conflict-syno-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})\)/g;

interface SplitPath {
  dir: string;
  stem: string;
  ext: string;
}

function splitPathParts(filePath: string): SplitPath {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const slashIdx = normalized.lastIndexOf('/');
  const dir = slashIdx !== -1 ? normalized.slice(0, slashIdx + 1) : '';
  const fileName = slashIdx !== -1 ? normalized.slice(slashIdx + 1) : normalized;
  const extIdx = fileName.lastIndexOf('.');
  const stem = extIdx > 0 ? fileName.slice(0, extIdx) : fileName;
  const ext = extIdx > 0 ? fileName.slice(extIdx) : '';
  return { dir, stem, ext };
}

/**
 * Returns true when a file path carries one or more trailing `(conflict-syno-...)` markers.
 */
export function isConflictFilePath(filePath: string): boolean {
  const { stem } = splitPathParts(filePath);
  return CONFLICT_TAG_PRESENT_RE.test(stem);
}

/**
 * Strips all trailing `(conflict-syno-...)` markers greedily to recover the original note path.
 */
export function stripConflictSuffixes(filePath: string): string {
  const { dir, stem, ext } = splitPathParts(filePath);
  const cleanStem = stem.replace(CONFLICT_SUFFIX_RE, '');
  return `${dir}${cleanStem}${ext}`;
}

/**
 * Parses the UTC millisecond timestamp encoded in `(conflict-syno-YYYY-MM-DDTHH-MM-SS)`.
 * When nested markers exist, returns the latest valid marker timestamp.
 */
export function parseConflictTimestampMs(filePath: string): number | null {
  if (!isConflictFilePath(filePath)) return null;
  const { stem } = splitPathParts(filePath);
  CONFLICT_TIMESTAMP_TAG_RE.lastIndex = 0;

  let latestMs: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = CONFLICT_TIMESTAMP_TAG_RE.exec(stem)) !== null) {
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    const hh = Number(match[4]);
    const mm = Number(match[5]);
    const ss = Number(match[6]);

    const dt = new Date(Date.UTC(y, m - 1, d, hh, mm, ss));
    if (
      dt.getUTCFullYear() !== y ||
      dt.getUTCMonth() !== m - 1 ||
      dt.getUTCDate() !== d ||
      dt.getUTCHours() !== hh ||
      dt.getUTCMinutes() !== mm ||
      dt.getUTCSeconds() !== ss
    ) {
      continue;
    }

    const ms = dt.getTime();
    if (latestMs === null || ms > latestMs) {
      latestMs = ms;
    }
  }
  return latestMs;
}

/**
 * Fast byte-for-byte equality comparison for two binary buffers.
 */
export function buffersEqual(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const va = new Uint8Array(a);
  const vb = new Uint8Array(b);
  for (let i = 0; i < va.length; i++) {
    if (va[i] !== vb[i]) return false;
  }
  return true;
}

/**
 * Computes a SHA-256 hex digest using WebCrypto with a deterministic fallback.
 */
export async function computeContentHash(buffer: ArrayBuffer): Promise<string> {
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  // Deterministic 64-bit FNV-1a + length fallback if subtle crypto is unavailable
  const bytes = new Uint8Array(buffer);
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= bytes[bytes.length - 1 - i];
    h2 = Math.imul(h2, 0x01000193);
  }
  return `fnv:${bytes.length}:${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}`;
}

export interface LocalConflictCleanupPlan {
  totalConflictCount: number;
  identicalCount: number;
  uniqueDiffSnapshotCount: number;
  diffBasePaths: string[];
  trashPaths: string[];
  keptOrphanPaths: string[];
}

/**
 * Groups local `(conflict-syno-...)` files by original note path and deduplicates them
 * via SHA-256 without discarding orphan backups when no base note exists on either side.
 */
export async function planLocalConflictCleanup(
  localFiles: LocalFileItem[],
  remoteBasePaths: Set<string>,
  readBinary: (path: string) => Promise<ArrayBuffer>
): Promise<LocalConflictCleanupPlan> {
  const localFileMap = new Map<string, LocalFileItem>();
  const localBaseSet = new Set<string>();
  const groups = new Map<string, LocalFileItem[]>();
  let totalConflictCount = 0;

  for (const file of localFiles) {
    localFileMap.set(file.path, file);
    if (isConflictFilePath(file.path)) {
      totalConflictCount++;
      const basePath = stripConflictSuffixes(file.path);
      const list = groups.get(basePath);
      if (list) {
        list.push(file);
      } else {
        groups.set(basePath, [file]);
      }
    } else {
      localBaseSet.add(file.path);
    }
  }

  const trashPaths: string[] = [];
  const keptOrphanPaths: string[] = [];
  const diffBasePaths: string[] = [];
  let identicalCount = 0;
  let uniqueDiffSnapshotCount = 0;

  const getContentKey = async (file: LocalFileItem): Promise<string> => {
    const buf = await readBinary(file.path);
    return await computeContentHash(buf);
  };

  for (const [basePath, group] of groups.entries()) {
    const hasBaseOnEitherSide = localBaseSet.has(basePath) || remoteBasePaths.has(basePath);

    if (!hasBaseOnEitherSide) {
      // Orphan conflicts: deduplicate identical clones, preserve latest 1 copy per unique content in place
      const sorted = [...group].sort(
        (a, b) => b.mtime - a.mtime || a.path.length - b.path.length
      );
      const seenHashes = new Set<string>();
      const sizeCounts = new Map<number, number>();
      for (const item of sorted) {
        sizeCounts.set(item.size, (sizeCounts.get(item.size) || 0) + 1);
      }

      for (const item of sorted) {
        if ((sizeCounts.get(item.size) || 0) <= 1) {
          keptOrphanPaths.push(item.path);
          continue;
        }
        const hash = await getContentKey(item);
        if (seenHashes.has(hash)) {
          trashPaths.push(item.path);
        } else {
          seenHashes.add(hash);
          keptOrphanPaths.push(item.path);
        }
      }
      continue;
    }

    const localBase = localFileMap.get(basePath);
    const hasSiblingMatchingBaseSize =
      localBase !== undefined && group.some((item) => item.size === localBase.size);
    const baseHash =
      localBase && hasSiblingMatchingBaseSize ? await getContentKey(localBase) : null;

    const sizeCounts = new Map<number, number>();
    for (const item of group) {
      sizeCounts.set(item.size, (sizeCounts.get(item.size) || 0) + 1);
    }

    const uniqueNonBaseKeys = new Set<string>();
    for (const item of group) {
      const needsHash =
        (localBase !== undefined && item.size === localBase.size) ||
        (sizeCounts.get(item.size) || 0) >= 2;
      const contentKey = needsHash ? await getContentKey(item) : `size:${item.size}`;

      trashPaths.push(item.path);
      if (baseHash !== null && contentKey === baseHash) {
        identicalCount++;
      } else {
        uniqueNonBaseKeys.add(contentKey);
      }
    }

    if (uniqueNonBaseKeys.size > 0) {
      uniqueDiffSnapshotCount += uniqueNonBaseKeys.size;
      diffBasePaths.push(basePath);
    }
  }

  return {
    totalConflictCount,
    identicalCount,
    uniqueDiffSnapshotCount,
    diffBasePaths,
    trashPaths,
    keptOrphanPaths,
  };
}

export interface RemoteConflictPartition {
  archivable: RemoteFileItem[];
  orphans: RemoteFileItem[];
  remoteBasePaths: Set<string>;
}

/**
 * Separates remote conflict files into safely archivable copies vs orphan copies
 * whose original base file exists neither locally nor on the NAS.
 */
export function partitionRemoteConflicts(
  remoteFiles: RemoteFileItem[],
  localBasePaths: Set<string>
): RemoteConflictPartition {
  const remoteBasePaths = new Set<string>();
  const remoteConflicts: RemoteFileItem[] = [];

  for (const file of remoteFiles) {
    if (file.isdir) continue;
    if (isConflictFilePath(file.path)) {
      remoteConflicts.push(file);
    } else {
      remoteBasePaths.add(file.path);
    }
  }

  const archivable: RemoteFileItem[] = [];
  const orphans: RemoteFileItem[] = [];
  for (const conflict of remoteConflicts) {
    const basePath = stripConflictSuffixes(conflict.path);
    if (localBasePaths.has(basePath) || remoteBasePaths.has(basePath)) {
      archivable.push(conflict);
    } else {
      orphans.push(conflict);
    }
  }

  return { archivable, orphans, remoteBasePaths };
}
