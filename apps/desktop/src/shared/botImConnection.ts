import { normalizeExternalGroupBotSettings, type GroupBotGuestPermission } from './groupBotSettings.js';
import type { BotImPluginPairingCandidate } from '@cindy/plugin-protocol';
import { MESSAGE_SOURCE_RELAY_LIMITS } from '@cindy/maker-shared/message-source';
import {
  normalizeFeishuGuestProjects, normalizeFeishuGuestWiki, type FeishuGuestProjects, type FeishuGuestWiki,
} from '@cindy/maker-shared/execution-policy';
export type { BotImPluginPairingCandidate } from '@cindy/plugin-protocol';

export const BOT_IM_CHANNELS = ['telegram', 'feishu', 'wecom', 'dingtalk', 'discord', 'imessage'] as const;
export type BotImChannel = (typeof BOT_IM_CHANNELS)[number];

export function isBotImGroupChatId(value: unknown): value is string {
  return typeof value === 'string' && /^(?:-?\d{1,32}|oc_[A-Za-z0-9_-]{1,128}|(?:iMessage|any);\+;[^\r\n]{1,480})$/.test(value);
}

export type BotImFeishuService = 'feishu' | 'lark';
export type BotImFeishuAppMode = 'personal-agent' | 'enterprise-self-built';
export function isFeishuOwnerOpenId(value: unknown): value is string {
  return typeof value === 'string' && /^ou_[A-Za-z0-9_-]{1,125}$/.test(value);
}

export type FeishuGroupWhoCanAsk = 'all' | 'trusted';
export type FeishuGroupGuestPermission = GroupBotGuestPermission;

export interface FeishuGroupBotPolicy {
  whoCanAsk: FeishuGroupWhoCanAsk;
  trustedMemberIds: string[];
  adminMemberIds: string[];
  guestPermission: FeishuGroupGuestPermission;
  guestWiki?: FeishuGuestWiki;
  guestWikiMode?: 'custom' | 'off';
  guestProjects?: FeishuGuestProjects;
  allowGuestMemory: boolean;
  groupActivation: BotImGroupActivationMode;
  systemPrompt?: string | null;
  projectDir?: string | null;
  summaryEnabled?: boolean;
}

export type FeishuGroupBotPolicyPatch = Partial<FeishuGroupBotPolicy> & {
  guestProjectRoots?: string[];
  guestWikiSpaces?: 'inherit' | 'off' | 'all' | string[];
};

export const DEFAULT_FEISHU_GROUP_BOT_POLICY: FeishuGroupBotPolicy = {
  whoCanAsk: 'all',
  trustedMemberIds: [],
  adminMemberIds: [],
  guestPermission: 'read-only-project',
  allowGuestMemory: false,
  groupActivation: 'mention',
  systemPrompt: null,
  projectDir: null,
  summaryEnabled: false,
};

export function normalizeFeishuAdminMemberIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!isFeishuOwnerOpenId(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 50) break;
  }
  return out;
}

export function normalizeFeishuTrustedMemberIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 128 || /[\s\u0000-\u001f\u007f]/u.test(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 200) break;
  }
  return out;
}

export function isFeishuGroupWhoCanAsk(value: unknown): value is FeishuGroupWhoCanAsk {
  return value === 'all' || value === 'trusted';
}

export function isFeishuGroupGuestPermission(value: unknown): value is FeishuGroupGuestPermission {
  return value === 'chat' || value === 'read-only-project' || value === 'auto' || value === 'same-as-owner';
}

