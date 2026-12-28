import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeFeishuGuestProjects, normalizeFeishuGuestWiki, normalizeFeishuWikiSource, type FeishuWikiSource,
} from '@cindy/maker-shared/execution-policy';

import {
  DEFAULT_FEISHU_GROUP_BOT_POLICY,
  isFeishuGroupGuestPermission,
  isFeishuGroupWhoCanAsk,
  normalizeFeishuAdminMemberIds,
  normalizeFeishuGroupBotPolicy,
  normalizeFeishuTrustedMemberIds,
  type BotImFeishuAppMode,
  type BotImGroupActivationMode,
  type FeishuGroupBotPolicy,
  type FeishuGroupBotPolicyPatch,
  type FeishuGroupGuestPermission,
  type FeishuGroupWhoCanAsk,
} from '../../../shared/botImConnection.js';
import {
  IM_CHAT_LEGACY_MEMBER_CHANNELS,
  IM_CHAT_TRANSPORT_MEMBER_CHANNELS,
  isImChatId,
  isImChatMemberLimit,
  isImChatSettingsKey,
  parseImChatRoute,
  type ImChatMemberLimit,
  type ImChatRoute,
  type ImChatSettingsChannel,
} from '../../../shared/imChatSettings.js';
import {
  isImDefaultPermissionMode,
  type ImDefaultPermissionMode,
} from '../../../shared/imDefaultSettings.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { createLogger } from '../../logger.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../../utils/atomicWriteFile.js';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../../appSessionState.js';

const log = createLogger('im/chat-settings');
const VERSION = 1;
const BOT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_NAME_LENGTH = 200;
const MAX_SYSTEM_PROMPT_LENGTH = 4000;
export const MAX_IM_CHAT_SETTINGS = 500;

export interface StoredImChatSettings {
  name: string | null;
  projectDir: string | null;
  route: ImChatRoute | null;
  permissionMode: ImDefaultPermissionMode | null;
  members: boolean | null;
  membersPaused: boolean;
  memberLimit: ImChatMemberLimit | null;
  receiveTopicVideos?: true;
  whoCanAsk?: FeishuGroupWhoCanAsk;
  trustedMemberIds?: string[];
  adminMemberIds?: string[];
  guestPermission?: FeishuGroupGuestPermission;
  guestWiki?: FeishuGroupBotPolicy['guestWiki'];
  guestWikiDisabled?: true;
  guestProjects?: FeishuGroupBotPolicy['guestProjects'];
  allowGuestMemory?: boolean;
  groupActivation?: BotImGroupActivationMode;
  systemPrompt?: string | null;
  summaryEnabled?: boolean;
}

interface StoredBot {
  groups: Record<string, StoredImChatSettings>;
  guestWikiDefault?: FeishuWikiSource;
  seeded?: true;
  appMode?: BotImFeishuAppMode;
  adminMemberIds?: string[];
}

interface StoredDocument {
  version: typeof VERSION;
  bots: Record<string, StoredBot>;
}

export interface ImChatSettingsUpdate {
  projectDir?: string | null;
  route?: ImChatRoute | null;
  permissionMode?: ImDefaultPermissionMode | null;
  members?: boolean | null;
  membersPaused?: boolean;
  memberLimit?: ImChatMemberLimit | null;
  receiveTopicVideos?: boolean;
  whoCanAsk?: FeishuGroupWhoCanAsk | null;
  trustedMemberIds?: string[] | null;
  adminMemberIds?: string[] | null;
  guestPermission?: FeishuGroupGuestPermission | null;
  guestWiki?: FeishuGroupBotPolicy['guestWiki'] | null;
  guestWikiDisabled?: boolean;
  guestProjects?: FeishuGroupBotPolicy['guestProjects'] | null;
  allowGuestMemory?: boolean | null;
  groupActivation?: BotImGroupActivationMode | null;
  systemPrompt?: string | null;
  summaryEnabled?: boolean | null;
}

function fileName(channel: ImChatSettingsChannel): string {
  return channel === 'feishu' ? 'feishu-group-settings.json' : `${channel}-chat-settings.json`;
}

function filePath(channel: ImChatSettingsChannel, rootPath?: string): string {
  return rootPath ? path.join(rootPath, fileName(channel)) : ownerScopedImUserDataPath(fileName(channel));
}

