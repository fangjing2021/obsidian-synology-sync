import { describe, it, expect } from 'vitest';
import { DEFAULT_SETTINGS, SynoSyncSettings, RemoteFileItem, LocalFileItem, SyncActionItem, DiffResult } from '../src/types';

describe('Plugin Types & Settings', () => {
  it('should have valid default settings', () => {
    expect(DEFAULT_SETTINGS.quickConnectId).toBe('');
    expect(DEFAULT_SETTINGS.lanAddress).toBe('');
    expect(DEFAULT_SETTINGS.remotePath).toBe('/homes');
    expect(DEFAULT_SETTINGS.autoSyncOnStartup).toBe(true);
    expect(DEFAULT_SETTINGS.syncIntervalMinutes).toBe(0);
    expect(DEFAULT_SETTINGS.ignorePatterns).toContain('.DS_Store');
    expect(DEFAULT_SETTINGS.ignorePatterns).toContain('.git/**');
    expect(DEFAULT_SETTINGS.ignorePatterns).toContain('#recycle/**');
    expect(DEFAULT_SETTINGS.ignorePatterns).toContain('@eaDir/**');
    expect(DEFAULT_SETTINGS.ignorePatterns).toContain('*.tmp');
    expect(DEFAULT_SETTINGS.ignorePatterns).not.toContain('*.syno_download.tmp');
  });

  it('should support type assignments correctly', () => {
    const customSettings: SynoSyncSettings = {
      ...DEFAULT_SETTINGS,
      quickConnectId: 'my-nas',
      account: 'admin',
    };
    expect(customSettings.quickConnectId).toBe('my-nas');

    const remote: RemoteFileItem = {
      path: 'Notes/test.md',
      fullRemotePath: '/homes/user/Vault/Notes/test.md',
      isdir: false,
      mtime: 123456789,
      size: 100,
      md5: 'abc123',
    };
    expect(remote.path).toBe('Notes/test.md');

    const local: LocalFileItem = {
      path: 'Notes/test.md',
      mtime: 123456789,
      size: 100,
    };
    expect(local.path).toBe('Notes/test.md');

    const action: SyncActionItem = {
      path: 'Notes/test.md',
      action: 'upload',
      local,
      remote,
    };
    expect(action.action).toBe('upload');

    const diff: DiffResult = {
      uploads: [action],
      downloads: [],
      conflicts: [],
      deletesRemote: [],
      deletesLocal: [],
      skips: [],
    };
    expect(diff.uploads).toHaveLength(1);
    expect(diff.deletesRemote).toHaveLength(0);
    expect(diff.deletesLocal).toHaveLength(0);
  });
});
