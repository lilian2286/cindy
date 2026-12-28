import { z } from 'zod';
import { redactDiagnosticText } from '@cindy/maker-shared/diagnostic-events';
import { normalizeFeishuGuestWiki, type FeishuGuestWiki } from '@cindy/maker-shared/execution-policy';
import { textSpellsOutSecret } from '../../remote-agent/credentials.js';

type Entry = Record<string, unknown>;
type Read = (path: string, params?: Entry) => Promise<Entry>;
type Target = { kind: 'wiki' | 'docx'; token: string };
type Job = { space?: string; parent?: string; cursor?: string };
type Page = {
  space: string;
  token: string;
  title: string;
  readable: boolean;
  createdAt?: string;
  updatedAt?: string;
  url?: string;
  snippet?: string;
  offset?: number;
};
type Space = { space: string; name: string };
type Catalog = {
  jobs: Job[];
  loading?: Promise<void>;
  cursors: Set<string>;
  seen: Set<string>;
  items: (Page | Space)[];
};

const spacesPath = '/open-apis/wiki/v2/spaces';
const maxDocumentChars = 512 * 1024;
const segmentChars = 4800;
const maxRequests = 8;
const maxResults = 12;
const space = z.string().optional();
const offset = z.number().int().min(0).max(maxDocumentChars).default(0);
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), space, offset }),
  z.strictObject({ action: z.literal('read'), space, offset, token: z.string().optional(), url: z.string().optional() }),
  z.strictObject({
    action: z.literal('search'), space, offset, body: z.boolean().default(false),
    query: z.string().trim().min(1).max(128).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  }),
]);

function record(value: unknown): Entry {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Entry : {};
}

export function cleanGuestWikiText(value: unknown, limit = 160) {
  if (typeof value !== 'string') return '';
  const safe = redactDiagnosticText(value.slice(0, limit + 512)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/(?:密码|口令|密钥|令牌)\s*[:：=]\s*[^\r\n]+/g, '[REDACTED]'), limit + 512);
  return textSpellsOutSecret(safe) ? '[REDACTED]' : safe.slice(0, limit);
}

function date(value: unknown) {
  if (typeof value !== 'string' || !/^\d{10}(?:\d{3})?$/.test(value)) return;
  return new Date(Number(value) * (value.length === 10 ? 1000 : 1)).toISOString();
}

function validToken(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9]{6,96}$/.test(value);
}

function link(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048) return;
  const match = /^(https:\/\/(?:[a-z0-9-]+\.)*feishu\.cn\/(wiki|docx)\/([a-zA-Z0-9]{6,96}))(?:[?#][^\s]*)?$/i.exec(value);
  if (!match) return;
  const kind: Target['kind'] = match[2].toLowerCase() === 'docx' ? 'docx' : 'wiki';
  return { url: match[1], kind, token: match[3] };
}

export function guestWikiSpaceAllowed(grant: FeishuGuestWiki, space: unknown): space is string {
  return typeof space === 'string' && /^[1-9][0-9]{0,23}$/.test(space)
    && (grant.spaces === 'all' || grant.spaces.includes(space));
}

export function guestWikiReference(grant: FeishuGuestWiki, node: Entry, space?: string): Page | undefined {
  if (!guestWikiSpaceAllowed(grant, node.space_id) || (space && node.space_id !== space)
    || node.node_type !== 'origin' || !validToken(node.node_token)
    || (node.origin_space_id && node.origin_space_id !== '0' && node.origin_space_id !== node.space_id)
    || (node.origin_node_token && node.origin_node_token !== node.node_token)) return;
  const url = link(node.url);
  return {
    space: node.space_id,
    token: node.node_token,
    title: cleanGuestWikiText(node.title),
    readable: node.obj_type === 'docx' && validToken(node.obj_token),
    createdAt: date(node.obj_create_time) ?? date(node.node_create_time),
    updatedAt: date(node.obj_edit_time),
    url: url?.kind === 'wiki' && url.token === node.node_token ? url.url : 'https://www.feishu.cn/wiki/' + node.node_token,
  };
}

async function document(grant: FeishuGuestWiki, read: Read, target: Target, space?: string) {
  const data = await read(spacesPath + '/get_node', { token: target.token, obj_type: target.kind });
  const node = record(data.node);
  const page = guestWikiReference(grant, node, space);
  if (!page?.readable || (target.kind === 'wiki' ? page.token : node.obj_token) !== target.token) return;
  const raw = await read('/open-apis/docx/v1/documents/' + node.obj_token + '/raw_content');
  if (typeof raw.content !== 'string') return;
  const content = cleanGuestWikiText(raw.content, maxDocumentChars);
  return { page, content, truncated: raw.content.length > maxDocumentChars };
}

export function guestWikiFailure(error: unknown) {
  const { code, httpStatus } = record(error);
  if (code === 99991672 || code === 99991679) return 'FEISHU_READ_PERMISSION_REQUIRED';
  if (code === 99991400 || httpStatus === 429) return 'WIKI_RATE_LIMITED';
  if (error instanceof Error && error.message === 'FEISHU_WIKI_LIMIT') return 'WIKI_QUERY_LIMIT';
  if (error instanceof Error && error.message === 'FEISHU_WIKI_TIMEOUT') return 'WIKI_TIMEOUT';
}

function skippableDocumentError(error: unknown) {
  const failure = guestWikiFailure(error);
  if (failure) return failure === 'WIKI_TIMEOUT';
  const { code, httpStatus } = record(error);
  if (typeof code === 'number' && code >= 99990000) return false;
  return typeof httpStatus === 'number' && [403, 404, 408, 410, 500, 502, 503, 504].includes(httpStatus);
}

async function extend(grant: FeishuGuestWiki, read: Read, catalog: Catalog, spacesOnly: boolean) {
  const job = catalog.jobs[0];
  const data = await read(job.space ? spacesPath + '/' + job.space + '/nodes' : spacesPath, {
    page_size: 50,
    ...(job.parent ? { parent_node_token: job.parent } : {}),
    ...(job.cursor ? { page_token: job.cursor } : {}),
  });
  if (data.has_more === true) {
    const cursor = data.page_token;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 1024) throw new Error('FEISHU_WIKI_LIMIT');
    const key = JSON.stringify([job.space, job.parent, cursor]);
    if (catalog.cursors.has(key)) throw new Error('FEISHU_WIKI_LIMIT');
    catalog.cursors.add(key);
    catalog.jobs.push({ ...job, cursor });
  }
  catalog.jobs.shift();
  for (const raw of Array.isArray(data.items) ? data.items.slice(0, 50) : []) {
    const item = record(raw);
    if (!job.space) {
      const space = item.space_id;
      if (!guestWikiSpaceAllowed(grant, space) || catalog.seen.has('space:' + space)) continue;
      catalog.seen.add('space:' + space);
      if (spacesOnly) catalog.items.push({ space, name: cleanGuestWikiText(item.name) });
      else catalog.jobs.push({ space });
      continue;
    }
    const page = guestWikiReference(grant, item, job.space);
    if (!page || catalog.seen.has(page.token)) continue;
    catalog.seen.add(page.token);
    catalog.items.push(page);
    if (item.has_child === true) catalog.jobs.push({ space: page.space, parent: page.token });
  }
}