export function normalizeFeishuGroupBotPolicy(
  raw: unknown,
  fallback: Partial<FeishuGroupBotPolicy> = {},
): FeishuGroupBotPolicy {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const whoCanAsk = isFeishuGroupWhoCanAsk(r.whoCanAsk)
    ? r.whoCanAsk
    : fallback.whoCanAsk ?? DEFAULT_FEISHU_GROUP_BOT_POLICY.whoCanAsk;
  const trustedMemberIds = r.trustedMemberIds !== undefined
    ? normalizeFeishuTrustedMemberIds(r.trustedMemberIds)
    : fallback.trustedMemberIds ? [...fallback.trustedMemberIds] : [];
  const adminMemberIds = r.adminMemberIds !== undefined
    ? normalizeFeishuAdminMemberIds(r.adminMemberIds)
    : fallback.adminMemberIds ? normalizeFeishuAdminMemberIds(fallback.adminMemberIds) : [];
  const guestPermission = isFeishuGroupGuestPermission(r.guestPermission)
    ? r.guestPermission
    : fallback.guestPermission ?? DEFAULT_FEISHU_GROUP_BOT_POLICY.guestPermission;
  const guestWiki = r.guestWikiMode === 'off' ? undefined : normalizeFeishuGuestWiki(r.guestWiki);
  const guestProjects = normalizeFeishuGuestProjects(r.guestProjects);
  const allowGuestMemory = typeof r.allowGuestMemory === 'boolean'
    ? r.allowGuestMemory
    : fallback.allowGuestMemory ?? DEFAULT_FEISHU_GROUP_BOT_POLICY.allowGuestMemory;
  const groupActivation = r.groupActivation === 'always' || r.groupActivation === 'mention'
    ? r.groupActivation
    : fallback.groupActivation ?? DEFAULT_FEISHU_GROUP_BOT_POLICY.groupActivation;
  const systemPrompt = typeof r.systemPrompt === 'string'
    ? r.systemPrompt.trim().slice(0, 4000) || null
    : r.systemPrompt === null
      ? null
      : fallback.systemPrompt ?? null;
  const projectDir = typeof r.projectDir === 'string'
    ? r.projectDir.trim().slice(0, 1024) || null
    : r.projectDir === null
      ? null
      : fallback.projectDir ?? null;
  const summaryEnabled = typeof r.summaryEnabled === 'boolean'
    ? r.summaryEnabled
    : fallback.summaryEnabled ?? false;
  const settings = normalizeExternalGroupBotSettings({
    whoCanAsk, trustedMemberIds, adminMemberIds, guestPermission, allowGuestMemory, activationMode: groupActivation,
    projectMode: projectDir ? 'project' : 'follow', projectDir,
  });
  return {
    whoCanAsk: settings.whoCanAsk,
    trustedMemberIds: settings.trustedMemberIds,
    adminMemberIds: normalizeFeishuAdminMemberIds(settings.adminMemberIds ?? adminMemberIds),
    guestPermission: settings.guestPermission,
    ...(guestWiki ? { guestWiki } : {}),
    ...(r.guestWikiMode === 'off' || r.guestWikiMode === 'custom' ? { guestWikiMode: r.guestWikiMode } : {}),
    ...(guestProjects ? { guestProjects } : {}),
    allowGuestMemory: settings.allowGuestMemory,
    groupActivation: settings.activationMode,
    systemPrompt,
    projectDir: settings.projectDir,
    summaryEnabled,
  };
}

export const PERSONAL_REPLY_TARGET_CHANNELS = ['telegram', 'feishu', 'wecom', 'dingtalk', 'discord'] as const;
export type PersonalReplyTargetChannel = (typeof PERSONAL_REPLY_TARGET_CHANNELS)[number];

export interface PersonalReplyTargetState {
  channel: PersonalReplyTargetChannel;
  companionBotId: string | null;
}

export interface PersonalChannelState {
  channel: PersonalReplyTargetChannel | 'wechat';
  projectDir: string | null;
  companionBotId: string | null;
  projects: Array<{ dir: string; name: string }>;
  projectModel?: string | null;
}

export const BOT_IM_CHANNELS_VENDOR_KEY = 'cindyBotImChannels';

export function readBotImChannelsFromVendorOptions(
  vendorOptions: Readonly<Record<string, unknown>> | undefined,
): BotImChannel[] {
  const raw = vendorOptions?.[BOT_IM_CHANNELS_VENDOR_KEY];
  if (!Array.isArray(raw)) return [];
  return (BOT_IM_CHANNELS as readonly string[]).filter((channel) => raw.includes(channel)) as BotImChannel[];
}

export const BOT_IM_CHANNEL_CHAT_VENDOR_KEY: Record<BotImChannel, string> = {
  telegram: 'telegramChatId',
  feishu: 'feishuChatId',
  wecom: 'wecomConversationId',
  dingtalk: 'dingtalkChatId',
  discord: 'discordChatId',
  imessage: 'imessageChatId',
};

export function hasImChannelVendorOptions(
  vendorOptions: Readonly<Record<string, unknown>> | undefined,
  channel: BotImChannel,
): boolean {
  if (typeof vendorOptions?.[BOT_IM_CHANNEL_CHAT_VENDOR_KEY[channel]] === 'string') return true;
  return readBotImChannelsFromVendorOptions(vendorOptions).includes(channel);
}

