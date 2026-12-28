import { describe, expect, it, vi } from 'vitest';
import type { FeishuGuestWiki } from '@cindy/maker-shared/execution-policy';
import { createGuestWikiReader } from '../guestWikiReader.js';

const grant: FeishuGuestWiki = {
  appId: 'cli_bot', companionId: 'project', chatId: 'oc_chat', spaces: ['101'],
};
const base = '/open-apis/wiki/v2/spaces';
const page = {
  node_token: 'Page0001', space_id: '101', node_type: 'origin', obj_token: 'Document1', obj_type: 'docx',
  title: '红点调优', obj_edit_time: '1735689600', obj_create_time: '1704067200', owner: 'hidden',
  url: 'https://team.feishu.cn/wiki/Page0001?omit=1',
};
const latest = {
  ...page, node_token: 'Page0002', obj_token: 'Document2', title: '红点优化', obj_edit_time: '1767225600',
};

function fixture(spaces = grant.spaces) {
  const get = vi.fn<Parameters<typeof createGuestWikiReader>[1]>();
  return { get, run: createGuestWikiReader({ ...grant, spaces }, get) };
}

describe('scoped Wiki reader', () => {
  it.each([{ httpStatus: 403 }, { httpStatus: 404 }, { httpStatus: 503 }, new Error('FEISHU_WIKI_TIMEOUT')])(
    'advances past a single inaccessible document and returns subsequent results with coverage gaps %j', async failure => {
      const { get, run } = fixture();
      const items = Array.from({ length: 5 }, (_, index) => ({
        ...page, node_token: 'WikiPage' + index, obj_token: 'DocPage' + index, url: undefined,
      }));
      get.mockResolvedValueOnce({ items }).mockResolvedValueOnce({ node: items[0] }).mockRejectedValueOnce(failure);
      for (const node of items.slice(1)) get.mockResolvedValueOnce({ node }).mockResolvedValueOnce({ content: '红点规则' });
      const args = { action: 'search', space: '101', body: true, query: '红点' };
      expect(await run(args)).toMatchObject({ incomplete: true, skippedDocuments: 1, nextOffset: 3,
        pages: [{ url: 'https://www.feishu.cn/wiki/WikiPage1' }, { token: 'WikiPage2' }] });
      expect(await run({ ...args, offset: 3 })).toMatchObject({ pages: [{ token: 'WikiPage3' }, { token: 'WikiPage4' }] });
      expect(get.mock.calls.filter(([, params]) => params?.token === 'WikiPage0')).toHaveLength(1);
      get.mockResolvedValueOnce({ node: items[0] }).mockRejectedValueOnce(failure);
      await expect(run({ action: 'read', token: 'WikiPage0' })).rejects.toBe(failure);
    });

  it.each([new Error('FEISHU_GUEST_SCOPE_CHANGED'), new Error('FEISHU_WIKI_LIMIT'), { httpStatus: 429 },
    { code: 99991400, httpStatus: 400 }, { code: 99991672, httpStatus: 403 }, { httpStatus: 401 }, new Error('unexpected')])(
    'terminates the entire scan on access change, limits or unclassified failure %j', async failure => {
      const { get, run } = fixture();
      get.mockResolvedValueOnce({ items: [page, latest] }).mockRejectedValueOnce(failure);
      await expect(run({ action: 'search', space: '101', body: true, query: '红点' })).rejects.toBe(failure);
      expect(get).toHaveBeenCalledTimes(2);
    });

  it('follows filtered empty pages, restricts recursive title lookup to granted nodes and includes dates', async () => {
    const { get, run } = fixture();
    get.mockResolvedValueOnce({ items: [{ space_id: '202', name: 'hidden' }], has_more: true, page_token: 'more' })
      .mockResolvedValueOnce({ items: [{ space_id: '101', name: '策划案' }] })
      .mockResolvedValueOnce({ items: [
        { ...page, has_child: true }, { ...latest, space_id: '202', has_child: true },
        { ...latest, node_type: 'shortcut', has_child: true }, { ...latest, origin_space_id: '202' },
      ] })
      .mockResolvedValueOnce({ items: [latest, { ...page, has_child: true }] });
    expect(await run({ action: 'list' })).toEqual({ spaces: [{ space: '101', name: '策划案' }], incomplete: false });
    const hits = await run({ action: 'search', query: '红点' });
    expect(hits).toMatchObject({
      pages: [
        { token: 'Page0002', title: '红点优化', updatedAt: '2026-01-01T00:00:00.000Z' },
        { token: 'Page0001', title: '红点调优', updatedAt: '2025-01-01T00:00:00.000Z',
          createdAt: '2024-01-01T00:00:00.000Z', url: 'https://team.feishu.cn/wiki/Page0001' },
      ], incomplete: false,
    });
    expect(JSON.stringify(hits)).not.toMatch(/hidden|Document1|Document2|omit/);
    expect(await run({ action: 'search', query: '优化' })).toMatchObject({ pages: [{ token: 'Page0002' }] });
    expect(get.mock.calls).toEqual([
      [base, { page_size: 50 }], [base, { page_size: 50, page_token: 'more' }],
      [base + '/101/nodes', { page_size: 50 }],
      [base + '/101/nodes', { page_size: 50, parent_node_token: 'Page0001' }],
    ]);
  });

  it('resumes deep title searches after the per-query budget, including empty pages', async () => {
    const { get, run } = fixture('all');
    get.mockResolvedValueOnce({ items: [{ space_id: '101', name: '策划案' }] });
    for (let i = 0; i < 7; i++) {
      get.mockResolvedValueOnce({ items: i ? [] : [page], has_more: true, page_token: 'cursor' + i });
    }
    get.mockResolvedValueOnce({ items: [latest] });
    const args = { action: 'search', query: '优化' };
    expect(await run(args)).toEqual({ pages: [], incomplete: true, nextOffset: 1 });
    expect(get).toHaveBeenCalledTimes(8);
    expect(await run({ ...args, offset: 1 })).toMatchObject({ pages: [{ title: '红点优化' }], incomplete: false });
    expect(get).toHaveBeenLastCalledWith(base + '/101/nodes', { page_size: 50, page_token: 'cursor6' });
  });

  it('keeps overflow on an API page and never passes the service cursor to a guest', async () => {
    const { get, run } = fixture();
    const items = Array.from({ length: 14 }, (_, i) => ({ ...page, node_token: 'WikiPage' + i }));
    get.mockResolvedValueOnce({ items, has_more: true, page_token: 'internal' })
      .mockResolvedValueOnce({ items: [page] });
    const args = { action: 'list', space: '101' };
    const first = await run(args);
    expect(first).toMatchObject({ incomplete: true, nextOffset: 12 });
    expect(JSON.stringify(first)).not.toContain('internal');
    expect(await run({ ...args, offset: 12 })).toMatchObject({
      pages: [{ token: 'WikiPage12' }, { token: 'WikiPage13' }, { token: 'Page0001' }], incomplete: false,
    });
  });

  it('shares the pending listing for concurrent queries without mixing their matches', async () => {
    const { get, run } = fixture();
    get.mockResolvedValueOnce({ items: [page], has_more: true, page_token: 'more' })
      .mockResolvedValueOnce({ items: [latest] });
    const hits = await Promise.all(['调优', '优化'].map(query => run({ action: 'search', query })));
    expect(hits).toMatchObject([
      { pages: [{ title: '红点调优' }], incomplete: false },
      { pages: [{ title: '红点优化' }], incomplete: false },
    ]);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('resumes the body scan after non-matching documents with no repeat reads', async () => {
    const { get, run } = fixture();
    const items = Array.from({ length: 4 }, (_, i) => ({ ...page, node_token: 'WikiPage' + i, obj_token: 'DocPage' + i }));
    get.mockResolvedValueOnce({ items });
    for (const [index, node] of items.entries()) {
      get.mockResolvedValueOnce({ node }).mockResolvedValueOnce({ content: index === 3 ? '规则调整' : '未变更' });
    }
    const args = { action: 'search', body: true, query: '规则' };
    expect(await run(args)).toEqual({ pages: [], incomplete: true, nextOffset: 3 });
    expect(await run({ ...args, offset: 3 })).toMatchObject({ pages: [{ token: 'WikiPage3' }], incomplete: false });
    expect(get).toHaveBeenCalledTimes(9);
  });

  it('preserves an emoji between slices and redacts sensitive fields before applying the requested offset', async () => {
    const { get, run } = fixture();
    const content = '文'.repeat(4799) + '🔴\npassword=hidden';
    get.mockResolvedValueOnce({ node: page }).mockResolvedValueOnce({ content })
      .mockResolvedValueOnce({ node: page }).mockResolvedValueOnce({ content });
    const args = { action: 'read', token: page.node_token };
    expect(await run(args)).toMatchObject({ nextOffset: 4799, text: '文'.repeat(4799) });
    const next = await run({ ...args, offset: 4799 });
    expect(next).toMatchObject({ text: expect.stringContaining('🔴'), incomplete: false });
    expect(JSON.stringify(next)).not.toContain('hidden');
  });

  it('resolves each selected document anew, supports matching in multiple long bodies and redacts before slicing', async () => {
    const { get, run } = fixture();
    const content = '规则'.repeat(2600) + '\npassword=hidden\n口令：hidden\n红点显示';
    get.mockResolvedValueOnce({ items: [page, latest] }).mockResolvedValueOnce({ node: page })
      .mockResolvedValueOnce({ content }).mockResolvedValueOnce({ node: latest })
      .mockResolvedValueOnce({ content: '红点取消' });
    const hits = await run({ action: 'search', query: '红点', body: true, space: '101' });
    expect(hits).toMatchObject({
      pages: [
        { token: 'Page0002', snippet: '红点取消', offset: 0 },
        { token: 'Page0001', snippet: expect.stringContaining('红点显示') },
      ], incomplete: false,
    });
    expect(JSON.stringify(hits)).not.toContain('hidden');
    expect(get.mock.calls.slice(1)).toEqual([
      [base + '/get_node', { token: 'Page0001', obj_type: 'wiki' }],
      ['/open-apis/docx/v1/documents/Document1/raw_content', undefined],
      [base + '/get_node', { token: 'Page0002', obj_type: 'wiki' }],
      ['/open-apis/docx/v1/documents/Document2/raw_content', undefined],
    ]);
    get.mockResolvedValueOnce({ node: page }).mockResolvedValueOnce({ content })
      .mockResolvedValueOnce({ node: page }).mockResolvedValueOnce({ content });
    expect(await run({ action: 'read', token: 'Page0001' })).toMatchObject({
      text: '规则'.repeat(2400), nextOffset: 4800, incomplete: true,
    });
    const tail = await run({ action: 'read', url: 'https://team.feishu.cn/docx/Document1#x', offset: 4800 });
    expect(tail).toMatchObject({ text: expect.stringContaining('红点显示'), incomplete: false });
    expect(JSON.stringify(tail)).not.toContain('hidden');
    expect(get.mock.calls.at(-2)).toEqual([base + '/get_node', { token: 'Document1', obj_type: 'docx' }]);
  });

  it('drops moved nodes on body search and never reuses bodies across calls or groups', async () => {
    const { get, run } = fixture();
    get.mockResolvedValueOnce({ items: [page] }).mockResolvedValueOnce({ node: { ...page, space_id: '202' } })
      .mockResolvedValueOnce({ node: page }).mockResolvedValueOnce({ content: '调整' })
      .mockResolvedValueOnce({ node: { ...page, space_id: '202' } });
    expect(await run({ action: 'search', query: '红点', body: true })).toEqual({ pages: [], incomplete: true });
    expect(await run({ action: 'read', token: 'Page0001' })).toMatchObject({ text: '调整' });
    await expect(run({ action: 'read', token: 'Page0001' })).rejects.toThrow('FEISHU_WIKI_DENIED');
    const other = fixture(['202']);
    other.get.mockResolvedValueOnce({ node: page });
    await expect(other.run({ action: 'read', token: 'Page0001' })).rejects.toThrow('FEISHU_WIKI_DENIED');
    expect(other.get).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledTimes(5);
  });

  it.each([
    { action: 'write', token: 'Page0001' }, { action: 'list', method: 'PUT' }, { action: 'list', space: '202' },
    { action: 'search', query: '' }, { action: 'search', query: '文档', path: '/open-apis/admin' },
    { action: 'search', query: '文档', body: 'true' }, { action: 'list', offset: -1 },
    { action: 'read', token: '../admin' }, { action: 'read', url: 'https://feishu.cn.evil.com/docx/Document1' },
    { action: 'read', url: 'https://team.feishu.cn/wiki/Page0001', token: 'Page0001' },
    { action: 'read', token: 'Page0001', space: '202' }, { action: 'list', space: '101/../../users' },
  ])('rejects unrecognized or unauthorized calls %j before any request', async args => {
    const { get, run } = fixture();
    await expect(run(args)).rejects.toThrow('FEISHU_WIKI_DENIED');
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    { space_id: '202' }, { node_type: 'shortcut' }, { origin_space_id: '202' }, { origin_node_token: 'other' },
    { node_token: 'OtherPage' }, { obj_token: '../admin' }, { obj_type: 'sheet' },
  ])('does not use invalid or mismatched node data %j', async extra => {
    const { get, run } = fixture();
    get.mockResolvedValueOnce({ node: { ...page, ...extra } });
    await expect(run({ action: 'read', token: 'Page0001' })).rejects.toThrow('FEISHU_WIKI_DENIED');
    expect(get).toHaveBeenCalledOnce();
  });

  it('refuses a mismatched docx lookup and repeating service cursors', async () => {
    const { get, run } = fixture();
    get.mockResolvedValueOnce({ node: latest }).mockResolvedValue({ has_more: true, page_token: 'loop' });
    await expect(run({ action: 'read', url: 'https://team.feishu.cn/docx/Document1' })).rejects.toThrow('FEISHU_WIKI_DENIED');
    await expect(run({ action: 'list' })).rejects.toThrow('FEISHU_WIKI_LIMIT');
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('rejects empty grants and mismatched space filters even when both spaces are individually authorized', async () => {
    const empty = fixture([]);
    await expect(empty.run({ action: 'list' })).rejects.toThrow('FEISHU_WIKI_DENIED');
    expect(empty.get).not.toHaveBeenCalled();
    const { get, run } = fixture(['101', '202']);
    get.mockResolvedValueOnce({ node: page }).mockResolvedValueOnce({ items: [page] });
    await expect(run({ action: 'read', space: '202', token: page.node_token })).rejects.toThrow('FEISHU_WIKI_DENIED');
    expect(await run({ action: 'list', space: '202' })).toEqual({ pages: [], incomplete: false });
    expect(get).toHaveBeenCalledTimes(2);
  });
});
