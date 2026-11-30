import { describe, it, expect, vi } from 'vitest';
import {
  archiveRemoteConflicts,
  archiveRemoteTopLevelForRebuild,
  classifyPeerFilesOnRemoteRebuild,
  filterStaleRemoteConflicts,
  readRecoveryMeta,
  reconcileBaselineFreeDiff,
  writeRecoveryMeta,
} from '../src/sync/recovery-manager';
import { computeDiff } from '../src/sync/diff-engine';
import { LocalFileItem, RecoveryMeta, RemoteFileItem, SyncIndex } from '../src/types';
import { SynologyApiClient } from '../src/syno/api-client';
import { VaultAdapter } from '../src/sync/sync-manager';

const T_BASE = 1796000000000;
const T_NEWER = T_BASE + 60_000;
const LEGACY_1970 = 1794000000; // ms value falling under 1970-01-21

function buf(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

describe('recovery-manager (v1.3.8)', () => {
  it('blocks stale historical conflict copies bounced back by old clients while allowing newer ones', () => {
    const cleanedAt = Date.UTC(2026, 10, 30, 8, 0, 0);
    const localFiles: LocalFileItem[] = [{ path: 'note.md', mtime: T_BASE, size: 10 }];
    const remoteFiles: RemoteFileItem[] = [
      { path: 'note.md', fullRemotePath: '/v/note.md', isdir: false, mtime: T_BASE, size: 10 },
      {
        path: 'note (conflict-syno-2026-10-29T18-03-51).md',
        fullRemotePath: '/v/note (conflict-syno-2026-10-29T18-03-51).md',
        isdir: false,
        mtime: T_BASE,
        size: 10,
      },
      {
        path: 'note (conflict-syno-2026-12-01T10-00-00).md',
        fullRemotePath: '/v/note (conflict-syno-2026-12-01T10-00-00).md',
        isdir: false,
        mtime: T_NEWER,
        size: 12,
      },
    ];

    const res = filterStaleRemoteConflicts(remoteFiles, localFiles, {}, cleanedAt);
    expect(res.rejectedPaths).toEqual(['note (conflict-syno-2026-10-29T18-03-51).md']);
    expect(res.filteredRemoteFiles.map((f) => f.path)).toEqual([
      'note.md',
      'note (conflict-syno-2026-12-01T10-00-00).md',
    ]);
  });

  it('reconciles baselineless diff with byte checks: skips identical, heals 1970, preserves conflicts, skips >10MB equal size', async () => {
    const contents: Record<string, string> = {
      'same.md': 'exact same body',
      'diff-equal-size.md': 'local-A',
      'remote-same-1970.md': 'unchanged-1970-note',
    };
    const remoteContents: Record<string, string> = {
      '/v/same.md': 'exact same body',
      '/v/diff-equal-size.md': 'remot-B',
      '/v/remote-same-1970.md': 'unchanged-1970-note',
      '/v/diff-size.md': 'longer remote edit from NAS',
    };

    const localFiles: LocalFileItem[] = [
      { path: 'same.md', mtime: T_NEWER, size: buf(contents['same.md']).byteLength },
      {
        path: 'diff-equal-size.md',
        mtime: T_BASE,
        size: buf(contents['diff-equal-size.md']).byteLength,
      },
      {
        path: 'remote-same-1970.md',
        mtime: T_BASE,
        size: buf(contents['remote-same-1970.md']).byteLength,
      },
      { path: 'diff-size.md', mtime: T_BASE, size: 10 },
      { path: 'large-video.mp4', mtime: T_NEWER, size: 12 * 1024 * 1024 },
      { path: 'local-only.md', mtime: T_BASE, size: 5 },
    ];

    const remoteFiles: RemoteFileItem[] = [
      {
        path: 'same.md',
        fullRemotePath: '/v/same.md',
        isdir: false,
        mtime: T_BASE,
        size: buf(remoteContents['/v/same.md']).byteLength,
      },
      {
        path: 'diff-equal-size.md',
        fullRemotePath: '/v/diff-equal-size.md',
        isdir: false,
        mtime: T_NEWER,
        size: buf(remoteContents['/v/diff-equal-size.md']).byteLength,
      },
      {
        path: 'remote-same-1970.md',
        fullRemotePath: '/v/remote-same-1970.md',
        isdir: false,
        mtime: LEGACY_1970,
        size: buf(remoteContents['/v/remote-same-1970.md']).byteLength,
      },
      {
        path: 'diff-size.md',
        fullRemotePath: '/v/diff-size.md',
        isdir: false,
        mtime: T_NEWER,
        size: buf(remoteContents['/v/diff-size.md']).byteLength,
      },
      {
        path: 'large-video.mp4',
        fullRemotePath: '/v/large-video.mp4',
        isdir: false,
        mtime: T_BASE,
        size: 12 * 1024 * 1024,
      },
      {
        path: 'remote-only.md',
        fullRemotePath: '/v/remote-only.md',
        isdir: false,
        mtime: T_BASE,
        size: 8,
      },
    ];

    const mockVault: Pick<VaultAdapter, 'readBinary'> = {
      readBinary: vi.fn(async (p: string) => buf(contents[p])),
    };
    const mockClient: Pick<SynologyApiClient, 'downloadFile'> = {
      downloadFile: vi.fn(async (fp: string) => buf(remoteContents[fp])),
    };

    const rawDiff = computeDiff(localFiles, remoteFiles, [], {});
    const seedIndex: SyncIndex = {};
    const reconciled = await reconcileBaselineFreeDiff(rawDiff, mockClient, mockVault, seedIndex);

    expect(reconciled.uploads.map((u) => u.path).sort()).toEqual([
      'local-only.md',
      'remote-same-1970.md',
    ]);
    expect(reconciled.downloads.map((d) => d.path)).toEqual(['remote-only.md']);
    expect(reconciled.conflicts.map((c) => c.path).sort()).toEqual([
      'diff-equal-size.md',
      'diff-size.md',
    ]);
    expect(reconciled.skips.map((s) => s.path).sort()).toEqual(['large-video.mp4', 'same.md']);
    expect(seedIndex['same.md']).toBeDefined();
    expect(seedIndex['large-video.mp4']).toBeDefined();
    // Large video (>10MB) must never be downloaded or read during content check
    expect(mockClient.downloadFile).not.toHaveBeenCalledWith('/v/large-video.mp4');
  });

  it('classifies peer local-only files after rebuild to trash stale deletions while keeping offline edits', () => {
    const oldIndex: SyncIndex = {
      'kept.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 10 },
      'deleted-on-rebuilder.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 20 },
      'edited-offline.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 30 },
    };
    const localFiles: LocalFileItem[] = [
      { path: 'kept.md', mtime: T_BASE, size: 10 },
      { path: 'deleted-on-rebuilder.md', mtime: T_BASE, size: 20 },
      { path: 'edited-offline.md', mtime: T_NEWER, size: 45 },
      { path: 'brand-new-offline.md', mtime: T_NEWER, size: 15 },
    ];
    const remoteFiles: RemoteFileItem[] = [
      { path: 'kept.md', fullRemotePath: '/v/kept.md', isdir: false, mtime: T_BASE, size: 10 },
    ];

    const res = classifyPeerFilesOnRemoteRebuild(localFiles, remoteFiles, [], oldIndex);
    expect(res.trashPaths).toEqual(['deleted-on-rebuilder.md']);
    expect(res.preservedPaths.sort()).toEqual(['brand-new-offline.md', 'edited-offline.md']);
  });

  it('archives remote conflicts preserving relative folders and archives top-level entries safely during rebuild', async () => {
    const ensureRemoteFolder = vi.fn(async (root: string, rel: string) => `${root}/${rel}`);
    const moveFiles = vi.fn().mockResolvedValue(undefined);
    const client = { ensureRemoteFolder, moveFiles };

    const archivable: RemoteFileItem[] = [
      {
        path: 'a (conflict-syno-2026-10-26T14-24-36).md',
        fullRemotePath: '/v/a (conflict-syno-2026-10-26T14-24-36).md',
        isdir: false,
        mtime: T_BASE,
        size: 10,
      },
      {
        path: 'sub/b (conflict-syno-2026-10-26T14-24-36).md',
        fullRemotePath: '/v/sub/b (conflict-syno-2026-10-26T14-24-36).md',
        isdir: false,
        mtime: T_BASE,
        size: 10,
      },
    ];

    const movedConflicts = await archiveRemoteConflicts(client, '/v', archivable, '20261130-080000');
    expect(movedConflicts).toBe(2);
    expect(ensureRemoteFolder).toHaveBeenCalledWith(
      '/v',
      '.syno-recovery-backups/20261130-080000/conflicts',
      expect.any(Set)
    );
    expect(ensureRemoteFolder).toHaveBeenCalledWith(
      '/v',
      '.syno-recovery-backups/20261130-080000/conflicts/sub',
      expect.any(Set)
    );
    expect(moveFiles).toHaveBeenCalledTimes(2);

    const allRemoteFiles: RemoteFileItem[] = [
      ...archivable,
      { path: 'sub', fullRemotePath: '/v/sub', isdir: true, mtime: T_BASE, size: 0 },
      { path: 'note.md', fullRemotePath: '/v/note.md', isdir: false, mtime: T_BASE, size: 10 },
      {
        path: '.syno-recovery-backups',
        fullRemotePath: '/v/.syno-recovery-backups',
        isdir: true,
        mtime: T_BASE,
        size: 0,
      },
      {
        path: '.obsidian',
        fullRemotePath: '/v/.obsidian',
        isdir: true,
        mtime: T_BASE,
        size: 0,
      },
    ];

    moveFiles.mockClear();
    const alreadyMoved = new Set(['/v/a (conflict-syno-2026-10-26T14-24-36).md']);
    const movedRoot = await archiveRemoteTopLevelForRebuild(
      client,
      '/v',
      allRemoteFiles,
      '20261130-080000',
      ['.obsidian'],
      alreadyMoved
    );

    expect(movedRoot).toBe(2);
    expect(moveFiles).toHaveBeenCalledWith(
      ['/v/sub', '/v/note.md'],
      '/v/.syno-recovery-backups/20261130-080000/snapshot'
    );
  });

  it('reads and writes .syno-sync-meta.json cleanly and returns null when missing or malformed', async () => {
    const meta: RecoveryMeta = {
      recoveryEpoch: '20261130-080000-abcd',
      mode: 'align',
      cleanedConflictsAt: T_BASE,
    };

    const uploadFile = vi.fn().mockResolvedValue(undefined);
    await writeRecoveryMeta({ uploadFile }, '/v/', meta);
    expect(uploadFile).toHaveBeenCalledWith(
      '/v',
      '.syno-sync-meta.json',
      expect.any(ArrayBuffer),
      expect.any(Number)
    );

    const uploadedBuf = uploadFile.mock.calls[0][2] as ArrayBuffer;
    const readOk = await readRecoveryMeta(
      {
        getRemoteFileInfo: vi.fn().mockResolvedValue({ mtime: T_BASE, size: uploadedBuf.byteLength }),
        downloadFile: vi.fn().mockResolvedValue(uploadedBuf),
      },
      '/v'
    );
    expect(readOk).toEqual(meta);

    const readMissing = await readRecoveryMeta(
      {
        getRemoteFileInfo: vi.fn().mockResolvedValue(null),
        downloadFile: vi.fn(),
      },
      '/v'
    );
    expect(readMissing).toBeNull();
  });
});
