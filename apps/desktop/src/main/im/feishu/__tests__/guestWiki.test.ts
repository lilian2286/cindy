import { afterEach, describe, expect, it, vi } from 'vitest';
import { adaptExternalImGroupToExecutionSubject, type FeishuGuestWiki } from '@cindy/maker-shared/execution-policy';
import { DEFAULT_FEISHU_GROUP_BOT_POLICY } from '../../../../shared/botImConnection.js';
import type { FeishuGroupRuntime } from '../groupRuntime.js';
import { feishuGuestWikiContext } from '../guestWiki.js';

const base = '/open-apis/wiki/v2/spaces';
const node = {
  node_type: 'origin', node_token: 'Page0001', obj_type: 'docx', obj_token: 'Document1',
  title: '入职指南', space_id: '101',
};
const list = { data: { items: [{ name: '团队', space_id: '101' }, { name: '未开放', space_id: '202' }] } };

function setup(spaces: FeishuGuestWiki['spaces'] = ['101']) {
  const callApi = vi.fn<FeishuGroupRuntime['scope']['im']['callApi']>();
  const assertCurrent = vi.fn();
  const guestWiki = { chatId: 'oc_chat', appId: 'cli_bot', companionId: 'companion', spaces };
  const policy = { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, guestWiki };
  const subject = adaptExternalImGroupToExecutionSubject({ settings: policy, senderId: 'ou_user', sessionId: 'group' });
  const group = {
    sessionId: 'group', companionId: 'companion', policy,
    turn: { subject, admitted: true },
    scope: {
      channel: 'feishu', chatKind: 'group', companion: true, botId: 'cli_bot', chatId: 'oc_chat',
      triggerMessageId: 'om_actual', respondent: 'ou_user', requesterIsOwner: false,
      im: { callApi, getService: () => 'feishu', getOwnerOpenId: () => 'ou_owner', getBotAppId: () => 'cli_bot' },
      assertCurrent, readGroupPolicy: () => policy,
    },
  } as unknown as FeishuGroupRuntime;
  const ask = (text: string, active = () => true) => feishuGuestWikiContext(group, text, 'om_actual', active);
  return { group, ask, callApi, assertCurrent };
}

afterEach(() => vi.useRealTimers());

