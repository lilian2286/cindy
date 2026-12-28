import { guestReadScope, type FeishuGroupRuntime } from './groupRuntime.js';
import { createGuestProjectReader } from './guestProjectReader.js';
import { readGuestWikiData } from './guestWiki.js';
import { createGuestWikiReader } from './guestWikiReader.js';

export function prepareGuestRead(
  group: FeishuGroupRuntime, triggerId: string | undefined, active: () => boolean,
) {
  const grant = guestReadScope(group);
  const { scope } = group;
  if (!grant || !triggerId || triggerId !== scope.triggerMessageId || scope.im.getService() !== 'feishu') return;
  const owner = scope.im.getOwnerOpenId();
  if (!owner || owner === scope.respondent || scope.im.getBotAppId() !== scope.botId) return;
  const snapshot = JSON.stringify(group.policy);
  const sender = scope.respondent;
  const check = () => {
    scope.assertCurrent?.();
    if (!active() || scope.requesterIsOwner || sender !== scope.respondent || scope.triggerMessageId !== triggerId
      || scope.im.getService() !== 'feishu' || scope.im.getOwnerOpenId() !== owner || scope.im.getBotAppId() !== scope.botId
      || !guestReadScope(group) || JSON.stringify(scope.readGroupPolicy?.()) !== snapshot) {
      throw new Error('FEISHU_GUEST_SCOPE_CHANGED');
    }
  };
  const project = grant.roots.length ? createGuestProjectReader(grant.roots, check) : undefined;
  const wiki = grant.wiki ? createGuestWikiReader(grant.wiki, (path, params) => readGuestWikiData(scope, check, path, params)) : undefined;
  let remaining = 48;
  let budget = 256 * 1024;
  let busy = false;
  return async (input: unknown): Promise<string> => {
    check();
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('FEISHU_GUEST_INVALID');
    const { source, ...args } = input as Record<string, unknown>;
    const reader = source === 'project' ? project : source === 'wiki' ? wiki : undefined;
    if (!reader || !['list', 'search', 'read'].includes(String(args.action)) || busy) throw new Error('FEISHU_GUEST_DENIED');
    if (--remaining < 0 || budget <= 0) return '{"error":"QUERY_LIMIT"}';
    busy = true;
    try {
      const data = await reader(args);
      check();
      const text = JSON.stringify(data);
      budget -= text.length;
      return budget < 0 ? '{"error":"QUERY_LIMIT"}' : text;
    } catch (error) {
      check();
      if (error instanceof Error && error.message === 'FEISHU_WIKI_LIMIT') return '{"error":"QUERY_LIMIT"}';
      if ((error as { code?: unknown } | null)?.code === 99991672) return '{"error":"FEISHU_READ_PERMISSION_REQUIRED"}';
      throw new Error('FEISHU_GUEST_DENIED');
    } finally {
      busy = false;
    }
  };
}
