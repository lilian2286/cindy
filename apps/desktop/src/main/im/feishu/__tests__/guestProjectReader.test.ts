import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGuestProjectReader } from '../guestProjectReader.js';

let scratch: string;
let client: string;
let server: string;
let ask: ReturnType<typeof createGuestProjectReader>;

beforeEach(() => {
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'im-read-')));
  client = path.join(scratch, 'client');
  server = path.join(scratch, 'server');
  fs.mkdirSync(path.join(client, 'src'), { recursive: true });
  fs.mkdirSync(server);
  fs.writeFileSync(path.join(client, 'src', 'Badge.cs'), '红点规则\nRedDot.Notify();');
  fs.writeFileSync(path.join(server, 'badge.go'), 'package badge\n红点奖励');
  ask = createGuestProjectReader([client, server], () => {});
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('Feishu group project reader', () => {
  it('locates rules across selected projects and reads results by repo number and relative path', async () => {
    expect(await ask({ action: 'list' })).toEqual({ repos: [{ repo: 1, name: 'client' }, { repo: 2, name: 'server' }] });
    expect(await ask({ action: 'list', repo: 1 })).toMatchObject({ entries: [{ path: 'src', kind: 'directory' }] });
    expect(await ask({ action: 'search', query: '红点' })).toMatchObject({
      matches: expect.arrayContaining([
        expect.objectContaining({ repo: 2, path: 'badge.go', line: 2 }),
        expect.objectContaining({ repo: 1, path: 'src/Badge.cs', line: 1 }),
      ]),
      incomplete: false,
    });
    expect(await ask({ action: 'search', repo: 1, path: 'src', query: 'reddot' })).toMatchObject({
      matches: [{ repo: 1, path: 'src/Badge.cs', line: 2, offset: 0 }],
    });
    expect(await ask({ action: 'search', query: '.*' })).toMatchObject({ matches: [] });
    expect(await ask({ action: 'read', repo: 2, path: 'badge.go' })).toEqual({
      repo: 2, path: 'badge.go', text: 'package badge\n红点奖励', offset: 0,
    });
  });

  it('paginates directory, literal search and long text reads without mixing scopes', async () => {
    for (let i = 0; i < 43; i++) fs.writeFileSync(path.join(client, 'src', i + '.md'), '调优方案' + i);
    const list = { action: 'list', repo: 1, path: 'src' };
    const search = { ...list, action: 'search', query: '调优' };
    for (const [query, field, expected] of [[list, 'entries', 44], [search, 'matches', 43]] as const) {
      const paths = new Set<string>();
      let offset = 0;
      do {
        const page = await ask({ ...query, offset }) as {
          entries: { path: string }[]; matches: { path: string }[]; nextOffset?: number;
        };
        for (const item of page[field]) paths.add(item.path);
        if (!page.nextOffset) break;
        expect(page.nextOffset).toBeGreaterThan(offset);
        offset = page.nextOffset;
      } while (offset < 100);
      expect(offset).toBeGreaterThan(0);
      expect(paths.size).toBe(expected);
    }
    const body = '优化规则'.repeat(1500) + '新版本';
    fs.writeFileSync(path.join(client, 'history.md'), body);
    const read = { action: 'read', repo: 1, path: 'history.md' };
    expect(await ask(read)).toMatchObject({ text: body.slice(0, 6000), nextOffset: 6000, incomplete: true });
    expect(await ask({ ...read, offset: 6000 })).toMatchObject({ text: '新版本' });
    expect(await ask({ ...read, repo: 2 })).toHaveProperty('error');
  });

  it('rejects unsupported calls, malformed paths, hidden files and access outside the selected roots', async () => {
    const read = { action: 'read', repo: 2, path: 'badge.go' };
    for (const args of [
      { ...read, action: 'write' }, { ...read, action: 'shell' }, { ...read, command: 'ignored' },
      { ...read, repo: 0 }, { ...read, repo: 3 }, { ...read, repo: '2' }, { ...read, offset: -1 },
      { ...read, offset: 1.5 }, { action: 'read', path: 'badge.go' }, { action: 'search', query: ' ' },
    ]) expect(await ask(args)).toHaveProperty('error');
    for (const file of [
      '../client/src/Badge.cs', 'src/../../server/badge.go', '\\\\remote\\file.md', 'C:\\Users\\file.md',
      '/etc/file.md', '.git/config', '.env.local', 'badge.go:stream.md', 'a%2fb.md', './badge.go', 'a\0b.md',
      'aux.md', 'work~1/key.md', 'node_modules/source.ts',
    ]) expect(await ask({ ...read, path: file })).toEqual({ error: 'PROJECT_QUERY_INVALID' });
    expect(await createGuestProjectReader([], () => {})(read)).toHaveProperty('error');
    expect(fs.readFileSync(path.join(server, 'badge.go'), 'utf8')).toBe('package badge\n红点奖励');
  });

  it('rejects symlinks, linked roots, multiply-linked files, private names and secrets inside ordinary files', async () => {
    const link = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(server, path.join(client, 'other'), link);
    fs.linkSync(path.join(server, 'badge.go'), path.join(client, 'copy.go'));
    const files = ['other/badge.go', 'copy.go', 'credentials.json', 'secret.md', 'notes.md', 'blank.txt', 'huge.txt'];
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(server, 'badge.go'), path.join(client, 'linked.go'));
      files.push('linked.go');
    }
    fs.writeFileSync(path.join(client, 'credentials.json'), '禁止');
    fs.writeFileSync(path.join(client, 'secret.md'), '禁止');
    fs.writeFileSync(path.join(client, 'notes.md'), JSON.stringify({ password: '禁止' }));
    fs.writeFileSync(path.join(client, 'blank.txt'), '禁止\0');
    fs.writeFileSync(path.join(client, 'huge.txt'), '禁止' + ' '.repeat(1024 * 1024));
    for (const file of files) expect(await ask({ action: 'read', repo: 1, path: file })).toHaveProperty('error');
    expect(await ask({ action: 'search', repo: 1, query: '禁止' })).toMatchObject({ matches: [] });
    expect(await ask({ action: 'search', repo: 1, query: '奖励' })).toMatchObject({ matches: [] });
    const listing = JSON.stringify(await ask({ action: 'list', repo: 1 }));
    expect(listing).not.toMatch(/secret|credentials|other|linked|copy\.go|huge/);
    expect(listing).not.toContain(scratch);
    const badRoot = createGuestProjectReader([path.join(client, 'other')], () => {});
    expect(await badRoot({ action: 'list' })).toHaveProperty('error');
  });

  it('filters the entire file before slicing or searching and redacts personal details from matches', async () => {
    const section = '规划'.repeat(3300);
    fs.writeFileSync(path.join(client, 'rule.md'), section + '密码：禁止');
    const read = { action: 'read', repo: 1, path: 'rule.md' };
    expect(await ask(read)).toHaveProperty('error');
    expect(await ask({ ...read, offset: section.length })).toHaveProperty('error');
    expect(await ask({ action: 'search', query: '规划' })).toMatchObject({ matches: [] });
    fs.writeFileSync(path.join(client, 'rule.md'), '规划 /Users/example/work user@example.test');
    const result = await ask({ action: 'search', query: '规划' });
    expect(result).toMatchObject({ matches: [{ path: 'rule.md', excerpt: expect.stringContaining('规划') }] });
    expect(JSON.stringify(result)).not.toContain('example');
    expect(await ask({ action: 'search', query: 'example' })).toMatchObject({ matches: [] });
  });

  it('reports a partial search if the time budget expires and does not leak cancelled results', async () => {
    const now = vi.spyOn(Date, 'now');
    const search = { action: 'search', query: '红点' };
    try {
      now.mockReturnValueOnce(0).mockReturnValue(7000);
      expect(await ask(search)).toMatchObject({ matches: [], incomplete: true, notice: 'NARROW_PROJECT_PATH' });
    } finally {
      now.mockRestore();
    }
    let current = true;
    const revoked = createGuestProjectReader([client], () => {
      if (!current) throw new Error('revoked');
    });
    const result = revoked(search);
    current = false;
    await expect(result).rejects.toThrow('revoked');
  });

  it('invalidates changed roots and checks for revocation after an in-flight read', async () => {
    const read = { action: 'read', repo: 1, path: 'src/Badge.cs' };
    const check = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => {})
      .mockImplementation(() => { throw new Error('revoked'); });
    await expect(createGuestProjectReader([client], check)(read)).rejects.toThrow('revoked');
    expect(await ask(read)).toHaveProperty('text');
    fs.renameSync(client, path.join(scratch, 'former'));
    fs.mkdirSync(client);
    fs.writeFileSync(path.join(client, 'other.md'), 'new scope');
    expect(await ask({ action: 'read', repo: 1, path: 'other.md' })).toHaveProperty('error');
  });
});