export type BotImConnectionStatus =
  | { kind: 'idle' }
  | { kind: 'connecting' }
  | { kind: 'connected'; appId: string }
  | { kind: 'conflict'; appId: string }
  | { kind: 'offline'; appId: string }
  | { kind: 'error'; reason: string; code?: string };

export interface BotImTaskArchiveActivity {
  messageId: string | null;
  generation: string;
}

export interface BotImConnectionRecord {
  id: string;
  botId: string;
  channel: BotImChannel;
  createdAt: number;
  service?: BotImFeishuService;
  feishuAppMode?: BotImFeishuAppMode;
  feishuAdminMemberIds?: string[];
  botContextId: string | null;
  groupActivation?: Record<string, 'always'>;
  feishuGroupPolicies?: Record<string, FeishuGroupBotPolicy>;
  iMessageGroupRoutes?: Record<string, { botId: string; revision: string; authorization: string; replyMode: 'always' | 'mention' }>;
  discordChannelAccess?: BotImDiscordChannelAccess;
  feishuReply?: FeishuReplySettings;
  archivedTaskRows?: Record<string, number>;
  archivedTaskActivity?: Record<string, BotImTaskArchiveActivity>;
}

export type BotImGroupActivationMode = 'mention' | 'always';

export interface BotImConnectionGroup {
  chatId: string;
  chatName: string | null;
  activation: BotImGroupActivationMode;
  avatarUrl?: string | null;
  policy?: FeishuGroupBotPolicy;
}

export interface BotImDiscordChannelEntry {
  guildId: string;
  channelId: string;
  allowMembers?: boolean;
}
export interface BotImDiscordGuildAccess {
  guildId: string;
  enabled: boolean;
  mode: 'all' | 'selected';
  allowMembers?: boolean;
  savedChannels?: Array<{ channelId: string; allowMembers?: boolean }>;
}
export interface BotImDiscordChannelAccess {
  channels: BotImDiscordChannelEntry[];
  guilds?: BotImDiscordGuildAccess[];
}

export const BOT_IM_DISCORD_ACCESS_VERSION = 2;

export interface BotImDiscordChannelsPayload {
  connectionId: string;
  accessVersion?: number;
  online: boolean;
  guilds: Array<{
    id: string;
    name: string;
    channels: Array<{
      id: string;
      name: string;
      permissions: {
        view: boolean;
        send: boolean;
        readHistory: boolean;
        embed: boolean;
        attachFiles: boolean;
        sendInThreads: boolean;
      };
    }>;
  }>;
  access: BotImDiscordChannelAccess;
}

export interface BotImConnectionGroupsPayload {
  connectionId: string;
  groups: BotImConnectionGroup[];
}

export interface BotImConnectionView extends BotImConnectionRecord {
  health?: { lastCatchUpAt: number | null; lastWebhookAt: number | null; uncertainInputs: number; uncertainSends: number; automationDenied?: boolean };
  status: BotImConnectionStatus;
  identity: {
    username: string | null;
    ownerUserId: string | null;
  };
}

export type FeishuReplySetting = 'progressCard' | 'reactions';
export type FeishuReplySettings = Partial<Record<FeishuReplySetting, false>>;
export interface FeishuReplySettingInput {
  id: string;
  setting: FeishuReplySetting;
  enabled: boolean;
}

export const PERSONAL_FEISHU_CONNECTION_ID = 'personal';

export interface BotImConnectionListPayload {
  personalFeishuReply?: FeishuReplySettings;
  connections: BotImConnectionView[];
  pluginConnections?: BotImPluginConnectionView[];
  pluginPairingCandidates?: Record<string, BotImPluginPairingCandidate[]>;
  pluginGroupToolsSupported?: boolean;
}

export const PLUGIN_IM_GROUP_TOOLS_SUPPORTED = false;

export function normalizePluginImPairingCandidates(value: unknown): BotImPluginPairingCandidate[] | null {
  if (!Array.isArray(value) || value.length > 10) return null;
  const candidates: BotImPluginPairingCandidate[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).some(key => !['label', 'senderId', 'routeKey'].includes(key))
      || typeof entry.label !== 'string' || !isPluginImSenderId(entry.senderId) || !isPluginImExternalId(entry.routeKey)) return null;
    const label = entry.label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim();
    if (!label || Array.from(label).length > 80) return null;
    candidates.push({ label, senderId: entry.senderId, routeKey: entry.routeKey });
  }
  return candidates;
}