export function imChatSettingsFile(channel: ImChatSettingsChannel, rootPath?: string): string {
  return filePath(channel, rootPath);
}

function emptyDocument(): StoredDocument {
  return { version: VERSION, bots: {} };
}

function hasContent(entry: StoredImChatSettings): boolean {
  return Boolean(
    entry.projectDir ||
    entry.route ||
    entry.permissionMode ||
    entry.members !== null ||
    entry.membersPaused ||
    entry.memberLimit !== null ||
    entry.receiveTopicVideos ||
    entry.whoCanAsk !== undefined ||
    (entry.trustedMemberIds && entry.trustedMemberIds.length > 0) ||
    (entry.adminMemberIds && entry.adminMemberIds.length > 0) ||
    entry.guestPermission !== undefined ||
    entry.guestWiki ||
    entry.guestWikiDisabled ||
    entry.guestProjects ||
    entry.allowGuestMemory !== undefined ||
    entry.groupActivation !== undefined ||
    entry.systemPrompt ||
    entry.summaryEnabled !== undefined,
  );
}

function normalizeSystemPrompt(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().slice(0, MAX_SYSTEM_PROMPT_LENGTH);
  return trimmed ? trimmed : null;
}

function normalizeEntry(raw: unknown): StoredImChatSettings | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const trustedMemberIds = r.trustedMemberIds !== undefined
    ? normalizeFeishuTrustedMemberIds(r.trustedMemberIds)
    : undefined;
  const adminMemberIds = r.adminMemberIds !== undefined
    ? normalizeFeishuAdminMemberIds(r.adminMemberIds)
    : undefined;
  const systemPrompt = normalizeSystemPrompt(r.systemPrompt);
  const guestWiki = r.guestWikiDisabled === true ? undefined : normalizeFeishuGuestWiki(r.guestWiki);
  const guestProjects = normalizeFeishuGuestProjects(r.guestProjects);
  const entry: StoredImChatSettings = {
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, MAX_NAME_LENGTH) : null,
    projectDir: (r.guestProjects === undefined || guestProjects) && typeof r.projectDir === 'string' && path.isAbsolute(r.projectDir)
      ? normalizeWorkingDirForStorage(r.projectDir) : null,
    route: r.route === undefined || r.route === null ? null : parseImChatRoute(r.route),
    permissionMode: isImDefaultPermissionMode(r.permissionMode) ? r.permissionMode : null,
    ...(r.receiveTopicVideos === true ? { receiveTopicVideos: true } : {}),
    ...(isFeishuGroupWhoCanAsk(r.whoCanAsk) ? { whoCanAsk: r.whoCanAsk } : {}),
    ...(trustedMemberIds && trustedMemberIds.length > 0 ? { trustedMemberIds } : {}),
    ...(adminMemberIds && adminMemberIds.length > 0 ? { adminMemberIds } : {}),
    ...(isFeishuGroupGuestPermission(r.guestPermission) ? { guestPermission: r.guestPermission } : {}),
    ...(guestWiki ? { guestWiki } : {}),
    ...(r.guestWikiDisabled === true || (r.guestWiki !== undefined && !guestWiki) ? { guestWikiDisabled: true } : {}),
    ...(guestProjects ? { guestProjects } : {}),
    ...(typeof r.allowGuestMemory === 'boolean' ? { allowGuestMemory: r.allowGuestMemory } : {}),
    ...(r.groupActivation === 'always' || r.groupActivation === 'mention' ? { groupActivation: r.groupActivation } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(typeof r.summaryEnabled === 'boolean' ? { summaryEnabled: r.summaryEnabled } : {}),
    members: typeof r.members === 'boolean' ? r.members : null,
    membersPaused: r.membersPaused === true && r.members !== false,
    memberLimit: isImChatMemberLimit(r.memberLimit) ? r.memberLimit : null,
  };
  return hasContent(entry) ? entry : null;
}

