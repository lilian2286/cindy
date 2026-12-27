import { AsyncLocalStorage } from 'node:async_hooks';

import type { IMHost } from '../types.js';
import { defaultLogger, type Logger } from '../logger.js';
import { FeishuEventBus } from './events.js';
import type { FeishuRequestGuard } from './restHttp.js';

export type FeishuGroupActivationMode = 'mention' | 'always';
export type FeishuGuestsResolver = boolean | ((chatId: string, senderOpenId?: string) => boolean);
export type FeishuGroupActivationResolver =
  | FeishuGroupActivationMode
  | ((chatId: string) => FeishuGroupActivationMode);
export type FeishuSummaryEnabledResolver = boolean | ((chatId: string) => boolean);

export interface FeishuScopeOptions {
  host: IMHost | null;
  log?: Logger;
  secretKeyPrefix?: string;
  ipc?: boolean;
  disableTofuOwnerClaim?: boolean;
  ignoreLegacyTofuOwner?: boolean;
  guests?: FeishuGuestsResolver;
  groupActivation?: FeishuGroupActivationResolver;
  summaryEnabled?: FeishuSummaryEnabledResolver;
  shouldAnnounceLifecycle?: () => boolean;
  redactRestErrors?: boolean;
  requestGuard?: FeishuRequestGuard;
}

export interface FeishuScope {
  host: IMHost | null;
  log: Logger;
  scheduledTopicUpgrade: boolean;
  readonly secretKeyPrefix: string;
  readonly ipc: boolean;
  readonly disableTofuOwnerClaim: boolean;
  readonly ignoreLegacyTofuOwner: boolean;
  guestsFor(chatId: string, senderOpenId?: string): boolean;
  groupActivationFor(chatId: string): FeishuGroupActivationMode;
  summaryEnabledFor(chatId: string): boolean;
  setGuestsResolver(guests: FeishuGuestsResolver): void;
  setGroupActivationResolver(activation: FeishuGroupActivationResolver): void;
  setSummaryEnabledResolver(summaryEnabled: FeishuSummaryEnabledResolver): void;
  readonly shouldAnnounceLifecycle?: () => boolean;
  readonly redactRestErrors?: boolean;
  readonly requestGuard?: FeishuRequestGuard;
  readonly events: FeishuEventBus;
  readonly slots: Map<symbol, unknown>;
}

const als = new AsyncLocalStorage<FeishuScope>();
let defaultScope: FeishuScope | null = null;

export function createFeishuScope(options: FeishuScopeOptions): FeishuScope {
  let guestsResolver: FeishuGuestsResolver | undefined = options.guests;
  let activationResolver: FeishuGroupActivationResolver | undefined = options.groupActivation;
  let summaryResolver: FeishuSummaryEnabledResolver | undefined = options.summaryEnabled;
  return {
    host: options.host,
    scheduledTopicUpgrade: false,
    log: options.log ?? defaultLogger('im:feishu'),
    secretKeyPrefix: options.secretKeyPrefix ?? '',
    ipc: options.ipc !== false,
    disableTofuOwnerClaim: options.disableTofuOwnerClaim === true,
    ignoreLegacyTofuOwner: options.disableTofuOwnerClaim === true && options.ignoreLegacyTofuOwner === true,
    guestsFor: (chatId, senderOpenId) => {
      if (typeof guestsResolver !== 'function') return guestsResolver === true;
      try {
        return guestsResolver(chatId, senderOpenId) === true;
      } catch {
        return false;
      }
    },
    groupActivationFor: (chatId) => {
      if (typeof activationResolver !== 'function') {
        return activationResolver === 'always' ? 'always' : 'mention';
      }
      try {
        return activationResolver(chatId) === 'always' ? 'always' : 'mention';
      } catch {
        return 'mention';
      }
    },
    summaryEnabledFor: (chatId) => {
      if (typeof summaryResolver !== 'function') return summaryResolver === true;
      try {
        return summaryResolver(chatId) === true;
      } catch {
        return false;
      }
    },
    setGuestsResolver: (guests) => {
      guestsResolver = guests;
    },
    setGroupActivationResolver: (activation) => {
      activationResolver = activation;
    },
    setSummaryEnabledResolver: (summaryEnabled) => {
      summaryResolver = summaryEnabled;
    },
    shouldAnnounceLifecycle: options.shouldAnnounceLifecycle,
    redactRestErrors: options.redactRestErrors,
    requestGuard: options.requestGuard,
    events: new FeishuEventBus(),
    slots: new Map(),
  };
}

export function registerDefaultScope(scope: FeishuScope): void {
  defaultScope = scope;
}

export function getScope(): FeishuScope {
  const active = als.getStore();
  if (active) return active;
  if (!defaultScope) defaultScope = createFeishuScope({ host: null });
  return defaultScope;
}

export function runInScope<T>(scope: FeishuScope, fn: () => T): T {
  return als.run(scope, fn);
}

export function bindScope<A extends unknown[], R>(
  scope: FeishuScope,
  fn: (...args: A) => R,
): (...args: A) => R {
  return (...args: A) => als.run(scope, () => fn(...args));
}

export function scopeSlot<T>(key: symbol, create: () => T): T {
  const scope = getScope();
  const existing = scope.slots.get(key);
  if (existing !== undefined) return existing as T;
  const created = create();
  scope.slots.set(key, created);
  return created;
}

export function setHost(host: IMHost, log: Logger): void {
  const scope = getScope();
  scope.host = host;
  scope.log = log;
}

export function getHost(): IMHost {
  const host = getScope().host;
  if (!host) {
    throw new Error('FeishuIM not initialized — call createFeishuIM(host) first');
  }
  return host;
}

export function getLog(): Logger {
  return getScope().log;
}

export function makeScopedLogger(scope: string): Logger {
  const host = getScope().host;
  return host?.createLogger?.(`im:feishu:${scope}`) ?? defaultLogger(`im:feishu:${scope}`);
}
