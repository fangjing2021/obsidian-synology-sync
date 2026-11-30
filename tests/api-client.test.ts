import { describe, it, expect, vi } from 'vitest';
import {
  SynologyApiClient,
  SynologyApiError,
  isSessionExpiredError,
  HttpRequester,
  HttpRequestOptions,
} from '../src/syno/api-client';
import { isIgnored } from '../src/sync/diff-engine';

describe('SynologyApiClient', () => {
  it('should authenticate and store sid', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: true,
        data: { sid: 'test_sid_12345' },
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    const sid = await client.login('admin', 'password');

    expect(sid).toBe('test_sid_12345');
    expect(client.getSid()).toBe('test_sid_12345');
    expect(mockHttp).toHaveBeenCalledWith(expect.objectContaining({
      url: expect.stringContaining('/webapi/auth.cgi'),
      method: 'POST',
      body: expect.stringContaining('account=admin'),
    }));
  });

  it('should support OTP code during login', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: true,
        data: { sid: 'otp_sid_999' },
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    const sid = await client.login('admin', 'password', '123456');

    expect(sid).toBe('otp_sid_999');
    expect(mockHttp).toHaveBeenCalledWith(expect.objectContaining({
      method: 'POST',
      body: expect.stringContaining('otp_code=123456'),
    }));
  });

  it('should throw descriptive error on login failure', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: false,
        error: { code: 400 },
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    await expect(client.login('admin', 'wrong_pass')).rejects.toThrow('Authentication failed (Error code: 400)');
  });

  it('should throw error if login response lacks sid', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: true,
        data: {},
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    await expect(client.login('admin', 'password')).rejects.toThrow('Authentication failed (Error code: unknown)');
  });

  it('should handle logout properly and clear sid', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: { success: true },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('active_sid');
    await client.logout();

    expect(client.getSid()).toBe('');
    expect(mockHttp).toHaveBeenCalledWith(expect.objectContaining({
      url: expect.stringContaining('method=logout'),
      method: 'GET',
    }));
  });

  it('should clear sid even if logout request throws', async () => {
    const mockHttp: HttpRequester = vi.fn().mockRejectedValue(new Error('Network error'));

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('active_sid');
    await expect(client.logout()).rejects.toThrow('Network error');
    expect(client.getSid()).toBe('');
  });

  it('should list remote files under vault directory', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: true,
        data: {
          files: [
            {
              path: '/homes/user/Vault/note.md',
              name: 'note.md',
              isdir: false,
              additional: {
                time: { mtime: 1700000000 },
                size: 1024,
                md5: 'mockmd5abc',
              },
            },
          ],
        },
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const items = await client.listFiles('/homes/user/Vault');

    expect(items).toHaveLength(1);
    expect(items[0].path).toBe('note.md');
    expect(items[0].fullRemotePath).toBe('/homes/user/Vault/note.md');
    expect(items[0].mtime).toBe(1700000000 * 1000);
    expect(items[0].size).toBe(1024);
    expect(items[0].md5).toBe('mockmd5abc');
    expect(items[0].isdir).toBe(false);
  });

  it('should recursively list files in nested directories', async () => {
    const mockHttp: HttpRequester = vi.fn().mockImplementation(async (options: HttpRequestOptions) => {
      const url = options.url;
      if (url.includes(encodeURIComponent('/homes/user/Vault/Notes'))) {
        return {
          status: 200,
          json: {
            success: true,
            data: {
              files: [
                {
                  path: '/homes/user/Vault/Notes/nested.md',
                  name: 'nested.md',
                  isdir: false,
                  additional: { time: { mtime: 1700000000 }, size: 200 },
                },
              ],
            },
          },
        };
      }
      return {
        status: 200,
        json: {
          success: true,
          data: {
            files: [
              {
                path: '/homes/user/Vault/Notes',
                name: 'Notes',
                isdir: true,
              },
              {
                path: '/homes/user/Vault/root.md',
                name: 'root.md',
                isdir: false,
                additional: { time: { mtime: 1700000000 }, size: 100 },
              },
            ],
          },
        },
      };
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const items = await client.listFiles('/homes/user/Vault');

    expect(items).toHaveLength(3);
    expect(items.map((i) => i.path)).toEqual(['Notes', 'Notes/nested.md', 'root.md']);
    expect(items[0].isdir).toBe(true);
    expect(items[1].isdir).toBe(false);
    expect(items[1].fullRemotePath).toBe('/homes/user/Vault/Notes/nested.md');
  });

  it('should throw descriptive error on listFiles failure', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: false,
        error: { code: 408 },
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    await expect(client.listFiles('/homes/user/Vault')).rejects.toThrow('Failed to list files under /homes/user/Vault (Error code: 408)');
  });

  it('should upload file with multipart/form-data payload', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: { success: true },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const content = new TextEncoder().encode('Hello Synology').buffer;

    await client.uploadFile('/homes/user/Vault', 'test.txt', content);

    expect(mockHttp).toHaveBeenCalledWith(expect.objectContaining({
      url: expect.stringContaining('/webapi/entry.cgi?api=SYNO.FileStation.Upload'),
      method: 'POST',
      headers: expect.objectContaining({
        'Content-Type': expect.stringContaining('multipart/form-data; boundary='),
      }),
      body: expect.any(ArrayBuffer),
    }));
  });

  it('should throw error on upload failure', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: false,
        error: { code: 1100 },
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const content = new ArrayBuffer(0);

    await expect(client.uploadFile('/homes/user/Vault', 'fail.txt', content)).rejects.toThrow('Upload failed for fail.txt (Error code: 1100)');
  });

  it('should download file and return ArrayBuffer', async () => {
    const dummyBuffer = new ArrayBuffer(8);
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      arrayBuffer: dummyBuffer,
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');

    const result = await client.downloadFile('/homes/user/Vault/file.pdf');
    expect(result).toBe(dummyBuffer);
    expect(mockHttp).toHaveBeenCalledWith(expect.objectContaining({
      url: expect.stringContaining('api=SYNO.FileStation.Download'),
      method: 'GET',
    }));
  });

  it('should follow 302 redirects when downloading a file', async () => {
    const dummyBuffer = new ArrayBuffer(16);
    const mockHttp: HttpRequester = vi.fn().mockImplementation(async (options: HttpRequestOptions) => {
      if (options.url.includes('api=SYNO.FileStation.Download')) {
        return {
          status: 302,
          headers: {
            location: '/fbdownload/file.pdf?token=test_token_abc',
          },
        };
      }
      if (options.url.includes('/fbdownload/file.pdf')) {
        return {
          status: 200,
          arrayBuffer: dummyBuffer,
        };
      }
      return { status: 404 };
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');

    const result = await client.downloadFile('/homes/user/Vault/file.pdf');
    expect(result).toBe(dummyBuffer);
    expect(mockHttp).toHaveBeenCalledTimes(2);
    expect(mockHttp).toHaveBeenLastCalledWith(expect.objectContaining({
      url: 'https://my-nas.quickconnect.to/fbdownload/file.pdf?token=test_token_abc',
      method: 'GET',
    }));
  });

  it('should throw error when max redirects exceeded in downloadFile', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 302,
      headers: {
        location: '/loop',
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');

    await expect(client.downloadFile('/homes/user/Vault/loop.txt')).rejects.toThrow('Too many redirects while downloading');
    expect(mockHttp).toHaveBeenCalledTimes(5);
  });

  it('should throw error when downloadFile returns success: false in json', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: false,
        error: { code: 408 },
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');

    await expect(client.downloadFile('/homes/user/Vault/fail.md')).rejects.toThrow('Failed to download /homes/user/Vault/fail.md (Error code: 408)');
  });

  it('should throw error on download failure with non-200 status', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 404,
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');

    await expect(client.downloadFile('/homes/user/Vault/missing.txt')).rejects.toThrow('Failed to download /homes/user/Vault/missing.txt (Status: 404)');
  });

  it('should handle listFiles pagination when total exceeds limit', async () => {
    const mockHttp: HttpRequester = vi.fn().mockImplementation(async (options: HttpRequestOptions) => {
      const url = options.url;
      if (url.includes('offset=0')) {
        return {
          status: 200,
          json: {
            success: true,
            data: {
              total: 2,
              offset: 0,
              files: [
                {
                  path: '/homes/user/Vault/file1.md',
                  name: 'file1.md',
                  isdir: false,
                  additional: { time: { mtime: 1700000000 }, size: 100 },
                },
              ],
            },
          },
        };
      }
      return {
        status: 200,
        json: {
          success: true,
          data: {
            total: 2,
            offset: 1,
            files: [
              {
                path: '/homes/user/Vault/file2.md',
                name: 'file2.md',
                isdir: false,
                additional: { time: { mtime: 1700000000 }, size: 200 },
              },
            ],
          },
        },
      };
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const items = await client.listFiles('/homes/user/Vault');

    expect(items).toHaveLength(2);
    expect(items.map((i) => i.path)).toEqual(['file1.md', 'file2.md']);
    expect(mockHttp).toHaveBeenCalledTimes(2);
  });

  it('should guard against infinite recursion when depth exceeds 30 or path is revisited', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: true,
        data: {
          total: 1,
          files: [
            {
              path: '/homes/user/Vault/loop',
              name: 'loop',
              isdir: true,
            },
          ],
        },
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const visited = new Set<string>();
    visited.add('/homes/user/Vault/loop');

    // Revisiting an already visited directory should terminate immediately without network calls
    const items = await client.listFiles('/homes/user/Vault', '/homes/user/Vault/loop', 0, visited);
    expect(items).toEqual([]);
    expect(mockHttp).not.toHaveBeenCalled();

    // Passing depth > 30 should also terminate immediately
    const deepItems = await client.listFiles('/homes/user/Vault', '/homes/user/Vault/deep', 31);
    expect(deepItems).toEqual([]);
  });

  it('should sanitize filename with quotes and newlines in uploadFile', async () => {
    let capturedBody: ArrayBuffer | undefined;
    const mockHttp: HttpRequester = vi.fn().mockImplementation(async (options: HttpRequestOptions) => {
      capturedBody = options.body as ArrayBuffer;
      return { status: 200, json: { success: true } };
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const content = new TextEncoder().encode('Test content').buffer;

    await client.uploadFile('/homes/user/Vault', 'note"with\r\nquotes.md', content);

    const bodyText = new TextDecoder().decode(capturedBody);
    expect(bodyText).toContain('filename="note\\"withquotes.md"');
    expect(bodyText).not.toContain('\r\nquotes.md');
  });

  it('should delete file on remote with synchronous method=delete', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: { success: true },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');

    await client.deleteFile('/homes/user/Vault/deleted.md');
    expect(mockHttp).toHaveBeenCalledWith(expect.objectContaining({
      url: expect.stringMatching(/api=SYNO\.FileStation\.Delete.*method=delete/),
      method: 'GET',
    }));
  });

  it('should throw error on delete failure', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: false,
        error: { code: 900 },
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');

    await expect(client.deleteFile('/homes/user/Vault/del.md')).rejects.toThrow('Failed to delete /homes/user/Vault/del.md (Error code: 900)');
  });

  it('should send mtime in milliseconds in uploadFile multipart body (Issue #1 regression)', async () => {
    let capturedBody: ArrayBuffer | undefined;
    const mockHttp: HttpRequester = vi.fn().mockImplementation(async (options: HttpRequestOptions) => {
      capturedBody = options.body as ArrayBuffer;
      return { status: 200, json: { success: true } };
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const content = new TextEncoder().encode('Hello Synology').buffer;
    const mtimeMs = 1730000000000;

    await client.uploadFile('/homes/user/Vault', 'test.txt', content, mtimeMs);

    expect(capturedBody).toBeDefined();
    const bodyStr = new TextDecoder().decode(capturedBody);
    expect(bodyStr).toContain('Content-Disposition: form-data; name="mtime"\r\n\r\n1730000000000\r\n');
    expect(bodyStr).not.toContain('name="mtime"\r\n\r\n1730000000\r\n');
  });

  it('should convert legacy second-level mtime values to milliseconds during upload', async () => {
    let capturedBody: ArrayBuffer | undefined;
    const mockHttp: HttpRequester = vi.fn().mockImplementation(async (options: HttpRequestOptions) => {
      capturedBody = options.body as ArrayBuffer;
      return { status: 200, json: { success: true } };
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const content = new TextEncoder().encode('Legacy seconds').buffer;

    await client.uploadFile('/homes/user/Vault', 'legacy.txt', content, 1730000000);

    const bodyStr = new TextDecoder().decode(capturedBody);
    expect(bodyStr).toContain('Content-Disposition: form-data; name="mtime"\r\n\r\n1730000000000\r\n');
  });

  it('should handle case mismatch between remoteVaultRoot and return paths in listFiles', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: true,
        data: {
          files: [
            {
              path: '/Homes/User/ObsidianVault/Folder/note.md',
              name: 'note.md',
              isdir: false,
              additional: {
                time: { mtime: 1700000000 },
                size: 512,
              },
            },
          ],
        },
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const items = await client.listFiles('/homes/user/obsidianvault/Folder');

    expect(items).toHaveLength(1);
    expect(items[0].path).toBe('note.md');
    expect(items[0].fullRemotePath).toBe('/Homes/User/ObsidianVault/Folder/note.md');
  });

  it('should skip ignored directories such as .git and #recycle before recursing (P1-5)', async () => {
    const mockHttp: HttpRequester = vi.fn().mockImplementation(async (options: HttpRequestOptions) => {
      if (options.url.includes(encodeURIComponent('/homes/user/Vault/notes'))) {
        return {
          status: 200,
          json: {
            success: true,
            data: {
              files: [
                {
                  path: '/homes/user/Vault/notes/ok.md',
                  name: 'ok.md',
                  isdir: false,
                  additional: { time: { mtime: 1730000000 }, size: 10 },
                },
              ],
            },
          },
        };
      }
      return {
        status: 200,
        json: {
          success: true,
          data: {
            files: [
              { path: '/homes/user/Vault/.git', name: '.git', isdir: true },
              { path: '/homes/user/Vault/#recycle', name: '#recycle', isdir: true },
              { path: '/homes/user/Vault/@eaDir', name: '@eaDir', isdir: true },
              { path: '/homes/user/Vault/notes', name: 'notes', isdir: true },
            ],
          },
        },
      };
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const patterns = ['.git/**', '#recycle/**', '@eaDir/**'];
    const items = await client.listFiles(
      '/homes/user/Vault',
      undefined,
      0,
      new Set<string>(),
      '',
      (relPath) => isIgnored(relPath, patterns)
    );

    expect(items.map((i) => i.path)).toEqual(['notes', 'notes/ok.md']);
    // Only root folder + /notes should be queried; .git, #recycle, @eaDir must never be fetched
    expect(mockHttp).toHaveBeenCalledTimes(2);
    const requestedUrls = (mockHttp as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => (c[0] as HttpRequestOptions).url
    );
    expect(requestedUrls.some((u) => u.includes('.git'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('%23recycle'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('eaDir'))).toBe(false);
  });

  it('should not falsely prune directory via bare filename literal when isdir uses trailing slash', async () => {
    const mockHttp: HttpRequester = vi.fn().mockImplementation(async (options: HttpRequestOptions) => {
      if (options.url.includes(encodeURIComponent('/homes/user/Vault/archive'))) {
        return {
          status: 200,
          json: {
            success: true,
            data: {
              files: [
                {
                  path: '/homes/user/Vault/archive/note.md',
                  name: 'note.md',
                  isdir: false,
                  additional: { time: { mtime: 1730000000 }, size: 12 },
                },
              ],
            },
          },
        };
      }
      return {
        status: 200,
        json: {
          success: true,
          data: {
            files: [
              { path: '/homes/user/Vault/.git', name: '.git', isdir: true },
              { path: '/homes/user/Vault/archive', name: 'archive', isdir: true },
            ],
          },
        },
      };
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const patterns = ['.git/**', 'archive'];
    const items = await client.listFiles(
      '/homes/user/Vault',
      undefined,
      0,
      new Set<string>(),
      '',
      (relPath, isdir) => isIgnored(isdir ? `${relPath}/` : relPath, patterns)
    );

    expect(items.map((i) => i.path)).toEqual(['archive', 'archive/note.md']);
  });

  it('should read single remote file metadata via getRemoteFileInfo (P0-2)', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: true,
        data: {
          files: [
            {
              path: '/homes/user/Vault/note.md',
              name: 'note.md',
              isdir: false,
              additional: {
                time: { mtime: 1730000123 },
                size: 456,
              },
            },
          ],
        },
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const info = await client.getRemoteFileInfo('/homes/user/Vault/note.md');

    expect(mockHttp).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringContaining(
          `path=${encodeURIComponent(JSON.stringify(['/homes/user/Vault/note.md']))}`
        ),
      })
    );
    expect(mockHttp).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringContaining(
          `additional=${encodeURIComponent(JSON.stringify(['time', 'size']))}`
        ),
      })
    );
    expect(info).toEqual({
      mtime: 1730000123 * 1000,
      size: 456,
      md5: undefined,
    });
  });

  it('should fall back to unbracketed path in getRemoteFileInfo when DSM returns error 101', async () => {
    const mockHttp: HttpRequester = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        json: { success: false, error: { code: 101 } },
      })
      .mockResolvedValueOnce({
        status: 200,
        json: {
          success: true,
          data: {
            files: [
              {
                path: '/homes/user/Vault/note.md',
                isdir: false,
                additional: { time: { mtime: 1730000456 }, size: 789 },
              },
            ],
          },
        },
      });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');
    const info = await client.getRemoteFileInfo('/homes/user/Vault/note.md');

    expect(mockHttp).toHaveBeenCalledTimes(2);
    expect(info).toEqual({
      mtime: 1730000456 * 1000,
      size: 789,
      md5: undefined,
    });
  });

  it('should treat DSM error 408 as idempotent success in deleteFile (P2-8)', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: {
        success: false,
        error: { code: 408 },
      },
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('test_sid_12345');

    await expect(client.deleteFile('/homes/user/Vault/already-gone.md')).resolves.toBeUndefined();
  });

  it('should classify session expiration strictly by SynologyApiError code (P2-7)', () => {
    expect(isSessionExpiredError(new SynologyApiError('expired', 105))).toBe(true);
    expect(isSessionExpiredError(new SynologyApiError('expired', 106))).toBe(true);
    expect(isSessionExpiredError(new SynologyApiError('expired', 107))).toBe(true);
    expect(isSessionExpiredError(new SynologyApiError('expired', 119))).toBe(true);
    expect(isSessionExpiredError(new SynologyApiError('missing', 408))).toBe(false);
    // Port or path numbers like 1105 must never trigger false session expiry
    expect(isSessionExpiredError(new Error('Connection refused at 192.168.1.1:1105'))).toBe(false);
  });

  it('should refresh expired SID only once across concurrent requests and retry cleanly (P2-7)', async () => {
    let expiredOnce = true;
    const mockHttp: HttpRequester = vi.fn().mockImplementation(async (options: HttpRequestOptions) => {
      if (options.url.includes('_sid=old_sid')) {
        return {
          status: 200,
          json: { success: false, error: { code: 106 } },
        };
      }
      if (options.url.includes('_sid=fresh_sid')) {
        return {
          status: 200,
          arrayBuffer: new TextEncoder().encode('ok').buffer,
        };
      }
      return { status: 400 };
    });

    const onSessionExpired = vi.fn().mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      if (expiredOnce) {
        expiredOnce = false;
        return 'fresh_sid';
      }
      return 'fresh_sid_2';
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp, onSessionExpired);
    client.setSid('old_sid');

    const [a, b, c] = await Promise.all([
      client.downloadFile('/vault/a.md'),
      client.downloadFile('/vault/b.md'),
      client.downloadFile('/vault/c.md'),
    ]);

    expect(a.byteLength).toBe(2);
    expect(b.byteLength).toBe(2);
    expect(c.byteLength).toBe(2);
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
    expect(client.getSid()).toBe('fresh_sid');
  });

  it('should URL-encode _sid across all endpoints (P2-9)', async () => {
    const mockHttp: HttpRequester = vi.fn().mockResolvedValue({
      status: 200,
      json: { success: true, data: { files: [] } },
    });

    const specialSid = 'abc+def/ghi=123';
    const encodedSid = encodeURIComponent(specialSid);
    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid(specialSid);

    await client.listFiles('/vault');
    await client.deleteFile('/vault/x.md');
    await client.logout();

    const urls = (mockHttp as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => (c[0] as HttpRequestOptions).url
    );
    expect(urls.every((u) => u.includes(`_sid=${encodedSid}`))).toBe(true);
  });

  it('should create folders idempotently with JSON array params and 101/1100 fallbacks (v1.3.8)', async () => {
    const mockHttp: HttpRequester = vi
      .fn()
      // 1. Error 101 triggers unbracketed retry
      .mockResolvedValueOnce({ status: 200, json: { success: false, error: { code: 101 } } })
      .mockResolvedValueOnce({ status: 200, json: { success: true } })
      // 2. Error 1100 triggers getRemoteFileInfo check and succeeds when folder already exists
      .mockResolvedValueOnce({
        status: 200,
        json: { success: false, error: { code: 1100, errors: [{ code: 1100 }] } },
      })
      .mockResolvedValueOnce({
        status: 200,
        json: {
          success: true,
          data: { files: [{ path: '/v/.syno-recovery-backups', additional: { size: 0 } }] },
        },
      });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('sid_test');

    await client.createFolder('/v', '.syno-recovery-backups');
    const calls = (mockHttp as ReturnType<typeof vi.fn>).mock.calls;
    expect((calls[0][0] as HttpRequestOptions).method).toBe('POST');
    expect(String((calls[0][0] as HttpRequestOptions).body)).toContain(
      `folder_path=${encodeURIComponent('["/v"]')}`
    );
    expect(String((calls[1][0] as HttpRequestOptions).body)).toContain(
      `folder_path=${encodeURIComponent('/v')}`
    );

    await expect(
      client.createFolder('/v', '.syno-recovery-backups')
    ).resolves.toBeUndefined();
  });

  it('should move files via POST CopyMove with remove_src=true, batching, polling, and timeout cancellation (v1.3.8)', async () => {
    let statusCalls = 0;
    const mockHttp: HttpRequester = vi.fn().mockImplementation(async (opts: HttpRequestOptions) => {
      const body = String(opts.body || '');
      if (body.includes('method=start')) {
        return { status: 200, json: { success: true, data: { taskid: 'task_move_1' } } };
      }
      if (body.includes('method=status')) {
        statusCalls++;
        return {
          status: 200,
          json: { success: true, data: { finished: statusCalls % 2 === 0 } },
        };
      }
      if (body.includes('method=stop')) {
        return { status: 200, json: { success: true } };
      }
      return { status: 400 };
    });

    const client = new SynologyApiClient('https://my-nas.quickconnect.to', mockHttp);
    client.setSid('sid_move');

    // Batch 3 files with batchSize=2 -> 2 CopyMove batches
    await client.moveFiles(['/v/a.md', '/v/b.md', '/v/c.md'], '/v/.syno-recovery-backups/run1', {
      batchSize: 2,
      pollDelaysMs: [0],
    });

    const calls = (mockHttp as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[0] as HttpRequestOptions
    );
    const startCalls = calls.filter((c) => String(c.body).includes('method=start'));
    expect(startCalls).toHaveLength(2);
    expect(startCalls.every((c) => c.method === 'POST')).toBe(true);
    expect(startCalls.every((c) => String(c.body).includes('remove_src=true'))).toBe(true);
    expect(String(startCalls[0].body)).toContain(
      encodeURIComponent(JSON.stringify(['/v/a.md', '/v/b.md']))
    );
    expect(String(startCalls[1].body)).toContain(encodeURIComponent(JSON.stringify(['/v/c.md'])));

    // Timeout case calls method=stop and throws
    const hangingHttp: HttpRequester = vi.fn().mockImplementation(async (opts: HttpRequestOptions) => {
      const body = String(opts.body || '');
      if (body.includes('method=start')) {
        return { status: 200, json: { success: true, data: { taskid: 'task_hang' } } };
      }
      if (body.includes('method=status')) {
        return { status: 200, json: { success: true, data: { finished: false } } };
      }
      return { status: 200, json: { success: true } };
    });
    const slowClient = new SynologyApiClient('https://my-nas.quickconnect.to', hangingHttp);
    slowClient.setSid('sid_hang');

    await expect(
      slowClient.moveFiles(['/v/stuck.md'], '/v/.syno-recovery-backups/run1', {
        timeoutMs: 1,
        pollDelaysMs: [5],
      })
    ).rejects.toThrow(/timed out/i);
    const stopCalled = (hangingHttp as ReturnType<typeof vi.fn>).mock.calls.some((c) =>
      String((c[0] as HttpRequestOptions).body).includes('method=stop')
    );
    expect(stopCalled).toBe(true);
  });
});

