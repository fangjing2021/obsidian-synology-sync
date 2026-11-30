import { describe, it, expect, vi } from 'vitest';
import { SyncManager, VaultAdapter, executeSyncCycle } from '../src/sync/sync-manager';
import { computeDiff } from '../src/sync/diff-engine';
import { SynologyApiClient } from '../src/syno/api-client';
import { DiffResult, LocalFileItem, RemoteFileItem } from '../src/types';

const T_OLD = 1730000000000;
const T_NOW = 1730003600000; // +1 hour

describe('SyncManager', () => {
  it('should upload files in diff.uploads', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn().mockResolvedValue(new ArrayBuffer(10)),
      writeBinaryAtomic: vi.fn().mockResolvedValue(T_NOW),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      uploadFile: vi.fn().mockResolvedValue(undefined),
      getRemoteFileInfo: vi.fn().mockResolvedValue(null),
      downloadFile: vi.fn(),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const diff: DiffResult = {
      uploads: [{ path: 'test.md', action: 'upload' }],
      downloads: [],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };

    const report = await manager.executeSync(diff);
    expect(report.uploadedCount).toBe(1);
    expect(mockVault.readBinary).toHaveBeenCalledWith('test.md');
    expect(mockApiClient.uploadFile).toHaveBeenCalledWith(
      '/homes/user/Vault',
      'test.md',
      expect.any(ArrayBuffer)
    );
  });

  it('should upload files in subdirectories with correct folder and filename', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn().mockResolvedValue(new ArrayBuffer(15)),
      writeBinaryAtomic: vi.fn().mockResolvedValue(T_NOW),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      uploadFile: vi.fn().mockResolvedValue(undefined),
      getRemoteFileInfo: vi.fn().mockResolvedValue(null),
      downloadFile: vi.fn(),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault///');
    const diff: DiffResult = {
      uploads: [{ path: 'deep/nested/folder/note.md', action: 'upload' }],
      downloads: [],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };

    const report = await manager.executeSync(diff);
    expect(report.uploadedCount).toBe(1);
    expect(mockVault.readBinary).toHaveBeenCalledWith('deep/nested/folder/note.md');
    expect(mockApiClient.uploadFile).toHaveBeenCalledWith(
      '/homes/user/Vault/deep/nested/folder',
      'note.md',
      expect.any(ArrayBuffer)
    );
  });

  it('should download files atomically with target mtime in diff.downloads', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn(),
      writeBinaryAtomic: vi.fn().mockResolvedValue(T_OLD),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      uploadFile: vi.fn(),
      downloadFile: vi.fn().mockResolvedValue(new ArrayBuffer(20)),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const diff: DiffResult = {
      uploads: [],
      downloads: [
        {
          path: 'remote.md',
          action: 'download',
          remote: {
            fullRemotePath: '/homes/user/Vault/remote.md',
            isdir: false,
            mtime: T_OLD,
            size: 20,
            path: 'remote.md',
          },
        },
      ],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };

    const report = await manager.executeSync(diff);
    expect(report.downloadedCount).toBe(1);
    expect(mockApiClient.downloadFile).toHaveBeenCalledWith('/homes/user/Vault/remote.md');
    expect(mockVault.writeBinaryAtomic).toHaveBeenCalledWith(
      'remote.md',
      expect.any(ArrayBuffer),
      T_OLD
    );
  });

  it('should skip download when item.remote is missing', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn(),
      writeBinaryAtomic: vi.fn().mockResolvedValue(T_NOW),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      uploadFile: vi.fn(),
      downloadFile: vi.fn(),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const diff: DiffResult = {
      uploads: [],
      downloads: [{ path: 'remote.md', action: 'download' }],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };

    const report = await manager.executeSync(diff);
    expect(report.downloadedCount).toBe(0);
    expect(mockApiClient.downloadFile).not.toHaveBeenCalled();
    expect(mockVault.writeBinaryAtomic).not.toHaveBeenCalled();
  });

  it('should generate safe conflict copy and upload local version to converge (P1-4)', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn().mockResolvedValue(new ArrayBuffer(25)),
      writeBinaryAtomic: vi.fn().mockResolvedValue(T_NOW),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      uploadFile: vi.fn().mockResolvedValue(undefined),
      getRemoteFileInfo: vi.fn().mockResolvedValue({ mtime: T_NOW, size: 25 }),
      downloadFile: vi.fn().mockResolvedValue(new ArrayBuffer(30)),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const diff: DiffResult = {
      uploads: [],
      downloads: [],
      conflicts: [
        {
          path: 'note.md',
          action: 'conflict',
          local: { path: 'note.md', mtime: T_NOW, size: 25 },
          remote: {
            fullRemotePath: '/homes/user/Vault/note.md',
            isdir: false,
            mtime: T_OLD,
            size: 30,
            path: 'note.md',
          },
        },
      ],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };

    const report = await manager.executeSync(diff);
    expect(report.conflictCount).toBe(1);
    expect(mockApiClient.downloadFile).toHaveBeenCalledWith('/homes/user/Vault/note.md');
    expect(mockVault.writeBinaryAtomic).toHaveBeenCalledWith(
      expect.stringMatching(/^note \(conflict-syno-.*?\)\.md$/),
      expect.any(ArrayBuffer),
      T_OLD
    );
    expect(mockApiClient.uploadFile).toHaveBeenCalledWith(
      '/homes/user/Vault',
      'note.md',
      expect.any(ArrayBuffer),
      T_NOW
    );
    expect(report.updatedIndex?.['note.md']).toEqual({
      localMtime: T_NOW,
      remoteMtime: T_NOW,
      size: 25,
      md5: undefined,
    });
  });

  it('should handle conflict in subdirectory without nested conflict suffixes', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn().mockResolvedValue(new ArrayBuffer(20)),
      writeBinaryAtomic: vi.fn().mockResolvedValue(T_NOW),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      uploadFile: vi.fn().mockResolvedValue(undefined),
      getRemoteFileInfo: vi.fn().mockResolvedValue({ mtime: T_NOW, size: 20 }),
      downloadFile: vi.fn().mockResolvedValue(new ArrayBuffer(30)),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const diff: DiffResult = {
      uploads: [],
      downloads: [],
      conflicts: [
        {
          path: 'folder.v1/docs/summary (conflict-syno-2026-10-01T00-00-00).md',
          action: 'conflict',
          local: {
            path: 'folder.v1/docs/summary (conflict-syno-2026-10-01T00-00-00).md',
            mtime: T_NOW,
            size: 20,
          },
          remote: {
            fullRemotePath:
              '/homes/user/Vault/folder.v1/docs/summary (conflict-syno-2026-10-01T00-00-00).md',
            isdir: false,
            mtime: T_OLD,
            size: 30,
            path: 'folder.v1/docs/summary (conflict-syno-2026-10-01T00-00-00).md',
          },
        },
      ],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };

    const report = await manager.executeSync(diff);
    expect(report.conflictCount).toBe(1);
    const writtenPath = (mockVault.writeBinaryAtomic as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(writtenPath).toMatch(/^folder\.v1\/docs\/summary \(conflict-syno-[^)]+\)\.md$/);
    // Must not stack two "(conflict-syno-...)" markers
    expect(writtenPath.match(/\(conflict-syno-/g)?.length).toBe(1);
  });

  it('should skip conflict when item.remote is missing', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn(),
      writeBinaryAtomic: vi.fn(),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      uploadFile: vi.fn(),
      downloadFile: vi.fn(),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const diff: DiffResult = {
      uploads: [],
      downloads: [],
      conflicts: [{ path: 'note.md', action: 'conflict' }],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };

    const report = await manager.executeSync(diff);
    expect(report.conflictCount).toBe(0);
    expect(mockApiClient.downloadFile).not.toHaveBeenCalled();
    expect(mockVault.writeBinaryAtomic).not.toHaveBeenCalled();
  });

  it('should prevent concurrent sync execution (concurrency lock)', async () => {
    let resolveFirstSync: () => void;
    const slowPromise = new Promise<ArrayBuffer>((res) => {
      resolveFirstSync = () => res(new ArrayBuffer(10));
    });

    const mockVault: VaultAdapter = {
      readBinary: vi.fn().mockReturnValue(slowPromise),
      writeBinaryAtomic: vi.fn(),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      uploadFile: vi.fn().mockResolvedValue(undefined),
      getRemoteFileInfo: vi.fn().mockResolvedValue(null),
      downloadFile: vi.fn(),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const diff: DiffResult = {
      uploads: [{ path: 'slow.md', action: 'upload' }],
      downloads: [],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };

    const firstRun = manager.executeSync(diff);

    await expect(manager.executeSync(diff)).rejects.toThrow('Sync is already in progress.');

    resolveFirstSync!();
    const firstReport = await firstRun;
    expect(firstReport.uploadedCount).toBe(1);

    const secondReport = await manager.executeSync({
      uploads: [],
      downloads: [],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    });
    expect(secondReport.uploadedCount).toBe(0);
  });

  it('should reset isRunning lock even if an unhandled error occurs', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn(),
      writeBinaryAtomic: vi.fn(),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {} as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    await expect(manager.executeSync(null as unknown as DiffResult)).rejects.toThrow();

    const validDiff: DiffResult = {
      uploads: [],
      downloads: [],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };
    const report = await manager.executeSync(validDiff);
    expect(report.uploadedCount).toBe(0);
  });

  it('should collect errors without aborting subsequent tasks on upload or download failure', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi
        .fn()
        .mockRejectedValueOnce(new Error('Local file read error'))
        .mockResolvedValueOnce(new ArrayBuffer(10)),
      writeBinaryAtomic: vi
        .fn()
        .mockRejectedValueOnce(new Error('Disk write error'))
        .mockResolvedValueOnce(T_NOW),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      uploadFile: vi.fn().mockResolvedValue(undefined),
      getRemoteFileInfo: vi.fn().mockResolvedValue(null),
      downloadFile: vi.fn().mockImplementation((path: string) => {
        if (path.includes('fail-conflict')) {
          return Promise.reject(new Error('Network download timeout'));
        }
        return Promise.resolve(new ArrayBuffer(20));
      }),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const diff: DiffResult = {
      uploads: [
        { path: 'fail.md', action: 'upload' },
        { path: 'success.md', action: 'upload' },
      ],
      downloads: [
        {
          path: 'fail-down.md',
          action: 'download',
          remote: {
            fullRemotePath: '/homes/user/Vault/fail-down.md',
            isdir: false,
            mtime: T_OLD,
            size: 20,
            path: 'fail-down.md',
          },
        },
        {
          path: 'success-down.md',
          action: 'download',
          remote: {
            fullRemotePath: '/homes/user/Vault/success-down.md',
            isdir: false,
            mtime: T_OLD,
            size: 20,
            path: 'success-down.md',
          },
        },
      ],
      conflicts: [
        {
          path: 'fail-conflict.md',
          action: 'conflict',
          remote: {
            fullRemotePath: '/homes/user/Vault/fail-conflict.md',
            isdir: false,
            mtime: T_OLD,
            size: 20,
            path: 'fail-conflict.md',
          },
        },
      ],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };

    const report = await manager.executeSync(diff);
    expect(report.uploadedCount).toBe(1);
    expect(report.downloadedCount).toBe(1);
    expect(report.conflictCount).toBe(0);
    expect(report.errors).toHaveLength(3);
    expect(report.errors).toEqual([
      { path: 'fail.md', error: 'Local file read error' },
      { path: 'fail-down.md', error: 'Disk write error' },
      { path: 'fail-conflict.md', error: 'Network download timeout' },
    ]);
  });

  it('should support executeSyncCycle helper function', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn().mockResolvedValue(new ArrayBuffer(10)),
      writeBinaryAtomic: vi.fn().mockResolvedValue(T_NOW),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      uploadFile: vi.fn().mockResolvedValue(undefined),
      getRemoteFileInfo: vi.fn().mockResolvedValue(null),
      downloadFile: vi.fn(),
    } as unknown as SynologyApiClient;

    const diff: DiffResult = {
      uploads: [{ path: 'helper.md', action: 'upload' }],
      downloads: [],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };

    const report = await executeSyncCycle(mockApiClient, mockVault, '/homes/user/Vault', diff);
    expect(report.uploadedCount).toBe(1);
    expect(mockVault.readBinary).toHaveBeenCalledWith('helper.md');
    expect(mockApiClient.uploadFile).toHaveBeenCalledWith(
      '/homes/user/Vault',
      'helper.md',
      expect.any(ArrayBuffer)
    );
  });

  it('should process deletesRemote (including idempotent 408) by removing from index', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn(),
      writeBinaryAtomic: vi.fn(),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      deleteFile: vi.fn().mockResolvedValue(undefined),
    } as unknown as SynologyApiClient;

    const initialIndex = {
      'old.md': { localMtime: T_OLD, remoteMtime: T_OLD, size: 50 },
    };
    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault', initialIndex);
    const diff: DiffResult = {
      uploads: [],
      downloads: [],
      conflicts: [],
      deletesRemote: [
        {
          path: 'old.md',
          action: 'delete_remote',
          remote: {
            fullRemotePath: '/homes/user/Vault/old.md',
            isdir: false,
            mtime: T_OLD,
            size: 50,
            path: 'old.md',
          },
        },
      ],
      deletesLocal: [],
      skips: [],
    };

    const report = await manager.executeSync(diff);
    expect(report.deletedRemoteCount).toBe(1);
    expect(mockApiClient.deleteFile).toHaveBeenCalledWith('/homes/user/Vault/old.md');
    expect(report.updatedIndex?.['old.md']).toBeUndefined();
  });

  it('should process deletesLocal by calling vault.deleteFile and removing from index', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn(),
      writeBinaryAtomic: vi.fn(),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    };
    const mockApiClient = {
      deleteFile: vi.fn(),
    } as unknown as SynologyApiClient;

    const initialIndex = {
      'trash.md': { localMtime: T_OLD, remoteMtime: T_OLD, size: 50 },
    };
    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault', initialIndex);
    const diff: DiffResult = {
      uploads: [],
      downloads: [],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [{ path: 'trash.md', action: 'delete_local' }],
      skips: [],
    };

    const report = await manager.executeSync(diff);
    expect(report.deletedLocalCount).toBe(1);
    expect(mockVault.deleteFile).toHaveBeenCalledWith('trash.md');
    expect(report.updatedIndex?.['trash.md']).toBeUndefined();
  });

  it('should record real local and remote mtime readbacks to prevent Issue #2 mass conflict regression', async () => {
    // 1. Fresh device (empty syncIndex) downloads a note created 1 hour ago on NAS
    // OS ignores DataWriteOptions.mtime and stamps the file with current disk time (T_NOW)
    const remoteFile: RemoteFileItem = {
      path: 'welcome.md',
      fullRemotePath: '/homes/user/Vault/welcome.md',
      isdir: false,
      mtime: T_OLD,
      size: 60,
    };

    const mockVault: VaultAdapter = {
      readBinary: vi.fn(),
      writeBinaryAtomic: vi.fn().mockResolvedValue(T_NOW),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      downloadFile: vi.fn().mockResolvedValue(new ArrayBuffer(60)),
    } as unknown as SynologyApiClient;

    const firstDiff = computeDiff([], [remoteFile], [], {});
    expect(firstDiff.downloads).toHaveLength(1);

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault', {});
    const report = await manager.executeSync(firstDiff);

    expect(report.downloadedCount).toBe(1);
    expect(report.updatedIndex?.['welcome.md']).toEqual(
      expect.objectContaining({
        localMtime: T_NOW,
        remoteMtime: T_OLD,
        size: 60,
      })
    );

    // 2. Next sync 30 minutes later: local disk has T_NOW, remote still has T_OLD -> MUST ALL SKIP (no conflict!)
    const localAfterDownload: LocalFileItem[] = [
      { path: 'welcome.md', mtime: T_NOW, size: 60 },
    ];
    const secondDiff = computeDiff(localAfterDownload, [remoteFile], [], report.updatedIndex);

    expect(secondDiff.uploads).toHaveLength(0);
    expect(secondDiff.downloads).toHaveLength(0);
    expect(secondDiff.conflicts).toHaveLength(0);
    expect(secondDiff.skips).toHaveLength(1);
  });

  it('should read back remote mtime after upload to prevent ping-pong re-download (P0-2)', async () => {
    const localMtime = 1730000000123;
    const nasRoundedMtime = 1730000005000; // NAS clock or rounding differs by 5s (> 2s tolerance)

    const mockVault: VaultAdapter = {
      readBinary: vi.fn().mockResolvedValue(new ArrayBuffer(40)),
      writeBinaryAtomic: vi.fn(),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      uploadFile: vi.fn().mockResolvedValue(undefined),
      getRemoteFileInfo: vi.fn().mockResolvedValue({ mtime: nasRoundedMtime, size: 40 }),
    } as unknown as SynologyApiClient;

    const localFiles: LocalFileItem[] = [{ path: 'diary.md', mtime: localMtime, size: 40 }];
    const diff1 = computeDiff(localFiles, [], [], {});
    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault', {});
    const report = await manager.executeSync(diff1);

    expect(report.updatedIndex?.['diary.md']).toEqual(
      expect.objectContaining({
        localMtime,
        remoteMtime: nasRoundedMtime,
        size: 40,
      })
    );

    // Second diff against returned remote mtime must skip
    const remoteFiles: RemoteFileItem[] = [
      { path: 'diary.md', fullRemotePath: '/homes/user/Vault/diary.md', isdir: false, mtime: nasRoundedMtime, size: 40 },
    ];
    const diff2 = computeDiff(localFiles, remoteFiles, [], report.updatedIndex);
    expect(diff2.uploads).toHaveLength(0);
    expect(diff2.downloads).toHaveLength(0);
    expect(diff2.conflicts).toHaveLength(0);
    expect(diff2.skips).toHaveLength(1);
  });

  it('should not loop conflicts on second sync after convergence (P1-4 regression)', async () => {
    const localContent = new TextEncoder().encode('local edit').buffer;
    const remoteContent = new TextEncoder().encode('remote edit longer').buffer;

    const mockVault: VaultAdapter = {
      readBinary: vi.fn().mockResolvedValue(localContent),
      writeBinaryAtomic: vi.fn().mockResolvedValue(T_NOW),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      downloadFile: vi.fn().mockResolvedValue(remoteContent),
      uploadFile: vi.fn().mockResolvedValue(undefined),
      getRemoteFileInfo: vi.fn().mockResolvedValue({ mtime: T_NOW, size: localContent.byteLength }),
    } as unknown as SynologyApiClient;

    const initialIndex = {
      'note.md': { localMtime: T_OLD, remoteMtime: T_OLD, size: 5 },
    };
    const localFiles: LocalFileItem[] = [
      { path: 'note.md', mtime: T_NOW, size: localContent.byteLength },
    ];
    const remoteFiles: RemoteFileItem[] = [
      {
        path: 'note.md',
        fullRemotePath: '/homes/user/Vault/note.md',
        isdir: false,
        mtime: T_OLD + 500000,
        size: remoteContent.byteLength,
      },
    ];

    const diff1 = computeDiff(localFiles, remoteFiles, [], initialIndex);
    expect(diff1.conflicts).toHaveLength(1);

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault', initialIndex);
    const report = await manager.executeSync(diff1);
    expect(report.conflictCount).toBe(1);

    // Next sync: NAS now holds local content at T_NOW
    const convergedRemote: RemoteFileItem[] = [
      {
        path: 'note.md',
        fullRemotePath: '/homes/user/Vault/note.md',
        isdir: false,
        mtime: T_NOW,
        size: localContent.byteLength,
      },
    ];
    const diff2 = computeDiff(localFiles, convergedRemote, [], report.updatedIndex);
    expect(diff2.conflicts).toHaveLength(0);
    expect(diff2.skips).toHaveLength(1);
  });

  it('should transfer >10MB files sequentially while still uploading them cleanly (P2-9)', async () => {
    let activeLargeUploads = 0;
    let maxConcurrentLarge = 0;

    const mockVault: VaultAdapter = {
      readBinary: vi.fn().mockResolvedValue(new ArrayBuffer(16)),
      writeBinaryAtomic: vi.fn(),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      uploadFile: vi.fn().mockImplementation(async () => {
        activeLargeUploads++;
        maxConcurrentLarge = Math.max(maxConcurrentLarge, activeLargeUploads);
        await new Promise((r) => setTimeout(r, 15));
        activeLargeUploads--;
      }),
      getRemoteFileInfo: vi.fn().mockResolvedValue(null),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const diff: DiffResult = {
      uploads: [
        { path: 'big1.pdf', action: 'upload', local: { path: 'big1.pdf', mtime: T_NOW, size: 12 * 1024 * 1024 } },
        { path: 'big2.pdf', action: 'upload', local: { path: 'big2.pdf', mtime: T_NOW, size: 15 * 1024 * 1024 } },
      ],
      downloads: [],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };

    const report = await manager.executeSync(diff);
    expect(report.uploadedCount).toBe(2);
    expect(maxConcurrentLarge).toBe(1);
  });

  it('should refresh existing syncIndex baseline on skips when both sides converge to identical state', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn(),
      writeBinaryAtomic: vi.fn(),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {} as SynologyApiClient;

    const initialIndex = {
      'converged.md': { localMtime: T_OLD, remoteMtime: T_OLD, size: 10, md5: 'old_md5' },
    };
    const T_CONVERGED = T_OLD + 60000;
    const localConverged: LocalFileItem[] = [
      { path: 'converged.md', mtime: T_CONVERGED, size: 25, md5: 'new_md5' },
    ];
    const remoteConverged: RemoteFileItem[] = [
      {
        path: 'converged.md',
        fullRemotePath: '/homes/user/Vault/converged.md',
        isdir: false,
        mtime: T_CONVERGED,
        size: 25,
        md5: 'new_md5',
      },
    ];

    const diff1 = computeDiff(localConverged, remoteConverged, [], initialIndex);
    expect(diff1.skips).toHaveLength(1);

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault', initialIndex);
    const report = await manager.executeSync(diff1);
    expect(report.updatedIndex?.['converged.md']).toEqual({
      localMtime: T_CONVERGED,
      remoteMtime: T_CONVERGED,
      size: 25,
      md5: 'new_md5',
    });

    // Subsequent edit on local only must be detected cleanly as an upload, not a false conflict
    const localEdited: LocalFileItem[] = [
      { path: 'converged.md', mtime: T_CONVERGED + 15000, size: 30, md5: 'edited_md5' },
    ];
    const diff2 = computeDiff(localEdited, remoteConverged, [], report.updatedIndex);
    expect(diff2.uploads).toHaveLength(1);
    expect(diff2.conflicts).toHaveLength(0);
  });

  it('should preserve baseline and report conflict copy path when pushing local version fails', async () => {
    const mockVault: VaultAdapter = {
      readBinary: vi.fn().mockResolvedValue(new TextEncoder().encode('local').buffer),
      writeBinaryAtomic: vi.fn().mockResolvedValue(T_NOW),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      downloadFile: vi.fn().mockResolvedValue(new TextEncoder().encode('remote').buffer),
      uploadFile: vi.fn().mockRejectedValue(new Error('Upload socket hang up')),
    } as unknown as SynologyApiClient;

    const initialIndex = {
      'shared.md': { localMtime: T_OLD, remoteMtime: T_OLD, size: 4 },
    };
    const localFiles: LocalFileItem[] = [{ path: 'shared.md', mtime: T_NOW, size: 5 }];
    const remoteFiles: RemoteFileItem[] = [
      {
        path: 'shared.md',
        fullRemotePath: '/homes/user/Vault/shared.md',
        isdir: false,
        mtime: T_NOW + 10000,
        size: 6,
      },
    ];

    const diff = computeDiff(localFiles, remoteFiles, [], initialIndex);
    expect(diff.conflicts).toHaveLength(1);

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault', initialIndex);
    const report = await manager.executeSync(diff);

    expect(report.conflictCount).toBe(0);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0].path).toBe('shared.md');
    expect(report.errors[0].error).toContain('Conflict copy saved to shared (conflict-syno-');
    expect(report.errors[0].error).toContain('Upload socket hang up');
    // Baseline remains un-bumped so next sync finishes converging without losing edits
    expect(report.updatedIndex?.['shared.md']).toEqual(initialIndex['shared.md']);
  });

  it('should short-circuit identical-byte conflicts without creating redundant conflict copies (v1.3.8)', async () => {
    const identical = new TextEncoder().encode('identical note text').buffer;
    const mockVault: VaultAdapter = {
      readBinary: vi.fn().mockResolvedValue(identical),
      writeBinaryAtomic: vi.fn(),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      downloadFile: vi.fn().mockResolvedValue(identical),
      uploadFile: vi.fn().mockResolvedValue(undefined),
      getRemoteFileInfo: vi.fn().mockResolvedValue({ mtime: T_NOW, size: identical.byteLength }),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const report = await manager.executeSync({
      uploads: [],
      downloads: [],
      conflicts: [
        {
          path: 'same.md',
          action: 'conflict',
          local: { path: 'same.md', mtime: T_NOW, size: identical.byteLength },
          remote: {
            path: 'same.md',
            fullRemotePath: '/homes/user/Vault/same.md',
            isdir: false,
            mtime: 1794000000, // legacy 1970 timestamp gets healed cleanly on short-circuit too
            size: identical.byteLength,
          },
        },
      ],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    });

    expect(report.conflictCount).toBe(0);
    expect(mockVault.writeBinaryAtomic).not.toHaveBeenCalled();
    expect(mockApiClient.uploadFile).toHaveBeenCalledTimes(1);
    expect(report.updatedIndex?.['same.md']).toEqual({
      localMtime: T_NOW,
      remoteMtime: T_NOW,
      size: identical.byteLength,
      md5: undefined,
    });
  });

  it('should immediately upload new conflict snapshot to NAS and index conflictPath to prevent remote-deletion loss (v1.3.8)', async () => {
    const localBuf = new TextEncoder().encode('mobile edit').buffer;
    const remoteBuf = new TextEncoder().encode('desktop edit 500 chars').buffer;

    const mockVault: VaultAdapter = {
      readBinary: vi.fn().mockResolvedValue(localBuf),
      writeBinaryAtomic: vi.fn().mockResolvedValue(T_NOW),
      deleteFile: vi.fn(),
    };
    const mockApiClient = {
      downloadFile: vi.fn().mockResolvedValue(remoteBuf),
      uploadFile: vi.fn().mockResolvedValue(undefined),
      getRemoteFileInfo: vi.fn().mockResolvedValue({ mtime: T_NOW, size: remoteBuf.byteLength }),
    } as unknown as SynologyApiClient;

    const manager = new SyncManager(mockApiClient, mockVault, '/homes/user/Vault');
    const report = await manager.executeSync({
      uploads: [],
      downloads: [],
      conflicts: [
        {
          path: 'docs/plan.md',
          action: 'conflict',
          local: { path: 'docs/plan.md', mtime: T_NOW, size: localBuf.byteLength },
          remote: {
            path: 'docs/plan.md',
            fullRemotePath: '/homes/user/Vault/docs/plan.md',
            isdir: false,
            mtime: T_OLD,
            size: remoteBuf.byteLength,
          },
        },
      ],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    });

    expect(report.conflictCount).toBe(1);
    expect(report.errors).toHaveLength(0);
    expect(mockApiClient.uploadFile).toHaveBeenCalledTimes(2);
    const conflictPath = (mockVault.writeBinaryAtomic as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(report.updatedIndex?.[conflictPath]).toEqual({
      localMtime: T_NOW,
      remoteMtime: T_NOW,
      size: remoteBuf.byteLength,
      md5: undefined,
    });
  });
});

