import { lstat, opendir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { assertProjectRoot, captureProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/project-root-identity';
import { redactSensitive } from '../../learn-host/redaction.js';
import { isShareCredentialPath, textSpellsOutSecret } from '../../remote-agent/credentials.js';
import { pinDirectory } from '../../utils/pinnedDirectory.js';
import { readBoundedFileNoFollow } from '../../utils/readBoundedFile.js';

const maxBytes = 1024 * 1024;
const maxEntries = 60_000;
const maxDirectories = 4096;
const maxMatches = 16;
const unavailable = { error: 'PROJECT_READ_UNAVAILABLE' };
const invalid = { error: 'PROJECT_QUERY_INVALID' };
const sourceFile = /\.(?:[cm]?[jt]sx?|cs|lua|go|rs|cpp|cc|cxx|h|hpp|c|py|java|kt|swift|rb|php|vue|svelte|html|css|scss|proto|dart|xml|json5?|ya?ml|toml|mdx?|markdown|rst|txt|csv|tsv)$/i;
const excluded = /^(?:node_modules|vendor|dist|build|target|coverage|logs?|temp|obj|bin|library|appdata|__pycache__|con|nul|aux|prn|com\d|lpt\d)(?:\.|$)/i;
const privateName = /credential|secret|password|passwd|private[-_ ]?key|api[-_ ]?key|keystore|service[-_ ]?account|密码|密钥|凭证|(?:^|[._-])(?:auth|tokens?|session|cookies?|env|local|pem|key|p12|pfx)(?:[._-]|$)/i;
const secretAssignment = /(?:password|passwd|secret|token|api[-_ ]?key|access[-_ ]?key|private[-_ ]?key|authorization|cookie|密码|密钥)["']?\s*(?:[:=]|：|>)|(?:bearer|basic)\s+\S+|-----BEGIN [\w -]*PRIVATE KEY/i;
const control = /[\p{Cc}\p{Cf}]/u;

function allowedName(name: string) {
  return name.length > 0 && name.length <= 180 && !name.startsWith('.') && !name.endsWith('.')
    && name === name.trim() && !control.test(name) && !/[\\/:*?"<>|~%@]/.test(name)
    && !excluded.test(name) && !privateName.test(name) && !isShareCredentialPath(name) && !textSpellsOutSecret(name);
}

function allowedPath(value: string) {
  if (value.length > 480) return false;
  const parts = value.split('/');
  return parts.length <= 24 && parts.every(allowedName);
}

const repo = z.number().int().positive();
const offset = z.number().int().min(0).max(maxBytes).default(0);
const folder = z.union([z.literal('.'), z.string().refine(allowedPath)]).default('.');
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), repo: repo.optional(), path: folder, offset }),
  z.strictObject({ action: z.literal('search'), repo: repo.optional(), path: folder, offset,
    query: z.string().trim().min(1).max(120).refine(value => !control.test(value)) }),
  z.strictObject({ action: z.literal('read'), repo, path: z.string().refine(allowedPath).regex(sourceFile), offset }),
]);

type Project = { repo: number; identity: ProjectRootIdentity };
type Lookup = Exclude<z.infer<typeof request>, { action: 'read' }>;
type Match = { repo: number; path: string; line: number; excerpt: string; offset: number };

async function project(root: string, repo: number): Promise<Project | null> {
  if (!path.isAbsolute(root) || /^[\\/]{2}/.test(root) || isShareCredentialPath(root)) return null;
  const identity = await captureProjectRoot(root).catch(() => null);
  if (!identity || !path.relative(os.homedir(), identity.canonical)) return null;
  const segments = identity.canonical.slice(path.parse(identity.canonical).root.length).split(path.sep);
  if (segments.length < 2 || (segments.length === 2 && /^(users|home)$/i.test(segments[0]!))
    || segments.some(part => part.startsWith('.') || /^(?:library|node_modules|keychains|programdata)$/i.test(part))
    || /[\\/]AppData[\\/](?!Local[\\/]Temp[\\/])/i.test(identity.canonical)
    || !allowedName(path.basename(identity.canonical))) return null;
  return { repo, identity };
}

function directory(project: Project, relative: string) {
  const root = project.identity.canonical;
  const volume = path.parse(root).root;
  const anchor = path.join(volume, root.slice(volume.length).split(path.sep)[0]!);
  try {
    return pinDirectory(anchor, path.join(root, relative), { allowChildChanges: true });
  } catch {
    return null;
  }
}

async function regularFile(parent: string, name: string) {
  const stat = await lstat(path.join(parent, name), { bigint: true }).catch(() => null);
  return stat?.isFile() && stat.nlink === 1n && stat.size <= BigInt(maxBytes);
}

async function readSource(parent: string, name: string, query = '') {
  const bytes = await readBoundedFileNoFollow(path.join(parent, name), maxBytes, {
    nonBlocking: true, rejectHardLinks: true,
  }).catch(() => null);
  const skipped = { text: null, bytes: bytes?.length ?? 0 };
  if (!bytes || bytes.includes(0)) return skipped;
  const text = bytes.toString('utf8');
  if (query && !text.toLowerCase().includes(query)) return skipped;
  if (text.includes('\uFFFD') || /[\w.%+/-]{512}/.test(text)
    || secretAssignment.test(text) || textSpellsOutSecret(text)) return skipped;
  const safe = redactSensitive(text);
  if (safe.categories.some(category => ['api-key', 'bearer', 'jwt', 'generic-secret'].includes(category))) return skipped;
  return { text: safe.text, bytes: bytes.length };
}

