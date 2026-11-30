import { describe, it, expect } from 'vitest';
import {
  buffersEqual,
  computeContentHash,
  isConflictFilePath,
  parseConflictTimestampMs,
  partitionRemoteConflicts,
  planLocalConflictCleanup,
  stripConflictSuffixes,
} from '../src/sync/conflict-cleaner';
import { LocalFileItem, RemoteFileItem } from '../src/types';

function buf(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

describe('conflict-cleaner (v1.3.8)', () => {
  it('detects and greedily strips single and nested conflict suffixes without harming normal parentheses', () => {
    expect(isConflictFilePath('welcome.md')).toBe(false);
    expect(isConflictFilePath('Notes (v2).md')).toBe(false);
    expect(isConflictFilePath('welcome (conflict-syno-2026-10-26T14-24-36).md')).toBe(true);
    expect(
      isConflictFilePath(
        'folder.v1/欢迎 (conflict-syno-2026-10-26T14-24-36) (conflict-syno-2026-10-29T18-03-51).md'
      )
    ).toBe(true);
    expect(isConflictFilePath('LICENSE (conflict-syno-2026-10-26T14-24-36)')).toBe(true);

    expect(
      stripConflictSuffixes(
        'folder.v1/00. Guide (conflict-syno-2026-10-26T14-24-36) (conflict-syno-2026-10-29T18-03-51).md'
      )
    ).toBe('folder.v1/00. Guide.md');
    expect(stripConflictSuffixes('Notes (v2) (conflict-syno-2026-10-26T14-24-36).md')).toBe(
      'Notes (v2).md'
    );
    expect(stripConflictSuffixes('LICENSE (conflict-syno-2026-10-26T14-24-36)')).toBe('LICENSE');
  });

  it('parses latest UTC timestamp from single and nested conflict markers', () => {
    expect(parseConflictTimestampMs('plain.md')).toBeNull();
    expect(parseConflictTimestampMs('bad (conflict-syno-not-a-date).md')).toBeNull();
    expect(parseConflictTimestampMs('note (conflict-syno-2026-10-26T14-24-36).md')).toBe(
      Date.UTC(2026, 9, 26, 14, 24, 36)
    );
    expect(
      parseConflictTimestampMs(
        'note (conflict-syno-2026-10-26T14-24-36) (conflict-syno-2026-10-29T18-03-51).md'
      )
    ).toBe(Date.UTC(2026, 9, 29, 18, 3, 51));
  });

  it('computes identical SHA-256 digests and byte equality accurately', async () => {
    const a1 = buf('hello obsidian');
    const a2 = buf('hello obsidian');
    const b = buf('hello synology');
    expect(buffersEqual(a1, a2)).toBe(true);
    expect(buffersEqual(a1, b)).toBe(false);
    expect(await computeContentHash(a1)).toBe(await computeContentHash(a2));
    expect(await computeContentHash(a1)).not.toBe(await computeContentHash(b));
  });

  it('deduplicates identical and nested diff conflict clones while leaving base files untouched', async () => {
    const fileContents: Record<string, string> = {
      'welcome.md': 'current welcome',
      'welcome (conflict-syno-2026-10-26T14-24-36).md': 'current welcome',
      'welcome (conflict-syno-2026-10-26T14-24-36) (conflict-syno-2026-10-29T18-03-51).md':
        'current welcome',
      'docs/guide.md': 'updated v2 content that is longer',
      'docs/guide (conflict-syno-2026-10-26T14-24-36).md': 'old v1 snapshot',
      'docs/guide (conflict-syno-2026-10-27T06-24-36).md': 'old v1 snapshot',
      'docs/guide (conflict-syno-2026-10-29T18-03-51).md': 'old v1 snapshot',
    };

    const localFiles: LocalFileItem[] = Object.entries(fileContents).map(([path, text], i) => ({
      path,
      mtime: 1796000000000 + i * 1000,
      size: buf(text).byteLength,
    }));

    const plan = await planLocalConflictCleanup(
      localFiles,
      new Set<string>(),
      async (p) => buf(fileContents[p])
    );

    expect(plan.totalConflictCount).toBe(5);
    expect(plan.identicalCount).toBe(2);
    expect(plan.uniqueDiffSnapshotCount).toBe(1);
    expect(plan.diffBasePaths).toEqual(['docs/guide.md']);
    expect(plan.trashPaths).toHaveLength(5);
    expect(plan.keptOrphanPaths).toHaveLength(0);
  });

  it('preserves newest unique copy of orphan conflicts when base note is missing on both sides', async () => {
    const fileContents: Record<string, string> = {
      'orphan (conflict-syno-2026-10-26T14-24-36).md': 'sole surviving snapshot',
      'orphan (conflict-syno-2026-10-27T14-24-36).md': 'sole surviving snapshot',
      'orphan (conflict-syno-2026-10-29T14-24-36).md': 'sole surviving snapshot',
      'remote-backed (conflict-syno-2026-10-29T14-24-36).md': 'has remote base',
    };

    const localFiles: LocalFileItem[] = [
      {
        path: 'orphan (conflict-syno-2026-10-26T14-24-36).md',
        mtime: 1000,
        size: buf(fileContents['orphan (conflict-syno-2026-10-26T14-24-36).md']).byteLength,
      },
      {
        path: 'orphan (conflict-syno-2026-10-27T14-24-36).md',
        mtime: 2000,
        size: buf(fileContents['orphan (conflict-syno-2026-10-27T14-24-36).md']).byteLength,
      },
      {
        path: 'orphan (conflict-syno-2026-10-29T14-24-36).md',
        mtime: 3000,
        size: buf(fileContents['orphan (conflict-syno-2026-10-29T14-24-36).md']).byteLength,
      },
      {
        path: 'remote-backed (conflict-syno-2026-10-29T14-24-36).md',
        mtime: 3000,
        size: buf(fileContents['remote-backed (conflict-syno-2026-10-29T14-24-36).md']).byteLength,
      },
    ];

    const plan = await planLocalConflictCleanup(
      localFiles,
      new Set<string>(['remote-backed.md']),
      async (p) => buf(fileContents[p])
    );

    expect(plan.keptOrphanPaths).toEqual(['orphan (conflict-syno-2026-10-29T14-24-36).md']);
    expect(plan.trashPaths).toEqual(
      expect.arrayContaining([
        'orphan (conflict-syno-2026-10-27T14-24-36).md',
        'orphan (conflict-syno-2026-10-26T14-24-36).md',
        'remote-backed (conflict-syno-2026-10-29T14-24-36).md',
      ])
    );
    expect(plan.trashPaths).toHaveLength(3);
  });

  it('partitions remote conflicts into archivable vs true dual-side orphans', () => {
    const remoteFiles: RemoteFileItem[] = [
      { path: 'a.md', fullRemotePath: '/v/a.md', isdir: false, mtime: 1000, size: 10 },
      {
        path: 'a (conflict-syno-2026-10-26T14-24-36).md',
        fullRemotePath: '/v/a (conflict-syno-2026-10-26T14-24-36).md',
        isdir: false,
        mtime: 1000,
        size: 10,
      },
      {
        path: 'local-only-base (conflict-syno-2026-10-26T14-24-36).md',
        fullRemotePath: '/v/local-only-base (conflict-syno-2026-10-26T14-24-36).md',
        isdir: false,
        mtime: 1000,
        size: 10,
      },
      {
        path: 'true-orphan (conflict-syno-2026-10-26T14-24-36).md',
        fullRemotePath: '/v/true-orphan (conflict-syno-2026-10-26T14-24-36).md',
        isdir: false,
        mtime: 1000,
        size: 10,
      },
    ];

    const part = partitionRemoteConflicts(remoteFiles, new Set(['local-only-base.md']));
    expect(part.archivable.map((f) => f.path)).toEqual([
      'a (conflict-syno-2026-10-26T14-24-36).md',
      'local-only-base (conflict-syno-2026-10-26T14-24-36).md',
    ]);
    expect(part.orphans.map((f) => f.path)).toEqual([
      'true-orphan (conflict-syno-2026-10-26T14-24-36).md',
    ]);
  });
});
