import { guestReadScope, type FeishuGroupRuntime } from './groupRuntime.js';
import { createGuestProjectReader } from './guestProjectReader.js';
import { readGuestWikiData } from './guestWiki.js';
import { createGuestWikiReader, guestWikiFailure } from './guestWikiReader.js';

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
  let wikiBlocked: string | undefined;
  const queues = new Map<string, Promise<void>>();
  return async (input: unknown): Promise<string> => {
    check();
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('FEISHU_GUEST_INVALID');
    const { source, ...args } = input as Record<string, unknown>;
    const reader = source === 'project' ? project : source === 'wiki' ? wiki : undefined;
    if (!reader || typeof source !== 'string' || !['list', 'search', 'read'].includes(String(args.action))) throw new Error('FEISHU_GUEST_DENIED');
    if (--remaining < 0 || budget <= 0) return '{"error":"QUERY_LIMIT"}';
    const previous = queues.get(source);
    let release!: () => void;
    queues.set(source, new Promise<void>(resolve => { release = resolve; }));
    try {
      if (previous) await previous;
      check();
      if (budget <= 0) return '{"error":"QUERY_LIMIT"}';
      if (source === 'wiki' && wikiBlocked) return wikiBlocked;
      const data = await reader(args);
      check();
      const text = JSON.stringify(data);
      budget -= text.length;
      return budget < 0 ? '{"error":"QUERY_LIMIT"}' : text;
    } catch (error) {
      check();
      if (source === 'wiki' && !(error instanceof Error && error.message === 'FEISHU_WIKI_DENIED')) {
        const failure = guestWikiFailure(error);
        if (args.action === 'read' && !failure && error && typeof error === 'object' && 'httpStatus' in error
          && (error.httpStatus === 403 || error.httpStatus === 404 || error.httpStatus === 410)) {
          throw new Error('FEISHU_GUEST_DENIED');
        }
        const response = JSON.stringify({ error: failure ?? 'WIKI_UNAVAILABLE' });
        if (failure === 'WIKI_RATE_LIMITED' || failure === 'WIKI_QUERY_LIMIT') wikiBlocked = response;
        return response;
      }
      throw new Error('FEISHU_GUEST_DENIED');
    } finally {
      release();
    }
  };
}