export function createGuestWikiReader(grant: FeishuGuestWiki, read: Read) {
  const scope = normalizeFeishuGuestWiki(grant);
  const catalogs = new Map<string, Catalog>();
  let requests = 0;

  return async (args: Entry) => {
    const parsed = request.safeParse(args);
    if (!scope || !parsed.success) throw new Error('FEISHU_WIKI_DENIED');
    const input = parsed.data;
    const { space, offset } = input;
    if (space !== undefined && !guestWikiSpaceAllowed(scope, space)) throw new Error('FEISHU_WIKI_DENIED');
    let remaining = maxRequests;
    const get: Read = (path, params) => {
      if (remaining-- <= 0 || requests++ >= 128) throw new Error('FEISHU_WIKI_LIMIT');
      return read(path, params);
    };
    if (input.action === 'read') {
      const { token, url } = input;
      const target: Target | undefined = url === undefined && validToken(token)
        ? { kind: 'wiki', token } : token === undefined ? link(url) : undefined;
      if (!target) throw new Error('FEISHU_WIKI_DENIED');
      const doc = await document(scope, get, target, space);
      if (!doc || offset > doc.content.length) throw new Error('FEISHU_WIKI_DENIED');
      let end = Math.min(doc.content.length, offset + segmentChars);
      if (end < doc.content.length && /[\ud800-\udbff]/.test(doc.content[end - 1])) end--;
      return {
        ...doc.page, text: doc.content.slice(offset, end), offset, incomplete: doc.truncated || end < doc.content.length,
        ...(end < doc.content.length ? { nextOffset: end } : {}),
      };
    }
    const needle = input.action === 'search' ? input.query.toLowerCase() : '';
    const body = input.action === 'search' && input.body;
    const spacesOnly = input.action === 'list' && !space;
    const key = spacesOnly ? 'spaces' : space ?? 'all';
    let catalog = catalogs.get(key);
    if (!catalog) {
      const jobs = space ? [{ space }] : spacesOnly || scope.spaces === 'all' ? [{}] : scope.spaces.map(id => ({ space: id }));
      catalog = { jobs, seen: new Set(), cursors: new Set(), items: [] };
      catalogs.set(key, catalog);
    }
    if (offset > catalog.items.length) throw new Error('FEISHU_WIKI_DENIED');
    const spaces: Space[] = [];
    const pages: Page[] = [];
    let index = offset;
    let partial = false;
    let skippedDocuments = 0;
    while (pages.length + spaces.length < maxResults) {
      if (index === catalog.items.length) {
        if (!catalog.jobs.length || !remaining) break;
        if (catalog.loading) remaining--;
        catalog.loading ??= extend(scope, get, catalog, spacesOnly).finally(() => { delete catalog.loading; });
        await catalog.loading;
        continue;
      }
      const item = catalog.items[index];
      if (!('token' in item)) spaces.push(item);
      else if (!body) {
        if (item.title.toLowerCase().includes(needle)) pages.push(item);
      } else if (item.readable) {
        if (remaining < 2) break;
        const doc = await document(scope, get, { kind: 'wiki', token: item.token }, item.space).catch(error => {
          if (!skippableDocumentError(error)) throw error;
          skippedDocuments++;
          return undefined;
        });
        partial ||= !doc || doc.truncated;
        if (doc) {
          const hit = doc.content.toLowerCase().indexOf(needle);
          if (hit >= 0) {
            const start = Math.max(0, hit - 96);
            pages.push({ ...doc.page, snippet: doc.content.slice(start, hit + needle.length + 96), offset: start });
          }
        }
      } else partial = true;
      index++;
    }
    const more = index < catalog.items.length || catalog.jobs.length > 0;
    const modified = (page: Page) => page.updatedAt ?? page.createdAt ?? '';
    pages.sort((a, b) => modified(b).localeCompare(modified(a)));
    return {
      ...(spacesOnly ? { spaces } : { pages }), incomplete: partial || more,
      ...(skippedDocuments ? { skippedDocuments } : {}),
      ...(more ? { nextOffset: index } : {}),
    };
  };
}