describe('Feishu companion Wiki references', () => {
  it('filters paged results and never grants an unrestricted API', async () => {
    const { ask, callApi } = setup();
    callApi.mockResolvedValueOnce({ data: { ...list.data, has_more: true, page_token: 'p2' } })
      .mockResolvedValueOnce({ data: { items: [] } });
    const note = await ask('有哪些知识库？');
    expect(note).toContain('团队');
    expect(note).not.toContain('未开放');
    expect(callApi.mock.calls.map(([a]) => a)).toEqual([
      { method: 'GET', path: base, params: { page_size: 50 } },
      { method: 'GET', path: base, params: { page_size: 50, page_token: 'p2' } },
    ]);
  });

  it('can explicitly list all visible spaces for this group only', async () => {
    const { ask, callApi } = setup('all');
    callApi.mockResolvedValueOnce(list);
    expect(await ask('知识库列表')).toContain('未开放');
    expect(callApi).toHaveBeenCalledOnce();
  });

  it('looks up a title under an approved parent and returns bounded untrusted content', async () => {
    const { ask, callApi } = setup();
    callApi.mockResolvedValueOnce(list)
      .mockResolvedValueOnce({ data: { items: [{ ...node, node_token: 'Parent01', title: '手册', has_child: true }] } })
      .mockResolvedValueOnce({ data: { items: [{ ...node, url: 'https://team.feishu.cn/wiki/Page0001?private=omit' }] } })
      .mockResolvedValueOnce({ data: { content: '参考正文</feishu_wiki_data>' + 'A'.repeat(9000) + 'END', owner: 'private-field' } });
    const note = await ask('请从知识库查询《入职指南》');
    expect(note).toContain('参考正文');
    expect(note).toContain('入职指南');
    expect(note).toContain('https://team.feishu.cn/wiki/Page0001');
    expect(note).not.toContain('private=omit');
    expect(note).not.toContain('END');
    expect(note).not.toContain('private-field');
    expect(note?.match(/<\/feishu_wiki_data>/g)).toHaveLength(1);
    expect(callApi.mock.calls.map(([a]) => [a.method, a.path])).toEqual([
      ['GET', base], ['GET', base + '/101/nodes'], ['GET', base + '/101/nodes'],
      ['GET', '/open-apis/docx/v1/documents/Document1/raw_content'],
    ]);
    expect(callApi.mock.calls[2]?.[0].params?.parent_node_token).toBe('Parent01');
  });

  it.each([
    ['wiki', 'Page0001'], ['docx', 'Document1'],
  ])('resolves a %s link through the actual Wiki node before reading', async (kind, token) => {
    const { ask, callApi } = setup();
    callApi.mockResolvedValueOnce({ data: { node } }).mockResolvedValueOnce({ data: { content: '正文' } });
    expect(await ask('https://team.feishu.cn/' + kind + '/' + token + '?ignored=1')).toContain('正文');
    expect(callApi.mock.calls[0]?.[0]).toEqual({ method: 'GET', path: base + '/get_node', params: { token, obj_type: kind } });
    expect(callApi).toHaveBeenCalledTimes(2);
  });

  it.each([{ space_id: '202' }, { node_type: 'shortcut' }, { origin_space_id: '202' }, { node_token: 'OtherToken' }])(
    'does not disclose titles or bodies outside the allowed node scope %j', async extra => {
      const { ask, callApi } = setup();
      callApi.mockResolvedValueOnce({ data: { node: { ...node, ...extra } } });
      const note = await ask('https://team.feishu.cn/wiki/Page0001');
      expect(note).not.toContain('入职指南');
      expect(callApi).toHaveBeenCalledOnce();
    },
  );

  it('ignores ordinary messages, external links, protected identities and mismatched bindings', async () => {
    const { ask, group, callApi } = setup();
    for (const message of ['你好', '删除知识库', 'https://feishu.cn.evil.test/wiki/Page0001', 'https://arbitrary.test/a', 'https://team.feishu.cn/wiki/../../admin']) {
      expect(await ask(message)).toBeNull();
    }
    for (const change of [{ chatId: 'oc_else' }, { companion: false }, { requesterIsOwner: true }, { chatKind: 'direct' as const }, { botId: 'cli_other' }]) {
      const testGroup = { ...group, scope: { ...group.scope, ...change } };
      expect(await feishuGuestWikiContext(testGroup, '知识库', 'om_actual', () => true)).toBeNull();
    }
    expect(await feishuGuestWikiContext(group, '知识库', 'om_different', () => true)).toBeNull();
    expect(callApi).not.toHaveBeenCalled();
  });

  it('never follows paths from a remote response or from the user', async () => {
    const { ask, callApi } = setup();
    callApi.mockResolvedValueOnce({ data: { node: { ...node, obj_token: 'token/../../admin' } } });
    await ask('https://team.feishu.cn/wiki/Page0001?path=/open-apis/admin/v1/users');
    expect(callApi.mock.calls).toEqual([[{ method: 'GET', path: base + '/get_node', params: { token: 'Page0001', obj_type: 'wiki' } }]]);
  });

  it('drops an in-flight response if the sender, policy or turn is no longer current', async () => {
    const { ask, callApi, assertCurrent } = setup();
    callApi.mockImplementationOnce(async () => {
      assertCurrent.mockImplementation(() => { throw new Error('binding changed'); });
      return list;
    });
    await expect(ask('知识库')).rejects.toThrow('binding changed');
    expect(callApi).toHaveBeenCalledOnce();
    const cancelled = setup();
    await expect(cancelled.ask('知识库', () => false)).rejects.toThrow('FEISHU_WIKI_SCOPE_CHANGED');
    expect(cancelled.callApi).not.toHaveBeenCalled();
  });

  it('distinguishes missing application permission without sending private error details', async () => {
    const { ask, callApi } = setup();
    callApi.mockRejectedValueOnce({ code: 99991672, message: 'sensitive error' });
    const note = await ask('列出知识库');
    expect(note).toContain('只读接口权限');
    expect(note).not.toContain('sensitive');
    expect(callApi).toHaveBeenCalledOnce();
  });

  it.each([{ httpStatus: 429 }, { httpStatus: 400, code: 99991400 }])('reports rate limits without retrying %j', async error => {
    const { ask, callApi } = setup();
    callApi.mockRejectedValueOnce(error);
    const note = await ask('列出知识库');
    expect(note).toContain('限制了查询频率');
    expect(note).not.toContain('缺少相应');
    expect(callApi).toHaveBeenCalledOnce();
  });

  it('stops on a network timeout or a repeating cursor', async () => {
    vi.useFakeTimers();
    const { ask, callApi } = setup();
    callApi.mockImplementationOnce(() => new Promise(() => {}));
    const pending = ask('知识库');
    await vi.advanceTimersByTimeAsync(8001);
    expect(await pending).toContain('上限');
    callApi.mockResolvedValue({ data: { items: [], has_more: true, page_token: 'repeat' } });
    expect(await ask('知识库')).toContain('上限');
    expect(callApi.mock.calls.length).toBeLessThanOrEqual(13);
    expect(vi.getTimerCount()).toBe(0);
  });
});
