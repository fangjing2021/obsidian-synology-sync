import { RemoteFileItem } from '../types';

export interface HttpRequestOptions {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
}

export interface HttpResponse {
  status: number;
  headers?: Record<string, string>;
  json?: unknown;
  arrayBuffer?: ArrayBuffer;
  text?: string;
}

export type HttpRequester = (options: HttpRequestOptions) => Promise<HttpResponse>;
export type SessionRefreshHandler = () => Promise<string>;

export const SESSION_EXPIRED_CODES = new Set([105, 106, 107, 119]);

export class SynologyApiError extends Error {
  public readonly code?: number;

  constructor(message: string, code?: number) {
    super(message);
    this.name = 'SynologyApiError';
    this.code = code;
  }
}

export function isSessionExpiredError(err: unknown): boolean {
  return (
    err instanceof SynologyApiError &&
    err.code !== undefined &&
    SESSION_EXPIRED_CODES.has(err.code)
  );
}

export interface SynoApiErrorDetail {
  code?: number;
  path?: string;
}

export interface SynoApiErrorPayload {
  code?: number;
  errors?: SynoApiErrorDetail[];
}

export interface SynoApiResponse<T = Record<string, unknown>> {
  success: boolean;
  data?: T;
  error?: SynoApiErrorPayload;
}

export interface SynoRawFileItem {
  path: string;
  name?: string;
  isdir?: boolean;
  code?: number;
  additional?: {
    time?: {
      mtime?: number;
    };
    size?: number;
    md5?: string;
  };
}

export interface RemoteFileMeta {
  mtime: number;
  size: number;
  md5?: string;
}

interface LoginData {
  sid?: string;
}

interface FileListData {
  total?: number;
  offset?: number;
  files?: SynoRawFileItem[];
}

interface CopyMoveStartData {
  taskid?: string;
}

interface CopyMoveStatusData {
  finished?: boolean;
  code?: number;
  errors?: SynoApiErrorDetail[];
}


function asSynoResponse<T>(raw: unknown): SynoApiResponse<T> | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  return raw as SynoApiResponse<T>;
}

function generateMultipartBoundary(): string {
  const randomSuffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  return `----SynoSyncFormBoundary${randomSuffix}`;
}

export class SynologyApiClient {
  private baseUrl: string;
  private sid: string = '';
  private http: HttpRequester;
  private onSessionExpired?: SessionRefreshHandler;
  private refreshPromise: Promise<string> | null = null;

  constructor(
    baseUrl: string,
    http: HttpRequester,
    onSessionExpired?: SessionRefreshHandler
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.http = http;
    this.onSessionExpired = onSessionExpired;
  }

  setOnSessionExpired(handler?: SessionRefreshHandler): void {
    this.onSessionExpired = handler;
  }

  setSid(sid: string): void {
    this.sid = sid;
  }

  getSid(): string {
    return this.sid;
  }

  private async refreshSession(): Promise<string> {
    if (!this.onSessionExpired) {
      throw new Error('No session refresh handler configured');
    }
    if (!this.refreshPromise) {
      this.refreshPromise = this.onSessionExpired()
        .then((newSid) => {
          this.sid = newSid;
          return newSid;
        })
        .finally(() => {
          this.refreshPromise = null;
        });
    }
    return this.refreshPromise;
  }