export const BOT_IM_PLUGIN_STATUSES = ['idle', 'connecting', 'connected', 'offline', 'error'] as const;
export type BotImPluginStatusKind = (typeof BOT_IM_PLUGIN_STATUSES)[number];

export interface BotImPluginStatus {
  kind: BotImPluginStatusKind;
  detail?: string;
}

export interface BotImPluginConnectionView {
  id: string;
  botId: string;
  pluginId: string;
  name: string;
  availability: 'enabled' | 'disabled' | 'uninstalled';
  allowGroupPluginTools?: boolean;
  status: BotImPluginStatus;
  ownerSenderId?: string;
  ownerRouteKey?: string;
}

export interface BotImPluginGroupPolicy {
  guestPermission: 'read-only-project';
  projectDir: string;
}

export interface BotImPluginBindInput {
  groupPolicy?: BotImPluginGroupPolicy;
  channel: 'plugin';
  botId: string;
  pluginId: string;
  connectionId?: string;
  allowGroupPluginTools?: boolean;
  ownerSenderId?: string;
  ownerRouteKey?: string;
}

export function isPluginImExternalId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function isPluginImSenderId(value: unknown): value is string {
  return isPluginImExternalId(value) && value.length <= MESSAGE_SOURCE_RELAY_LIMITS.senderId;
}

export type BotImConnectionAddInput =
  | { botId: string; channel: 'imessage'; groupAliases?: string[]; mentionAddress?: string; selfAccountAddresses?: Record<string, string>; serverUrl: string; password: string; ownerAddress: string; chatGuids: string[]; listenHost: string; listenPort: number }
  | { botId: string; channel: 'telegram'; token: string; ownerUserId: string }
  | {
      botId: string;
      channel: 'feishu';
      appId: string;
      appSecret: string;
      service: BotImFeishuService;
      feishuAppMode?: BotImFeishuAppMode;
      ownerUserId?: string;
    }
  | { botId: string; channel: 'wecom'; wecomBotId: string; secret: string }
  | { botId: string; channel: 'dingtalk'; appKey: string; appSecret: string }
  | { botId: string; channel: 'discord'; token: string; ownerUserId: string };

export interface BotImConnectionAddResult extends BotImConnectionListPayload {
  connection: BotImConnectionView;
}

export interface BotImAdoptablePersonalBot {
  channel: BotImChannel;
  identity: string | null;
  service?: BotImFeishuService;
}

export interface BotImAdoptablePersonalBotsPayload {
  bots: BotImAdoptablePersonalBot[];
}

export interface BotImAdoptPersonalBotInput {
  botId: string;
  channel: BotImChannel;
}

export interface BotImConnectionRemoveResult extends BotImConnectionListPayload {
  archivedSessionIds: string[];
}

export type BotImLaneKind = 'owner-dm' | 'group' | 'topic' | 'guest-dm';

export type BotImLaneState = 'idle' | 'running' | 'failed';

export interface BotImConnectionLane {
  sessionId: string;
  kind: BotImLaneKind;
  chatId: string | null;
  threadId: string | null;
  name: string | null;
  state: BotImLaneState;
  lastActivityAt: number | null;
  contextMessageCount: number;
}

export interface BotImConnectionLanesPayload {
  connectionId: string;
  lanes: BotImConnectionLane[];
}

export const BOT_IM_CONNECTION_CHANGED_EVENT = 'botImConnection:changed';

export const BOT_IM_CONNECT_TIMEOUT_REASON = 'timeout';

export type BotIMessageConfig = Omit<Extract<BotImConnectionAddInput, { channel: 'imessage' }>, 'botId' | 'channel' | 'password'>;
export type BotIMessageUpdateInput = BotIMessageConfig & { password?: string };

export interface BotImFeishuRegistrationBeginResult {
  ok: boolean;
  userCode?: string;
  verificationUrl?: string;
  expiresIn?: number;
  runId?: number;
  error?: string;
}

export interface BotImFeishuRegistrationStatus {
  status: 'pending' | 'success' | 'expired' | 'cancelled' | 'error';
  runId?: number;
  error?: string;
}

export interface BotImWecomRegistrationBeginResult {
  ok: boolean;
  scode?: string;
  verificationUrl?: string;
  qrPageUrl?: string;
  expiresIn?: number;
  runId?: number;
  error?: string;
}

export interface BotImWecomRegistrationStatus {
  status: 'pending' | 'scanned' | 'success' | 'expired' | 'cancelled' | 'error';
  runId?: number;
  error?: string;
}