async function read(project: Project, file: string, offset: number) {
  const parent = directory(project, path.posix.dirname(file));
  if (!parent) return unavailable;
  try {
    const name = path.posix.basename(file);
    if (!await regularFile(parent.path, name)) return unavailable;
    const source = await readSource(parent.path, name);
    if (source.text === null || offset > source.text.length) return unavailable;
    const text = source.text.slice(offset, offset + 6000);
    const nextOffset = offset + text.length;
    return { repo: project.repo, path: file, text, offset,
      ...(nextOffset < source.text.length ? { nextOffset, incomplete: true } : {}) };
  } finally {
    parent.close();
  }
}

async function lookup(projects: Project[], args: Lookup, check: () => void) {
  if (args.action === 'list' && args.repo === undefined) {
    if (args.path !== '.') return invalid;
    return { repos: projects.slice(args.offset).map(({ repo, identity }) => ({ repo, name: path.basename(identity.canonical) })) };
  }
  const query = args.action === 'search' ? args.query.toLowerCase() : '';
  const entries: { path: string; kind: 'file' | 'directory' }[] = [];
  const matches: Match[] = [];
  const queue = projects.map(project => ({ project, relative: args.path }));
  const deadline = Date.now() + 6000;
  let visited = 0;
  let scanned = 0;
  let bytes = 0;
  let incomplete = false;
  const page = (nextOffset?: number) => ({
    ...(query ? { matches } : { entries }),
    ...(nextOffset === undefined ? {} : { nextOffset }),
    incomplete: incomplete || nextOffset !== undefined,
  });
  const limit = () => ({ ...page(), incomplete: true, notice: 'NARROW_PROJECT_PATH' });
  for (let i = 0; i < queue.length; i++) {
    if (i % 16 === 0) check();
    if (Date.now() >= deadline) return limit();
    const { project, relative } = queue[i]!;
    const parent = directory(project, relative);
    if (!parent) {
      incomplete = true;
      continue;
    }
    const dir = await opendir(parent.path, { bufferSize: 256 }).catch(() => null);
    if (!dir) {
      parent.close();
      incomplete = true;
      continue;
    }
    try {
      while (true) {
        const item = await dir.read().catch(() => { incomplete = true; return null; });
        if (!item) break;
        if (++visited > maxEntries) return limit();
        if (visited % 256 === 0) {
          check();
          if (Date.now() >= deadline) return limit();
        }
        if (!item.isDirectory() && !(item.isFile() && sourceFile.test(item.name))) continue;
        const file = relative === '.' ? item.name : relative + '/' + item.name;
        if (file.length > 480 || !allowedName(item.name) || file.split('/').length > 24) continue;
        if (item.isDirectory() && query) {
          if (queue.length < maxDirectories) queue.push({ project, relative: file });
          else incomplete = true;
          continue;
        }
        if (scanned++ < args.offset) continue;
        if (!query) {
          if (item.isFile() && !await regularFile(parent.path, item.name)) continue;
          entries.push({ path: file, kind: item.isFile() ? 'file' : 'directory' });
          if (entries.length === 40) return page(scanned);
          continue;
        }
        if ((scanned - args.offset) % 32 === 1) check();
        const byName = file.toLowerCase().includes(query);
        const source = await readSource(parent.path, item.name, byName ? '' : query);
        bytes += source.bytes;
        if (source.text !== null) {
          const at = source.text.toLowerCase().indexOf(query);
          if (at !== -1 || byName) {
            const start = Math.max(0, at - 100);
            const line = 1 + (source.text.slice(0, Math.max(0, at)).match(/\n/g)?.length ?? 0);
            matches.push({ repo: project.repo, path: file, line, excerpt: source.text.slice(start, start + 320), offset: start });
          }
        }
        if (matches.length >= maxMatches || bytes >= 64 * maxBytes || scanned - args.offset >= 4096 || Date.now() >= deadline) {
          return page(scanned);
        }
      }
    } finally {
      await dir.close().catch(() => undefined);
      parent.close();
    }
  }
  return incomplete ? limit() : page();
}

export function createGuestProjectReader(roots: readonly string[], check: () => void) {
  const allowed = [...roots];
  let projects: Promise<(Project | null)[]> | undefined;
  return async (args: Record<string, unknown>): Promise<unknown> => {
    check();
    const parsed = request.safeParse(args);
    if (!parsed.success) return invalid;
    const input = parsed.data;
    projects ??= Promise.all(allowed.map((root, index) => project(root, index + 1)));
    const selected = (await projects).filter((p): p is Project => !!p && (input.repo === undefined || p.repo === input.repo));
    if (!selected.length) return unavailable;
    const valid = () => Promise.all(selected.map(p => assertProjectRoot(p.identity))).then(() => true, () => false);
    if (!await valid()) return unavailable;
    check();
    const result = input.action === 'read'
      ? await read(selected[0]!, input.path, input.offset)
      : await lookup(selected, input, check);
    if (!await valid()) return unavailable;
    check();
    return result;
  };
}
