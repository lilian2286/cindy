export type CindyBotAuthMode =
  | { botToken: string; legacyActor?: never }
  | { legacyActor: { accessToken: string }; botToken?: never };

export interface CindyBotMessage {
  id: string;
  roomId: string;
  seq: string;
  authorId: string;
  text: string;
  summary?: string;
  replyToMessageId?: string;
  mediaIds?: string[];
  mentions?: string[];
  direct?: boolean;
  executionId?: string;
}

export interface CindyBotEvent {
  type: 'message.created';
  seq: string;
  message: CindyBotMessage;
}

export interface CindyBotSendMessageInput {
  roomId: string;
  text: string;
  summary?: string;
  replyToMessageId?: string;
  mediaIds?: string[];
  operationId?: string;
  lease?: CindyBotLease;
}

export interface CindyBotMediaPresign {
  id: string;
  uploadUrl: string;
  thumbnailUploadUrl?: string;
}

export interface CindyBotFile {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

export type CindyBotUploadInput = CindyBotFile & (
  | { kind: 'image' | 'file' | 'audio'; thumbnail?: never }
  | { kind: 'video'; thumbnail?: CindyBotFile }
);

export type CindyBotLeaseConfig =
  | { mode: 'implicit' }
  | { mode: 'explicit'; executorId: string; heartbeatMs?: number };

export interface CindyBotLease {
  executionId: string;
  executorId: string;
  epoch: number;
}

export interface CindyBotCursorStore {
  load(key: string): string | undefined | null | Promise<string | undefined | null>;
  save(key: string, cursor: string): void | Promise<void>;
}

export type CindyBotSocket = Pick<WebSocket, 'onopen' | 'onmessage' | 'onclose' | 'onerror' | 'send' | 'close'>;
export type CindyBotListener = (event: CindyBotEvent, signal: AbortSignal) => void | Promise<void>;

export type CindyBotClientOptions = CindyBotAuthMode & {
  baseUrl: string;
  botId: string;
  fetch?: typeof fetch;
  webSocketFactory?: (url: string) => CindyBotSocket;
  signal?: AbortSignal;
  cursorStore?: CindyBotCursorStore;
  onResetRequired?: (head: string, signal: AbortSignal) => Promise<void>;
  onError?: (error: Error) => void;
  lease?: CindyBotLeaseConfig;
};