  private async withSessionRetry<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err: unknown) {
      if (this.onSessionExpired && isSessionExpiredError(err)) {
        await this.refreshSession();
        return await op();
      }
      throw err;
    }
  }

  async login(account: string, passwd: string, otpCode?: string): Promise<string> {
    const buildAuthBody = (version: number) => {
      let params = `api=SYNO.API.Auth&version=${version}&method=login&account=${encodeURIComponent(account)}&passwd=${encodeURIComponent(passwd)}&session=FileStation&format=sid`;
      if (otpCode) {
        params += `&otp_code=${encodeURIComponent(otpCode)}`;
      }
      return params;
    };

    const url = `${this.baseUrl}/webapi/auth.cgi`;
    let res = await this.http({
      url,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: buildAuthBody(6),
    });
    let json = asSynoResponse<LoginData>(res.json);

    // Fallback to version=3 when older DSM returns error 104 (version not supported)
    if (json && !json.success && json.error?.code === 104) {
      res = await this.http({
        url,
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: buildAuthBody(3),
      });
      json = asSynoResponse<LoginData>(res.json);
    }

    if (!json) {
      if (
        res.text &&
        (res.text.includes('<!doctype') || res.text.includes('<html') || res.text.includes('<script'))
      ) {
        throw new SynologyApiError(
          `Cannot reach Synology DSM API directly (${this.baseUrl} returned HTML instead of JSON). Please verify your QuickConnect ID and ensure QuickConnect relay is enabled in DSM.`
        );
      }
      throw new SynologyApiError(`Invalid response from server (Status: ${res.status})`);
    }

    if (!json.success || !json.data?.sid) {
      const code = json.error?.code;
      throw new SynologyApiError(
        `Authentication failed (Error code: ${code ?? 'unknown'})`,
        typeof code === 'number' ? code : undefined
      );
    }

    this.sid = json.data.sid;
    return this.sid;
  }

  async logout(): Promise<void> {
    if (!this.sid) return;
    const url = `${this.baseUrl}/webapi/auth.cgi?api=SYNO.API.Auth&version=6&method=logout&session=FileStation&_sid=${encodeURIComponent(this.sid)}`;
    try {
      await this.http({ url, method: 'GET' });
    } finally {
      this.sid = '';
    }
  }

  async listFiles(
    remoteVaultRoot: string,
    currentFolder?: string,
    depth = 0,
    visitedPaths: Set<string> = new Set<string>(),
    relativeDir = '',
    shouldIgnore?: (relPath: string, isDir: boolean) => boolean
  ): Promise<RemoteFileItem[]> {
    const cleanRoot = remoteVaultRoot.replace(/\/+$/, '');
    const folderToQuery = currentFolder ? currentFolder.replace(/\/+$/, '') : cleanRoot;

    // Prevent infinite recursion on circular symlinks or extreme nesting
    if (depth > 30 || visitedPaths.has(folderToQuery)) {
      return [];
    }
    visitedPaths.add(folderToQuery);

    let offset = 0;
    const limit = 1000;
    const allRawFiles: SynoRawFileItem[] = [];

    // Fetch directory entries with pagination
    while (true) {
      const pageData = await this.withSessionRetry(async () => {
        const url = `${this.baseUrl}/webapi/entry.cgi?api=SYNO.FileStation.List&version=2&method=list&folder_path=${encodeURIComponent(folderToQuery)}&offset=${offset}&limit=${limit}&additional=time,size,md5&_sid=${encodeURIComponent(this.sid)}`;
        const res = await this.http({ url, method: 'GET' });
        const json = asSynoResponse<FileListData>(res.json);

        if (!json || !json.success) {
          const code = json?.error?.code;
          throw new SynologyApiError(
            `Failed to list files under ${folderToQuery} (Error code: ${code ?? 'unknown'})`,
            typeof code === 'number' ? code : undefined
          );
        }
        return json.data;
      });

      const files: SynoRawFileItem[] = pageData?.files || [];
      allRawFiles.push(...files);
      const total = typeof pageData?.total === 'number' ? pageData.total : 0;

      if (files.length === 0) {
        break;
      }
      if (total > 0) {
        if (allRawFiles.length >= total) {
          break;
        }
      } else if (files.length < limit) {
        break;
      }
      offset += files.length;
    }

    let results: RemoteFileItem[] = [];

    for (const f of allRawFiles) {
      const fullPath: string = f.path;
      let relPath = '';
      if (f.name) {
        relPath = relativeDir ? `${relativeDir}/${f.name}` : f.name;
      } else {
        if (fullPath.toLowerCase().startsWith(cleanRoot.toLowerCase())) {
          relPath = fullPath.slice(cleanRoot.length);
        } else {
          relPath = fullPath;
        }
      }
      relPath = relPath.replace(/^\/+/, '');
      const isdir = Boolean(f.isdir);

      // Skip ignored files and directories before recursing into them (.git / #recycle / @eaDir / configDir)
      if (shouldIgnore && shouldIgnore(relPath, isdir)) {
        continue;
      }

      results.push({
        path: relPath,
        fullRemotePath: fullPath,
        isdir,
        mtime: f.additional?.time?.mtime ? f.additional.time.mtime * 1000 : 0,
        size: f.additional?.size || 0,
        md5: f.additional?.md5 || undefined,
      });

      if (isdir) {
        const subFiles = await this.listFiles(
          remoteVaultRoot,
          fullPath,
          depth + 1,
          visitedPaths,
          relPath,
          shouldIgnore
        );
        results = results.concat(subFiles);
      }
    }

    return results;
  }

  async getRemoteFileInfo(fullRemotePath: string): Promise<RemoteFileMeta | null> {
    return await this.withSessionRetry(async () => {
      const fetchInfo = async (useJsonArrays: boolean) => {
        const pathParam = useJsonArrays ? JSON.stringify([fullRemotePath]) : fullRemotePath;
        const additionalParam = useJsonArrays ? JSON.stringify(['time', 'size']) : 'time,size';
        const url = `${this.baseUrl}/webapi/entry.cgi?api=SYNO.FileStation.List&version=2&method=getinfo&path=${encodeURIComponent(pathParam)}&additional=${encodeURIComponent(additionalParam)}&_sid=${encodeURIComponent(this.sid)}`;
        const res = await this.http({ url, method: 'GET' });
        return asSynoResponse<FileListData>(res.json);
      };

      let json = await fetchInfo(true);
      if (json && !json.success && json.error?.code === 101) {
        json = await fetchInfo(false);
      }

      if (!json || !json.success) {
        const code = json?.error?.code;
        if (typeof code === 'number' && SESSION_EXPIRED_CODES.has(code)) {
          throw new SynologyApiError(
            `Session expired while reading info for ${fullRemotePath} (Error code: ${code})`,
            code
          );
        }
        return null;
      }
      const file = json.data?.files?.[0];
      if (!file || file.code) return null;
      return {
        mtime: file.additional?.time?.mtime ? file.additional.time.mtime * 1000 : 0,
        size: file.additional?.size ?? 0,
        md5: file.additional?.md5 || undefined,
      };
    });
  }

  async uploadFile(
    targetFolder: string,
    fileName: string,
    content: ArrayBuffer,
    mtimeMs?: number
  ): Promise<void> {
    await this.withSessionRetry(async () => {
      const url = `${this.baseUrl}/webapi/entry.cgi?api=SYNO.FileStation.Upload&version=2&method=upload&_sid=${encodeURIComponent(this.sid)}`;
      const boundary = generateMultipartBoundary();
      const safeFileName = fileName.replace(/[\r\n]/g, '').replace(/"/g, '\\"');

      let mtimePart = '';
      if (typeof mtimeMs === 'number' && Number.isFinite(mtimeMs) && mtimeMs > 0) {
        // SYNO.FileStation.Upload v2 interprets mtime as Unix timestamp in milliseconds
        const ms = Math.floor(mtimeMs < 1e11 ? mtimeMs * 1000 : mtimeMs);
        mtimePart = `--${boundary}\r\nContent-Disposition: form-data; name="mtime"\r\n\r\n${ms}\r\n`;
      }

      const encoder = new TextEncoder();
      const prefix =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="api"\r\n\r\nSYNO.FileStation.Upload\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="version"\r\n\r\n2\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="method"\r\n\r\nupload\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="_sid"\r\n\r\n${this.sid}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="path"\r\n\r\n${targetFolder}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="create_parents"\r\n\r\ntrue\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n` +
        mtimePart +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${safeFileName}"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`;

      const suffix = `\r\n--${boundary}--\r\n`;

      const prefixBytes = encoder.encode(prefix);
      const suffixBytes = encoder.encode(suffix);
      const contentBytes = new Uint8Array(content);

      const merged = new Uint8Array(
        prefixBytes.length + contentBytes.length + suffixBytes.length
      );
      merged.set(prefixBytes, 0);
      merged.set(contentBytes, prefixBytes.length);
      merged.set(suffixBytes, prefixBytes.length + contentBytes.length);

      const res = await this.http({
        url,
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body: merged.buffer,
      });

      const json = asSynoResponse(res.json);
      if (!json || !json.success) {
        const code = json?.error?.code;
        throw new SynologyApiError(
          `Upload failed for ${fileName} (Error code: ${code ?? 'unknown'})`,
          typeof code === 'number' ? code : undefined
        );
      }
    });
  }

  async downloadFile(fullRemotePath: string): Promise<ArrayBuffer> {
    return await this.withSessionRetry(async () => {
      let url = `${this.baseUrl}/webapi/entry.cgi?api=SYNO.FileStation.Download&version=2&method=download&path=${encodeURIComponent(fullRemotePath)}&mode=open&_sid=${encodeURIComponent(this.sid)}`;
      let redirectCount = 0;
      const maxRedirects = 5;

      while (redirectCount < maxRedirects) {
        const res = await this.http({ url, method: 'GET' });
        const json = asSynoResponse(res.json);
        if (json && json.success === false) {
          const code = json.error?.code;
          throw new SynologyApiError(
            `Failed to download ${fullRemotePath} (Error code: ${code ?? 'unknown'})`,
            typeof code === 'number' ? code : undefined
          );
        }

        if (res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) {
          const location = res.headers?.['location'] || res.headers?.['Location'];
          if (location) {
            redirectCount++;
            if (location.startsWith('http://') || location.startsWith('https://')) {
              url = location;
            } else {
              url = `${this.baseUrl}${location.startsWith('/') ? '' : '/'}${location}`;
            }
            continue;
          }
        }

        if (res.status !== 200) {
          throw new SynologyApiError(
            `Failed to download ${fullRemotePath} (Status: ${res.status})`
          );
        }
        return res.arrayBuffer || new ArrayBuffer(0);
      }

      throw new SynologyApiError(
        `Too many redirects while downloading ${fullRemotePath}`
      );
    });
  }

  async deleteFile(fullRemotePath: string): Promise<void> {
    await this.withSessionRetry(async () => {
      const url = `${this.baseUrl}/webapi/entry.cgi?api=SYNO.FileStation.Delete&version=2&method=delete&path=${encodeURIComponent(fullRemotePath)}&_sid=${encodeURIComponent(this.sid)}`;
      const res = await this.http({ url, method: 'GET' });
      const json = asSynoResponse(res.json);
      if (!json || !json.success) {
        const code = json?.error?.code;
        // 408: No such file or directory — treat as idempotent success when already deleted remotely
        if (code === 408) {
          return;
        }
        throw new SynologyApiError(
          `Failed to delete ${fullRemotePath} (Error code: ${code ?? 'unknown'})`,
          typeof code === 'number' ? code : undefined
        );
      }
    });
  }

  /**
   * Creates a folder on Synology NAS idempotently (treats existing folder as success).
   */
  async createFolder(
    parentFolderPath: string,
    name: string,
    forceParent = true
  ): Promise<void> {
    const cleanParent = parentFolderPath.replace(/\/+$/, '') || '/';
    const cleanName = name.replace(/^\/+|\/+$/g, '');
    if (!cleanName) return;

    await this.withSessionRetry(async () => {
      const sendCreate = async (useJsonArrays: boolean) => {
        const folderParam = useJsonArrays ? JSON.stringify([cleanParent]) : cleanParent;
        const nameParam = useJsonArrays ? JSON.stringify([cleanName]) : cleanName;
        const body =
          `api=SYNO.FileStation.CreateFolder&version=2&method=create` +
          `&folder_path=${encodeURIComponent(folderParam)}` +
          `&name=${encodeURIComponent(nameParam)}` +
          `&force_parent=${forceParent ? 'true' : 'false'}` +
          `&_sid=${encodeURIComponent(this.sid)}`;
        const res = await this.http({
          url: `${this.baseUrl}/webapi/entry.cgi`,
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
        });
        return asSynoResponse(res.json);
      };

      let json = await sendCreate(true);
      if (json && !json.success && json.error?.code === 101) {
        json = await sendCreate(false);
      }

      if (json && json.success) {
        return;
      }

      const topCode = json?.error?.code;
      const subCode = json?.error?.errors?.[0]?.code;
      const effectiveCode = typeof subCode === 'number' ? subCode : topCode;
      if (typeof topCode === 'number' && SESSION_EXPIRED_CODES.has(topCode)) {
        throw new SynologyApiError(
          `Session expired creating folder ${cleanParent}/${cleanName} (Error code: ${topCode})`,
          topCode
        );
      }

      // Error 1100 may indicate the folder already exists; verify before throwing
      if (topCode === 1100) {
        const target = cleanParent === '/' ? `/${cleanName}` : `${cleanParent}/${cleanName}`;
        const existing = await this.getRemoteFileInfo(target).catch(() => null);
        if (existing !== null) {
          return;
        }
      }

      throw new SynologyApiError(
        `Failed to create folder ${cleanParent}/${cleanName} (Error code: ${effectiveCode ?? 'unknown'})`,
        typeof effectiveCode === 'number' ? effectiveCode : undefined
      );
    });
  }

  /**
   * Ensures a nested relative folder exists under `remoteRoot`, caching verified segments.
   */
  async ensureRemoteFolder(
    remoteRoot: string,
    relativeDir: string,
    verifiedCache?: Set<string>
  ): Promise<string> {
    const cleanRoot = remoteRoot.replace(/\/+$/, '');
    const cleanRel = relativeDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleanRel) return cleanRoot;

    const segments = cleanRel.split('/').filter((s) => s.length > 0);
    let current = cleanRoot;
    for (const segment of segments) {
      const next = `${current}/${segment}`;
      if (!verifiedCache?.has(next)) {
        await this.createFolder(current, segment, true);
        verifiedCache?.add(next);
      }
      current = next;
    }
    return current;
  }

  /**
   * Atomically moves remote files/folders into `destFolderPath` via POST CopyMove (remove_src=true).
   * Batches requests to avoid URL/payload limits and polls task status until finished.
   */
  async moveFiles(
    paths: string[],
    destFolderPath: string,
    options?: {
      overwrite?: boolean;
      timeoutMs?: number;
      pollDelaysMs?: number[];
      batchSize?: number;
    }
  ): Promise<void> {
    if (paths.length === 0) return;

    const cleanDest = destFolderPath.replace(/\/+$/, '');
    const overwrite = options?.overwrite ?? true;
    const timeoutMs = options?.timeoutMs ?? 120_000;
    const pollDelays = options?.pollDelaysMs ?? [500, 1000, 1500, 2000];
    const batchSize = options?.batchSize ?? 60;

    for (let i = 0; i < paths.length; i += batchSize) {
      const batch = paths.slice(i, i + batchSize);
      const taskId = await this.withSessionRetry(async () => {
        const startMove = async (quoteDest: boolean) => {
          const destParam = quoteDest ? JSON.stringify(cleanDest) : cleanDest;
          const body =
            `api=SYNO.FileStation.CopyMove&version=3&method=start` +
            `&path=${encodeURIComponent(JSON.stringify(batch))}` +
            `&dest_folder_path=${encodeURIComponent(destParam)}` +
            `&remove_src=true` +
            `&overwrite=${overwrite ? 'true' : 'false'}` +
            `&_sid=${encodeURIComponent(this.sid)}`;
          const res = await this.http({
            url: `${this.baseUrl}/webapi/entry.cgi`,
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
          });
          return asSynoResponse<CopyMoveStartData>(res.json);
        };

        let json = await startMove(false);
        if (json && !json.success && json.error?.code === 101) {
          json = await startMove(true);
        }

        if (!json || !json.success || !json.data?.taskid) {
          const code = json?.error?.code;
          throw new SynologyApiError(
            `Failed to start remote move to ${cleanDest} (Error code: ${code ?? 'unknown'})`,
            typeof code === 'number' ? code : undefined
          );
        }
        return json.data.taskid;
      });

      const startedAt = Date.now();
      let pollAttempt = 0;

      while (true) {
        const delayMs = pollDelays[Math.min(pollAttempt, pollDelays.length - 1)] ?? 1000;
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        pollAttempt++;

        const statusData = await this.withSessionRetry(async () => {
          const body =
            `api=SYNO.FileStation.CopyMove&version=3&method=status` +
            `&taskid=${encodeURIComponent(taskId)}` +
            `&_sid=${encodeURIComponent(this.sid)}`;
          const res = await this.http({
            url: `${this.baseUrl}/webapi/entry.cgi`,
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
          });
          const json = asSynoResponse<CopyMoveStatusData>(res.json);
          if (!json || !json.success || !json.data) {
            const code = json?.error?.code;
            throw new SynologyApiError(
              `Failed while polling remote move task ${taskId} (Error code: ${code ?? 'unknown'})`,
              typeof code === 'number' ? code : undefined
            );
          }
          return json.data;
        });

        if (statusData.finished) {
          const innerError = statusData.errors?.[0]?.code;
          const statusCode =
            typeof statusData.code === 'number' && statusData.code !== 0
              ? statusData.code
              : typeof innerError === 'number'
                ? innerError
                : undefined;
          if (statusCode !== undefined) {
            throw new SynologyApiError(
              `Remote move to ${cleanDest} failed during execution (Error code: ${statusCode})`,
              statusCode
            );
          }
          break;
        }

        if (Date.now() - startedAt > timeoutMs) {
          // Best-effort task cancellation so orphan background jobs do not linger on NAS
          await this.http({
            url: `${this.baseUrl}/webapi/entry.cgi`,
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body:
              `api=SYNO.FileStation.CopyMove&version=3&method=stop` +
              `&taskid=${encodeURIComponent(taskId)}` +
              `&_sid=${encodeURIComponent(this.sid)}`,
          }).catch(() => undefined);

          throw new SynologyApiError(
            `Remote move to ${cleanDest} timed out after ${timeoutMs}ms`
          );
        }
      }
    }
  }
}

