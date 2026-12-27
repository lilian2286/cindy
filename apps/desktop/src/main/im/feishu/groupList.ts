import type { FeishuIM } from '@cindy/im';

import { safeImAvatarUrl } from '../../../shared/imChatSettings.js';
import type { ImChatEntry } from '../shared/chatSources.js';

const GROUP_LIST_CACHE_MS = 30_000;
const GROUP_LIST_MAX_PAGES = 10;
const GROUP_LIST_PAGE_SIZE = 100;

type GroupListPorts = Pick<FeishuIM, 'callApi'>;

const cache = new Map<string, { at: number; groups: ImChatEntry[] }>();
const inflight = new Map<string, Promise<ImChatEntry[]>>();

async function fetchBotGroups(im: GroupListPorts): Promise<ImChatEntry[]> {
  const groups: ImChatEntry[] = [];
  let pageToken: string | null = null;
  for (let page = 0; page < GROUP_LIST_MAX_PAGES; page += 1) {
    const res = await im.callApi({
      method: 'GET',
      path: '/open-apis/im/v1/chats',
      params: {
        page_size: String(GROUP_LIST_PAGE_SIZE),
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    });
    const data = (res.data ?? {}) as {
      items?: Array<{ chat_id?: unknown; name?: unknown; avatar?: unknown }>;
      has_more?: unknown;
      page_token?: unknown;
    };
    for (const item of data.items ?? []) {
      if (typeof item.chat_id !== 'string' || !item.chat_id.startsWith('oc_')) continue;
      const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : null;
      groups.push({ chatId: item.chat_id, name, avatarUrl: safeImAvatarUrl(item.avatar), kind: 'group' });
    }
    if (data.has_more !== true || typeof data.page_token !== 'string' || !data.page_token) break;
    pageToken = data.page_token;
  }
  return groups;
}

export async function feishuBotGroups(im: GroupListPorts, botAppId: string, refresh = false): Promise<ImChatEntry[]> {
  const cached = cache.get(botAppId);
  if (!refresh && cached && Date.now() - cached.at < GROUP_LIST_CACHE_MS) {
    return cached.groups;
  }
  const active = inflight.get(botAppId);
  if (active) return active;
  const promise = fetchBotGroups(im).then((groups) => {
    cache.set(botAppId, { at: Date.now(), groups });
    return groups;
  });
  inflight.set(botAppId, promise);
  try {
    return await promise;
  } finally {
    if (inflight.get(botAppId) === promise) inflight.delete(botAppId);
  }
}

export function cachedFeishuGroupAvatar(botAppId: string, chatId: string): string | null {
  return cache.get(botAppId)?.groups.find((group) => group.chatId === chatId)?.avatarUrl ?? null;
}

export const __testing = {
  resetCache(): void {
    cache.clear();
    inflight.clear();
  },
};