function normalizeDocument(channel: ImChatSettingsChannel, raw: unknown): StoredDocument {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('IM_CHAT_SETTINGS_CORRUPT');
  const bots = (raw as Record<string, unknown>).bots;
  const doc = emptyDocument();
  if (!bots || typeof bots !== 'object' || Array.isArray(bots)) return doc;
  for (const [botId, bot] of Object.entries(bots as Record<string, unknown>)) {
    if (!BOT_ID_RE.test(botId) || !bot || typeof bot !== 'object') continue;
    const groups = (bot as Record<string, unknown>).groups;
    const normalized: Record<string, StoredImChatSettings> = {};
    if (groups && typeof groups === 'object' && !Array.isArray(groups)) {
      for (const [chatId, entry] of Object.entries(groups as Record<string, unknown>)) {
        if (!isImChatSettingsKey(channel, chatId)) continue;
        const value = normalizeEntry(entry);
        if (value) normalized[chatId] = value;
      }
    }
    const seeded = (bot as Record<string, unknown>).seeded === true;
    const rawAppMode = (bot as Record<string, unknown>).appMode;
    const appMode: BotImFeishuAppMode | undefined =
      rawAppMode === 'personal-agent' || rawAppMode === 'enterprise-self-built' ? rawAppMode : undefined;
    const rawAdmins = (bot as Record<string, unknown>).adminMemberIds;
    const adminMemberIds = rawAdmins !== undefined ? normalizeFeishuAdminMemberIds(rawAdmins) : [];
    const guestWikiDefault = channel === 'feishu' && botId.startsWith('conn-')
      ? normalizeWikiDefault((bot as Record<string, unknown>).guestWikiDefault) : undefined;
    if (Object.keys(normalized).length > 0 || seeded || appMode || adminMemberIds.length > 0 || guestWikiDefault) {
      doc.bots[botId] = {
        groups: normalized,
        ...(guestWikiDefault ? { guestWikiDefault } : {}),
        ...(seeded ? { seeded: true as const } : {}),
        ...(appMode ? { appMode } : {}),
        ...(adminMemberIds.length > 0 ? { adminMemberIds } : {}),
      };
    }
  }
  return doc;
}

function readDocumentStrict(channel: ImChatSettingsChannel, rootPath?: string): StoredDocument {
  const text = readAtomicFileSync(filePath(channel, rootPath));
  if (text === null) return emptyDocument();
  return normalizeDocument(channel, JSON.parse(text));
}

const cache = new Map<ImChatSettingsChannel, { file: string; identity: string; doc: StoredDocument }>();

function fileIdentity(file: string): string | null {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch {
    return null;
  }
}

