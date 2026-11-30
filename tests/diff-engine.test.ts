import { describe, it, expect } from 'vitest';
import {
  computeDiff,
  isIgnored,
  isSuspiciousMassLocalDeletion,
  normalizeRemoteScope,
  resolveSyncIndexForScope,
  shouldResetLegacyIndex,
} from '../src/sync/diff-engine';
import { LocalFileItem, RemoteFileItem } from '../src/types';

const T_BASE = 1730000000000;
const T_NEWER = 1730000010000;

describe('DiffEngine', () => {
  it('should ignore matching paths correctly', () => {
    const patterns = ['.DS_Store', '.obsidian/workspace.json', '*.tmp'];
    expect(isIgnored('.DS_Store', patterns)).toBe(true);
    expect(isIgnored('folder/.DS_Store', patterns)).toBe(true);
    expect(isIgnored('.obsidian/workspace.json', patterns)).toBe(true);
    expect(isIgnored('notes/note.md.tmp', patterns)).toBe(true);
    expect(isIgnored('notes/note.md', patterns)).toBe(false);
  });

  it('should ignore directory wildcard patterns like /**', () => {
    const patterns = ['.obsidian/cache/**'];
    expect(isIgnored('.obsidian/cache', patterns)).toBe(true);
    expect(isIgnored('.obsidian/cache/data.json', patterns)).toBe(true);
    expect(isIgnored('.obsidian/cache/sub/data.json', patterns)).toBe(true);
    expect(isIgnored('.obsidian/app.json', patterns)).toBe(false);
  });

  it('should ignore directory patterns with trailing slashes', () => {
    const patterns = ['.obsidian/cache/', '/archive/'];
    expect(isIgnored('.obsidian/cache/abc.json', patterns)).toBe(true);
    expect(isIgnored('.obsidian/cache', patterns)).toBe(true);
    expect(isIgnored('archive/notes.md', patterns)).toBe(true);
    expect(isIgnored('folder/archive/notes.md', patterns)).toBe(true);
    expect(isIgnored('archive', patterns)).toBe(true);
    expect(isIgnored('notes.md', patterns)).toBe(false);
  });

  it('should ignore AppleDouble files matching ._*', () => {
    const patterns = ['._*'];
    expect(isIgnored('._test.md', patterns)).toBe(true);
    expect(isIgnored('folder/._test.md', patterns)).toBe(true);
    expect(isIgnored('notes/sub/._image.png', patterns)).toBe(true);
    expect(isIgnored('test.md', patterns)).toBe(false);
    expect(isIgnored('folder/test.md', patterns)).toBe(false);
  });

  it('should support flexible globs without false directory over-matching (P2-10)', () => {
    const patterns = ['folder/*.md', 'draft-*', 'notes/**/temp-?.md', 'test'];
    expect(isIgnored('folder/a.md', patterns)).toBe(true);
    expect(isIgnored('folder/sub/a.md', patterns)).toBe(false);
    expect(isIgnored('other/folder/a.md', patterns)).toBe(false);

    expect(isIgnored('draft-note.md', patterns)).toBe(true);
    expect(isIgnored('sub/draft-note.md', patterns)).toBe(true);
    expect(isIgnored('sub/final-draft-note.md', patterns)).toBe(false);

    expect(isIgnored('notes/temp-1.md', patterns)).toBe(true);
    expect(isIgnored('notes/sub/temp-a.md', patterns)).toBe(true);
    expect(isIgnored('notes/sub/temp-12.md', patterns)).toBe(false);

    // Exact filename 'test' should match file 'test' or 'dir/test', not unrelated 'test/foo.md'
    expect(isIgnored('test', patterns)).toBe(true);
    expect(isIgnored('dir/test', patterns)).toBe(true);
    expect(isIgnored('test/foo.md', patterns)).toBe(false);
    expect(isIgnored('dir/test/foo.md', patterns)).toBe(false);

    // Directory entries queried with trailing '/' should ignore folder patterns but not bare filename literals
    expect(isIgnored('archive/', ['archive'])).toBe(false);
    expect(isIgnored('archive/', ['archive/'])).toBe(true);
    expect(isIgnored('archive/', ['archive/**'])).toBe(true);
    expect(isIgnored('notes/note.md', ['/'])).toBe(false);
  });

  it('should filter out ignored files in computeDiff', () => {
    const patterns = ['*.tmp', '.DS_Store'];
    const local: LocalFileItem[] = [
      { path: 'test.md', mtime: T_BASE, size: 50 },
      { path: '.DS_Store', mtime: T_BASE, size: 50 },
      { path: 'note.tmp', mtime: T_BASE, size: 50 },
    ];
    const remote: RemoteFileItem[] = [
      { path: 'remote.tmp', fullRemotePath: '/remote.tmp', isdir: false, mtime: T_BASE, size: 50 },
    ];
    const diff = computeDiff(local, remote, patterns);

    expect(diff.uploads).toHaveLength(1);
    expect(diff.uploads[0].path).toBe('test.md');
    expect(diff.downloads).toHaveLength(0);
    expect(diff.conflicts).toHaveLength(0);
    expect(diff.skips).toHaveLength(0);
  });

  it('should ignore remote directories', () => {
    const local: LocalFileItem[] = [];
    const remote: RemoteFileItem[] = [
      { path: 'subfolder', fullRemotePath: '/subfolder', isdir: true, mtime: T_BASE, size: 0 },
      { path: 'subfolder/file.md', fullRemotePath: '/subfolder/file.md', isdir: false, mtime: T_BASE, size: 50 },
    ];
    const diff = computeDiff(local, remote, []);

    expect(diff.downloads).toHaveLength(1);
    expect(diff.downloads[0].path).toBe('subfolder/file.md');
    expect(diff.uploads).toHaveLength(0);
  });

  it('should identify local-only files as upload', () => {
    const local: LocalFileItem[] = [{ path: 'test.md', mtime: T_BASE, size: 50 }];
    const remote: RemoteFileItem[] = [];
    const diff = computeDiff(local, remote, []);

    expect(diff.uploads).toHaveLength(1);
    expect(diff.uploads[0].path).toBe('test.md');
    expect(diff.downloads).toHaveLength(0);
    expect(diff.conflicts).toHaveLength(0);
  });

  it('should identify remote-only files as download', () => {
    const local: LocalFileItem[] = [];
    const remote: RemoteFileItem[] = [
      { path: 'test.md', fullRemotePath: '/test.md', isdir: false, mtime: T_BASE, size: 50 },
    ];
    const diff = computeDiff(local, remote, []);

    expect(diff.downloads).toHaveLength(1);
    expect(diff.downloads[0].path).toBe('test.md');
    expect(diff.uploads).toHaveLength(0);
  });

  it('should upload when local file is newer', () => {
    const local: LocalFileItem[] = [{ path: 'test.md', mtime: T_NEWER, size: 60, md5: 'aaa' }];
    const remote: RemoteFileItem[] = [
      { path: 'test.md', fullRemotePath: '/test.md', isdir: false, mtime: T_BASE, size: 50, md5: 'bbb' },
    ];
    const diff = computeDiff(local, remote, []);

    expect(diff.uploads).toHaveLength(1);
    expect(diff.downloads).toHaveLength(0);
  });

  it('should download when remote file is newer', () => {
    const local: LocalFileItem[] = [{ path: 'test.md', mtime: T_BASE, size: 50, md5: 'bbb' }];
    const remote: RemoteFileItem[] = [
      { path: 'test.md', fullRemotePath: '/test.md', isdir: false, mtime: T_NEWER, size: 60, md5: 'aaa' },
    ];
    const diff = computeDiff(local, remote, []);

    expect(diff.downloads).toHaveLength(1);
    expect(diff.uploads).toHaveLength(0);
  });

  it('should mark conflict when both modified and MD5 differs', () => {
    const local: LocalFileItem[] = [{ path: 'test.md', mtime: T_NEWER, size: 55, md5: 'local-hash' }];
    const remote: RemoteFileItem[] = [
      { path: 'test.md', fullRemotePath: '/test.md', isdir: false, mtime: T_NEWER, size: 60, md5: 'remote-hash' },
    ];
    const diff = computeDiff(local, remote, []);

    expect(diff.conflicts).toHaveLength(1);
    expect(diff.conflicts[0].action).toBe('conflict');
  });

  it('should skip when MD5 matches regardless of timestamp slight difference', () => {
    const local: LocalFileItem[] = [{ path: 'test.md', mtime: T_BASE + 5000, size: 50, md5: 'same-hash' }];
    const remote: RemoteFileItem[] = [
      { path: 'test.md', fullRemotePath: '/test.md', isdir: false, mtime: T_BASE, size: 50, md5: 'same-hash' },
    ];
    const diff = computeDiff(local, remote, []);

    expect(diff.skips).toHaveLength(1);
    expect(diff.uploads).toHaveLength(0);
    expect(diff.downloads).toHaveLength(0);
  });

  it('should skip when MD5 is absent but mtime and size are identical', () => {
    const local: LocalFileItem[] = [{ path: 'test.md', mtime: T_NEWER, size: 50 }];
    const remote: RemoteFileItem[] = [
      { path: 'test.md', fullRemotePath: '/test.md', isdir: false, mtime: T_NEWER, size: 50 },
    ];
    const diff = computeDiff(local, remote, []);

    expect(diff.skips).toHaveLength(1);
    expect(diff.skips[0].reason).toBe('Same mtime and size (assumed unchanged)');
    expect(diff.conflicts).toHaveLength(0);
  });

  it('should mark conflict when MD5 is absent and timestamps are close but sizes differ', () => {
    const local: LocalFileItem[] = [{ path: 'test.md', mtime: T_NEWER, size: 50 }];
    const remote: RemoteFileItem[] = [
      { path: 'test.md', fullRemotePath: '/test.md', isdir: false, mtime: T_NEWER, size: 60 },
    ];
    const diff = computeDiff(local, remote, []);

    expect(diff.conflicts).toHaveLength(1);
    expect(diff.conflicts[0].action).toBe('conflict');
    expect(diff.conflicts[0].reason).toBe('Concurrent modification');
    expect(diff.skips).toHaveLength(0);
  });

  it('should skip when only one side has MD5 but mtime and size match', () => {
    const local: LocalFileItem[] = [{ path: 'test.md', mtime: T_NEWER, size: 50 }];
    const remote: RemoteFileItem[] = [
      { path: 'test.md', fullRemotePath: '/test.md', isdir: false, mtime: T_NEWER, size: 50, md5: 'remote-hash' },
    ];
    const diff = computeDiff(local, remote, []);

    expect(diff.skips).toHaveLength(1);
    expect(diff.skips[0].reason).toBe('Same mtime and size (assumed unchanged)');
    expect(diff.conflicts).toHaveLength(0);
  });

  it('should not misclassify 1970 millisecond NAS timestamps as modern seconds (P0-1 regression)', () => {
    // 1970-01-21 in milliseconds is 1,794,000,000 (which used to fall under 1e10 heuristic)
    const local: LocalFileItem[] = [{ path: 'test.md', mtime: 1794000000000, size: 50 }];
    const remote: RemoteFileItem[] = [
      { path: 'test.md', fullRemotePath: '/test.md', isdir: false, mtime: 1794000000, size: 50 },
    ];
    const diff = computeDiff(local, remote, []);

    // Local (2026) is much newer than corrupt 1970 NAS timestamp -> must upload, not falsely skip
    expect(diff.uploads).toHaveLength(1);
    expect(diff.skips).toHaveLength(0);
  });

  describe('3-Way Diff with lastSyncIndex', () => {
    it('should skip file when neither local nor remote changed since last sync', () => {
      const local: LocalFileItem[] = [{ path: 'note.md', mtime: T_BASE, size: 100 }];
      const remote: RemoteFileItem[] = [
        { path: 'note.md', fullRemotePath: '/vault/note.md', isdir: false, mtime: T_BASE, size: 100 },
      ];
      const index = {
        'note.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 100 },
      };

      const diff = computeDiff(local, remote, [], index);
      expect(diff.skips).toHaveLength(1);
      expect(diff.uploads).toHaveLength(0);
      expect(diff.downloads).toHaveLength(0);
      expect(diff.conflicts).toHaveLength(0);
    });

    it('should generate upload when only local modified since last sync', () => {
      const local: LocalFileItem[] = [{ path: 'note.md', mtime: T_BASE + 500000, size: 150 }];
      const remote: RemoteFileItem[] = [
        { path: 'note.md', fullRemotePath: '/vault/note.md', isdir: false, mtime: T_BASE, size: 100 },
      ];
      const index = {
        'note.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 100 },
      };

      const diff = computeDiff(local, remote, [], index);
      expect(diff.uploads).toHaveLength(1);
      expect(diff.downloads).toHaveLength(0);
      expect(diff.conflicts).toHaveLength(0);
    });

    it('should generate download when only remote modified since last sync', () => {
      const local: LocalFileItem[] = [{ path: 'note.md', mtime: T_BASE, size: 100 }];
      const remote: RemoteFileItem[] = [
        { path: 'note.md', fullRemotePath: '/vault/note.md', isdir: false, mtime: T_BASE + 600000, size: 200 },
      ];
      const index = {
        'note.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 100 },
      };

      const diff = computeDiff(local, remote, [], index);
      expect(diff.downloads).toHaveLength(1);
      expect(diff.uploads).toHaveLength(0);
      expect(diff.conflicts).toHaveLength(0);
    });

    it('should detect conflict when both sides modified since last sync', () => {
      const local: LocalFileItem[] = [{ path: 'note.md', mtime: T_BASE + 500000, size: 150 }];
      const remote: RemoteFileItem[] = [
        { path: 'note.md', fullRemotePath: '/vault/note.md', isdir: false, mtime: T_BASE + 600000, size: 200 },
      ];
      const index = {
        'note.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 100 },
      };

      const diff = computeDiff(local, remote, [], index);
      expect(diff.conflicts).toHaveLength(1);
      expect(diff.conflicts[0].path).toBe('note.md');
      expect(diff.uploads).toHaveLength(0);
      expect(diff.downloads).toHaveLength(0);
    });

    it('should detect local deletion and generate delete_remote', () => {
      const local: LocalFileItem[] = [];
      const remote: RemoteFileItem[] = [
        { path: 'deleted_locally.md', fullRemotePath: '/vault/deleted_locally.md', isdir: false, mtime: T_BASE, size: 100 },
      ];
      const index = {
        'deleted_locally.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 100 },
      };

      const diff = computeDiff(local, remote, [], index);
      expect(diff.deletesRemote).toHaveLength(1);
      expect(diff.deletesRemote[0].path).toBe('deleted_locally.md');
      expect(diff.downloads).toHaveLength(0);
    });

    it('should detect remote deletion and generate delete_local', () => {
      const local: LocalFileItem[] = [
        { path: 'deleted_remotely.md', mtime: T_BASE, size: 100 },
      ];
      const remote: RemoteFileItem[] = [];
      const index = {
        'deleted_remotely.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 100 },
      };

      const diff = computeDiff(local, remote, [], index);
      expect(diff.deletesLocal).toHaveLength(1);
      expect(diff.deletesLocal[0].path).toBe('deleted_remotely.md');
      expect(diff.uploads).toHaveLength(0);
    });
  });

  describe('RemotePath Scope Isolation (P0-3 regression)', () => {
    it('should normalize trailing slashes for scope comparison', () => {
      expect(normalizeRemoteScope('/homes/user/Vault///')).toBe('/homes/user/Vault');
      expect(normalizeRemoteScope('  /homes/user/Vault/ ')).toBe('/homes/user/Vault');
    });

    it('should reset syncIndex when remotePath changes to prevent deleting entire local vault on empty remote', () => {
      const oldIndex = {
        'note1.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 100 },
        'note2.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 200 },
      };

      // Changing remotePath from /homes/user/OldVault to /homes/user/NewEmptyVault
      const scopeResult = resolveSyncIndexForScope(
        oldIndex,
        '/homes/user/OldVault',
        '/homes/user/NewEmptyVault/'
      );

      expect(scopeResult.reset).toBe(true);
      expect(scopeResult.scope).toBe('/homes/user/NewEmptyVault');
      expect(scopeResult.syncIndex).toEqual({});

      const localFiles: LocalFileItem[] = [
        { path: 'note1.md', mtime: T_BASE, size: 100 },
        { path: 'note2.md', mtime: T_BASE, size: 200 },
      ];
      const emptyRemote: RemoteFileItem[] = [];

      const diff = computeDiff(localFiles, emptyRemote, [], scopeResult.syncIndex);
      expect(diff.deletesLocal).toHaveLength(0);
      expect(diff.uploads).toHaveLength(2);
    });

    it('should preserve syncIndex when remotePath stays unchanged or legacy savedScope is empty', () => {
      const oldIndex = {
        'note1.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 100 },
      };

      const unchanged = resolveSyncIndexForScope(
        oldIndex,
        '/homes/user/Vault',
        '/homes/user/Vault/'
      );
      expect(unchanged.reset).toBe(false);
      expect(unchanged.syncIndex).toEqual(oldIndex);

      const legacyUpgrade = resolveSyncIndexForScope(
        oldIndex,
        '',
        '/homes/user/Vault'
      );
      expect(legacyUpgrade.reset).toBe(false);
      expect(legacyUpgrade.syncIndex).toEqual(oldIndex);
    });
  });

  describe('Upgrade Self-Healing & Empty-NAS Safeguards (v1.3.7)', () => {
    it('should automatically upload local file to repair unchanged legacy 1970 NAS timestamp instead of conflict/download', () => {
      const legacyNasMs = 1794000000; // 1970-01-21 in ms
      const localFiles: LocalFileItem[] = [
        { path: 'a.md', mtime: T_BASE, size: 100 },
        { path: 'b.md', mtime: T_NEWER, size: 120 },
      ];
      const remoteFiles: RemoteFileItem[] = [
        { path: 'a.md', fullRemotePath: '/vault/a.md', isdir: false, mtime: legacyNasMs, size: 100 },
        { path: 'b.md', fullRemotePath: '/vault/b.md', isdir: false, mtime: legacyNasMs, size: 100 },
      ];
      const staleIndex = {
        'a.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 100 },
        'b.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 100 },
      };

      const diff = computeDiff(localFiles, remoteFiles, [], staleIndex);
      expect(diff.uploads.map((u) => u.path)).toEqual(['a.md', 'b.md']);
      expect(diff.downloads).toHaveLength(0);
      expect(diff.conflicts).toHaveLength(0);
    });

    it('should not blindly overwrite when remote 1970 file also changed size on another un-updated client', () => {
      const diff = computeDiff(
        [{ path: 'c.md', mtime: T_BASE, size: 100 }],
        [{ path: 'c.md', fullRemotePath: '/vault/c.md', isdir: false, mtime: 1794000000, size: 220 }],
        [],
        { 'c.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 100 } }
      );
      expect(diff.downloads).toHaveLength(1);
      expect(diff.uploads).toHaveLength(0);
    });

    it('should detect legacy pre-1.3.5 index without scope and suspicious empty-NAS mass deletion', () => {
      const sampleIndex = { 'a.md': { localMtime: T_BASE, remoteMtime: T_BASE, size: 10 } };
      expect(shouldResetLegacyIndex(sampleIndex, undefined)).toBe(true);
      expect(shouldResetLegacyIndex(sampleIndex, '')).toBe(true);
      expect(shouldResetLegacyIndex(sampleIndex, '/homes/user/Vault')).toBe(false);
      expect(shouldResetLegacyIndex({}, undefined)).toBe(false);

      expect(isSuspiciousMassLocalDeletion(0, 5, 5)).toBe(true);
      expect(isSuspiciousMassLocalDeletion(1, 5, 4)).toBe(false);
      expect(isSuspiciousMassLocalDeletion(0, 1, 1)).toBe(false);
      expect(isSuspiciousMassLocalDeletion(0, 5, 2)).toBe(false);
    });
  });

  describe('Non-nested Conflict & Recovery Rules (v1.3.8)', () => {
    it('should converge concurrently modified conflict copies without queuing nested conflict generation', () => {
      const conflictPath = 'notes/demo (conflict-syno-2026-10-26T14-24-36).md';
      const localFiles: LocalFileItem[] = [{ path: conflictPath, mtime: T_BASE + 20_000, size: 120 }];
      const remoteFiles: RemoteFileItem[] = [
        {
          path: conflictPath,
          fullRemotePath: `/vault/${conflictPath}`,
          isdir: false,
          mtime: T_BASE + 15_000,
          size: 95,
        },
      ];
      const index = {
        [conflictPath]: { localMtime: T_BASE, remoteMtime: T_BASE, size: 80 },
      };

      const diffUpload = computeDiff(localFiles, remoteFiles, [], index);
      expect(diffUpload.conflicts).toHaveLength(0);
      expect(diffUpload.uploads.map((u) => u.path)).toEqual([conflictPath]);
      expect(diffUpload.uploads[0].reason).toBe('Converge conflict copy without nesting');

      const diffDownload = computeDiff(
        [{ path: conflictPath, mtime: T_NEWER, size: 120 }],
        remoteFiles,
        [],
        index
      );
      expect(diffDownload.conflicts).toHaveLength(0);
      expect(diffDownload.downloads.map((d) => d.path)).toEqual([conflictPath]);
      expect(diffDownload.downloads[0].reason).toBe('Converge conflict copy without nesting');
    });

    it('should label baselineless 1970 NAS timestamp with repair reason cleanly', () => {
      const diff = computeDiff(
        [{ path: 'legacy.md', mtime: T_BASE, size: 50 }],
        [{ path: 'legacy.md', fullRemotePath: '/vault/legacy.md', isdir: false, mtime: 1794000000, size: 50 }],
        []
      );
      expect(diff.uploads).toHaveLength(1);
      expect(diff.uploads[0].reason).toBe('Repair legacy 1970 remote timestamp');
    });
  });
});