function readDocument(channel: ImChatSettingsChannel, rootPath?: string): StoredDocument {
  try {
    const file = filePath(channel, rootPath);
    const identity = fileIdentity(file);
    const cached = cache.get(channel);
    if (identity && cached?.file === file && cached.identity === identity) return cached.doc;
    let doc: StoredDocument;
    try {
      doc = readDocumentStrict(channel, rootPath);
    } catch (err) {
      log.warn(`${channel} chat settings unreadable; chats follow channel settings: ${err instanceof Error ? err.message : String(err)}`);
      doc = emptyDocument();
    }
    if (identity) cache.set(channel, { file, identity, doc });
    else cache.delete(channel);
    return doc;
  } catch (err) {
    log.warn(`${channel} chat settings unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return emptyDocument();
  }
}

function copyEntry(entry: StoredImChatSettings): StoredImChatSettings {
  return {
    ...entry,
    route: entry.route ? { ...entry.route } : null,
    ...(entry.trustedMemberIds ? { trustedMemberIds: [...entry.trustedMemberIds] } : {}),
    ...(entry.adminMemberIds ? { adminMemberIds: [...entry.adminMemberIds] } : {}),
  };
}

export function readImChatSettings(
  channel: ImChatSettingsChannel,
  botId: string,
  chatId: string,
  rootPath?: string,
): StoredImChatSettings | null {
  if (!BOT_ID_RE.test(botId) || !isImChatSettingsKey(channel, chatId)) return null;
  const entry = readDocument(channel, rootPath).bots[botId]?.groups[chatId];
  return entry ? copyEntry(entry) : null;
}

export function listImChatSettings(
  channel: ImChatSettingsChannel,
  botId: string,
  rootPath?: string,
): Array<{ chatId: string; settings: StoredImChatSettings }> {
  if (!BOT_ID_RE.test(botId)) return [];
  const groups = readDocument(channel, rootPath).bots[botId]?.groups ?? {};
  return Object.entries(groups).map(([chatId, settings]) => ({ chatId, settings: copyEntry(settings) }));
}

export function isImChatMembersSeeded(channel: ImChatSettingsChannel, botId: string, rootPath?: string): boolean {
  if (!BOT_ID_RE.test(botId)) return false;
  return readDocument(channel, rootPath).bots[botId]?.seeded === true;
}

export function imChatMembersAllowed(
  channel: ImChatSettingsChannel,
  botId: string,
  chatId: string,
  rootPath?: string,
): boolean {
  const explicit = readImChatSettings(channel, botId, chatId, rootPath)?.members;
  if (typeof explicit === 'boolean') return explicit;
  if (IM_CHAT_TRANSPORT_MEMBER_CHANNELS.includes(channel)) return true;
  return IM_CHAT_LEGACY_MEMBER_CHANNELS.includes(channel) && !isImChatMembersSeeded(channel, botId, rootPath);
}

function writeDocument(channel: ImChatSettingsChannel, doc: StoredDocument, rootPath?: string): void {
  cache.delete(channel);
  atomicWriteFileSync(filePath(channel, rootPath), `${JSON.stringify(doc, null, 2)}\n`);
}

export function writeImChatSettings(
  channel: ImChatSettingsChannel,
  botId: string,
  chatId: string,
  update: ImChatSettingsUpdate,
  name: string | null,
  rootPath?: string,
  assertWriter?: () => void,
): StoredImChatSettings | null {
  if (!BOT_ID_RE.test(botId) || !isImChatSettingsKey(channel, chatId)) throw new Error('IM_CHAT_SETTINGS_INVALID');
  const doc = readDocumentStrict(channel, rootPath);
  const bot = doc.bots[botId];
  const groups = bot?.groups ?? {};
  const previous = groups[chatId] ?? null;
  const guestWiki = update.guestWiki === undefined ? previous?.guestWiki : normalizeFeishuGuestWiki(update.guestWiki);
  const guestWikiDisabled = update.guestWikiDisabled ?? (update.guestWiki === undefined && previous?.guestWikiDisabled);
  const guestProjects = update.guestProjects === undefined ? previous?.guestProjects : normalizeFeishuGuestProjects(update.guestProjects);
  if (!previous && Object.keys(groups).length >= MAX_IM_CHAT_SETTINGS) throw new Error('IM_CHAT_SETTINGS_LIMIT');
  const members = update.members === undefined ? previous?.members ?? null : update.members;
  const whoCanAsk = update.whoCanAsk === undefined
    ? previous?.whoCanAsk
    : update.whoCanAsk === null
      ? undefined
      : update.whoCanAsk;
  const trustedMemberIds = update.trustedMemberIds === undefined
    ? previous?.trustedMemberIds
    : update.trustedMemberIds === null
      ? undefined
      : normalizeFeishuTrustedMemberIds(update.trustedMemberIds);
  const adminMemberIds = update.adminMemberIds === undefined
    ? previous?.adminMemberIds
    : update.adminMemberIds === null
      ? undefined
      : normalizeFeishuAdminMemberIds(update.adminMemberIds);
  const guestPermission = update.guestPermission === undefined
    ? previous?.guestPermission
    : update.guestPermission === null
      ? undefined
      : update.guestPermission;
  const allowGuestMemory = update.allowGuestMemory === undefined
    ? previous?.allowGuestMemory
    : update.allowGuestMemory === null
      ? undefined
      : update.allowGuestMemory;
  const groupActivation = update.groupActivation === undefined
    ? previous?.groupActivation
    : update.groupActivation === null
      ? undefined
      : update.groupActivation;
  const systemPrompt = update.systemPrompt === undefined
    ? previous?.systemPrompt
    : normalizeSystemPrompt(update.systemPrompt) ?? undefined;
  const summaryEnabled = update.summaryEnabled === undefined
    ? previous?.summaryEnabled
    : update.summaryEnabled === null
      ? undefined
      : update.summaryEnabled;
  const next: StoredImChatSettings = {
    name: (name?.trim() || previous?.name || null)?.slice(0, MAX_NAME_LENGTH) ?? null,
    projectDir: update.projectDir === undefined
      ? previous?.projectDir ?? null
      : normalizeWorkingDirForStorage(update.projectDir),
    route: update.route === undefined ? previous?.route ?? null : update.route,
    permissionMode: update.permissionMode === undefined ? previous?.permissionMode ?? null : update.permissionMode,
    members,
    ...((update.receiveTopicVideos ?? previous?.receiveTopicVideos) ? { receiveTopicVideos: true } : {}),
    ...(whoCanAsk ? { whoCanAsk } : {}),
    ...(trustedMemberIds && trustedMemberIds.length > 0 ? { trustedMemberIds } : {}),
    ...(adminMemberIds && adminMemberIds.length > 0 ? { adminMemberIds } : {}),
    ...(guestPermission ? { guestPermission } : {}),
    ...(guestWikiDisabled ? { guestWikiDisabled: true } : {}),
    ...(!guestWikiDisabled && guestWiki && channel === 'feishu' && botId.startsWith('conn-') && guestWiki.chatId === chatId ? { guestWiki } : {}),
    ...(guestProjects && channel === 'feishu' && botId.startsWith('conn-') && guestProjects.chatId === chatId ? { guestProjects } : {}),
    ...(allowGuestMemory !== undefined ? { allowGuestMemory } : {}),
    ...(groupActivation ? { groupActivation } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(summaryEnabled !== undefined ? { summaryEnabled } : {}),
    membersPaused: update.members !== undefined
      ? false
      : members === false ? false : update.membersPaused ?? previous?.membersPaused ?? false,
    memberLimit: update.memberLimit === undefined ? previous?.memberLimit ?? null : update.memberLimit,
  };
  const keep = hasContent(next);
  const nextGroups = { ...groups };
  if (keep) nextGroups[chatId] = next;
  else delete nextGroups[chatId];
  const bots = { ...doc.bots };
  if (Object.keys(nextGroups).length > 0 || bot?.seeded || bot?.appMode || bot?.guestWikiDefault || bot?.adminMemberIds?.length) {
    bots[botId] = {
      ...bot,
      groups: nextGroups,
    };
  } else delete bots[botId];
  assertWriter?.();
  writeDocument(channel, { version: VERSION, bots }, rootPath);
  return keep ? next : null;
}

export function seedImChatMembers(
  channel: ImChatSettingsChannel,
  botId: string,
  chats: ReadonlyArray<{ chatId: string; name: string | null }>,
  rootPath?: string,
): void {
  if (!BOT_ID_RE.test(botId)) return;
  const doc = readDocumentStrict(channel, rootPath);
  const bot = doc.bots[botId];
  if (bot?.seeded) return;
  const groups = { ...(bot?.groups ?? {}) };
  for (const chat of chats) {
    if (!isImChatId(channel, chat.chatId) || Object.keys(groups).length >= MAX_IM_CHAT_SETTINGS) continue;
    const previous = groups[chat.chatId];
    if (previous && previous.members !== null) continue;
    groups[chat.chatId] = {
      ...previous,
      name: previous?.name ?? (chat.name?.trim().slice(0, MAX_NAME_LENGTH) || null),
      projectDir: previous?.projectDir ?? null,
      route: previous?.route ?? null,
      permissionMode: previous?.permissionMode ?? null,
      ...(previous?.receiveTopicVideos ? { receiveTopicVideos: true } : {}),
      members: true,
      membersPaused: false,
      memberLimit: previous?.memberLimit ?? null,
    };
  }
  writeDocument(
    channel,
    {
      version: VERSION,
      bots: {
        ...doc.bots,
        [botId]: {
          ...bot,
          groups,
          seeded: true,
        },
      },
    },
    rootPath,
  );
}

export function feishuConnectionSettingsKey(connectionId: string): string {
  return `conn-${connectionId}`;
}

function policyFromStored(
  stored: StoredImChatSettings | null,
  fallback: Partial<FeishuGroupBotPolicy> = {},
): FeishuGroupBotPolicy {
  if (!stored) return normalizeFeishuGroupBotPolicy({}, fallback);
  return normalizeFeishuGroupBotPolicy(
    {
      whoCanAsk: stored.whoCanAsk,
      trustedMemberIds: stored.trustedMemberIds,
      adminMemberIds: stored.adminMemberIds,
      guestPermission: stored.guestPermission,
      guestWiki: stored.guestWiki,
      guestWikiMode: stored.guestWikiDisabled ? 'off' : stored.guestWiki ? 'custom' : undefined,
      guestProjects: stored.guestProjects,
      allowGuestMemory: stored.allowGuestMemory,
      groupActivation: stored.groupActivation,
      systemPrompt: stored.systemPrompt,
      projectDir: stored.projectDir,
      summaryEnabled: stored.summaryEnabled,
    },
    fallback,
  );
}

function mergeBotAdminMemberIds(
  policy: FeishuGroupBotPolicy,
  botAdminMemberIds: readonly string[],
): FeishuGroupBotPolicy {
  if (botAdminMemberIds.length === 0) return policy;
  return {
    ...policy,
    adminMemberIds: normalizeFeishuAdminMemberIds([...botAdminMemberIds, ...policy.adminMemberIds]),
  };
}

export function readFeishuAdminMemberIds(
  botKey: string,
  rootPath?: string,
): string[] {
  if (!BOT_ID_RE.test(botKey)) return [];
  const stored = readDocument('feishu', rootPath).bots[botKey]?.adminMemberIds;
  return stored ? [...stored] : [];
}

export function writeFeishuAdminMemberIds(
  botKey: string,
  adminMemberIds: string[],
  rootPath?: string,
  assertWriter?: () => void,
): string[] {
  if (!BOT_ID_RE.test(botKey)) throw new Error('IM_CHAT_SETTINGS_INVALID');
  const normalized = normalizeFeishuAdminMemberIds(adminMemberIds);
  const doc = readDocumentStrict('feishu', rootPath);
  const bot = doc.bots[botKey];
  const groups = bot?.groups ?? {};
  const bots = { ...doc.bots };
  if (normalized.length > 0 || Object.keys(groups).length > 0 || bot?.seeded || bot?.appMode || bot?.guestWikiDefault) {
    bots[botKey] = {
      groups,
      ...(bot?.guestWikiDefault ? { guestWikiDefault: bot.guestWikiDefault } : {}),
      ...(bot?.seeded ? { seeded: true as const } : {}),
      ...(bot?.appMode ? { appMode: bot.appMode } : {}),
      ...(normalized.length > 0 ? { adminMemberIds: normalized } : {}),
    };
  } else {
    delete bots[botKey];
  }
  assertWriter?.();
  writeDocument('feishu', { version: VERSION, bots }, rootPath);
  return normalized;
}

export function readPersonalFeishuGroupBotPolicy(
  botKey: string, chatId: string, rootPath?: string,
): FeishuGroupBotPolicy | undefined {
  const stored = readImChatSettings('feishu', botKey, chatId, rootPath);
  const botAdmins = readFeishuAdminMemberIds(botKey, rootPath);
  if (!stored || (stored.guestPermission === undefined && stored.whoCanAsk === undefined
    && !stored.trustedMemberIds?.length && !stored.adminMemberIds?.length && stored.allowGuestMemory === undefined
    && stored.groupActivation === undefined && !stored.systemPrompt && stored.summaryEnabled === undefined)) {
    return botAdmins.length > 0 ? mergeBotAdminMemberIds(policyFromStored(null), botAdmins) : undefined;
  }
  return mergeBotAdminMemberIds(policyFromStored(stored), botAdmins);
}

function normalizeWikiDefault(value: unknown) {
  if (!value || typeof value !== 'object' || 'chatId' in value) return;
  return normalizeFeishuWikiSource(value);
}

export function writeFeishuGuestWikiDefault(
  botKey: string, source: FeishuWikiSource | null, rootPath?: string, assertWriter?: () => void,
): void {
  const grant = normalizeWikiDefault(source);
  if (!BOT_ID_RE.test(botKey) || !botKey.startsWith('conn-') || (source !== null && !grant)) {
    throw new Error('IM_CHAT_SETTINGS_INVALID');
  }
  const doc = readDocumentStrict('feishu', rootPath);
  const bot = doc.bots[botKey] ?? { groups: {} };
  if (grant) bot.guestWikiDefault = grant;
  else delete bot.guestWikiDefault;
  if (grant || Object.keys(bot.groups).length || bot.appMode || bot.seeded || bot.adminMemberIds?.length) {
    doc.bots[botKey] = bot;
  } else {
    delete doc.bots[botKey];
  }
  assertWriter?.();
  writeDocument('feishu', doc, rootPath);
}

function withWikiDefault(policy: FeishuGroupBotPolicy, chatId: string, source?: FeishuWikiSource) {
  if (!source || policy.guestWikiMode || policy.guestWiki || policy.guestPermission !== 'read-only-project') return policy;
  const guestWiki = normalizeFeishuGuestWiki({ ...source, chatId });
  return guestWiki ? { ...policy, guestWiki } : policy;
}

export function readFeishuGroupBotPolicy(
  botKey: string,
  chatId: string,
  fallback: Partial<FeishuGroupBotPolicy> = {},
  rootPath?: string,
): FeishuGroupBotPolicy {
  const stored = readImChatSettings('feishu', botKey, chatId, rootPath);
  const bot = readDocument('feishu', rootPath).bots[botKey];
  const policy = mergeBotAdminMemberIds(policyFromStored(stored, fallback), bot?.adminMemberIds ?? []);
  return withWikiDefault(policy, chatId, bot?.guestWikiDefault);
}

export function listFeishuGroupBotPolicies(
  botKey: string,
  rootPath?: string,
): Record<string, FeishuGroupBotPolicy> {
  const entries = listImChatSettings('feishu', botKey, rootPath);
  const bot = readDocument('feishu', rootPath).bots[botKey];
  const out: Record<string, FeishuGroupBotPolicy> = {};
  for (const { chatId, settings } of entries) {
    if (!isImChatId('feishu', chatId)) continue;
    const policy = mergeBotAdminMemberIds(policyFromStored(settings), bot?.adminMemberIds ?? []);
    out[chatId] = withWikiDefault(policy, chatId, bot?.guestWikiDefault);
  }
  return out;
}

export function writeFeishuGroupBotPolicy(
  botKey: string,
  chatId: string,
  patch: FeishuGroupBotPolicyPatch,
  name: string | null = null,
  rootPath?: string,
  assertWriter?: () => void,
): FeishuGroupBotPolicy {
  const previous = readImChatSettings('feishu', botKey, chatId, rootPath);
  const merged = normalizeFeishuGroupBotPolicy(
    { ...policyFromStored(previous), ...patch },
    DEFAULT_FEISHU_GROUP_BOT_POLICY,
  );
  const update: ImChatSettingsUpdate = {
    whoCanAsk: merged.whoCanAsk,
    trustedMemberIds: merged.trustedMemberIds,
    ...(patch.adminMemberIds !== undefined ? { adminMemberIds: merged.adminMemberIds } : {}),
    guestPermission: merged.guestPermission,
    ...(patch.guestWikiSpaces === 'off' || patch.guestWikiSpaces === 'inherit'
      ? { guestWiki: null, guestWikiDisabled: patch.guestWikiSpaces === 'off' }
      : patch.guestWiki !== undefined ? { guestWiki: patch.guestWiki, guestWikiDisabled: false } : {}),
    ...(patch.guestProjects ? { guestProjects: patch.guestProjects } : {}),
    allowGuestMemory: merged.allowGuestMemory,
    groupActivation: merged.groupActivation,
    systemPrompt: merged.systemPrompt ?? null,
    ...(patch.projectDir !== undefined ? { projectDir: merged.projectDir ?? null } : {}),
    summaryEnabled: merged.summaryEnabled ?? false,
  };
  writeImChatSettings('feishu', botKey, chatId, update, name, rootPath, assertWriter);
  return readFeishuGroupBotPolicy(botKey, chatId, {}, rootPath);
}

export function readFeishuAppMode(
  botKey: string,
  rootPath?: string,
): BotImFeishuAppMode | undefined {
  if (!BOT_ID_RE.test(botKey)) return undefined;
  return readDocument('feishu', rootPath).bots[botKey]?.appMode;
}

export function writeFeishuAppMode(
  botKey: string,
  mode: BotImFeishuAppMode | null,
  rootPath?: string,
  assertWriter?: () => void,
): void {
  if (!BOT_ID_RE.test(botKey)) throw new Error('IM_CHAT_SETTINGS_INVALID');
  const doc = readDocumentStrict('feishu', rootPath);
  const bot = doc.bots[botKey];
  const groups = bot?.groups ?? {};
  const bots = { ...doc.bots };
  if (mode) {
    bots[botKey] = {
      ...bot,
      groups,
      appMode: mode,
    };
  } else if (Object.keys(groups).length > 0 || bot?.seeded || bot?.adminMemberIds?.length || bot?.guestWikiDefault) {
    bots[botKey] = { ...bot, groups };
    delete bots[botKey].appMode;
  } else {
    delete bots[botKey];
  }
  assertWriter?.();
  writeDocument('feishu', { version: VERSION, bots }, rootPath);
}

export const __testing = {
  resetCache(): void {
    cache.clear();
  },
};
