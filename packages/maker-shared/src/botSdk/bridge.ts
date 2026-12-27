import type { CindyBotClient } from './client.js';
import { botMessageSummary } from './protocol.js';
import type { CindyBotMessage } from './types.js';

export interface CindyAgentBridgeOptions {
  client: CindyBotClient;
  contextLimit?: number;
  run: (input: { message: CindyBotMessage; context: CindyBotMessage[]; signal: AbortSignal }) =>
    Promise<string | { text: string; summary?: string; mediaIds?: string[] }>;
}

export function createAgentBridge({ client, contextLimit, run }: CindyAgentBridgeOptions) {
  return client.onEvent(async ({ message }, signal) => {
    if (message.authorId === client.botId || !(message.direct || message.mentions?.includes(client.botId))) return;
    const { roomId, id } = message;
    await client.lease.run(message, signal, async (lease, active) => {
      const context = await client.getRecentContext(roomId, contextLimit, active);
      active.throwIfAborted();
      const result = await client.withTyping(roomId, () => run({ message, context, signal: active }), undefined, active);
      active.throwIfAborted();
      const reply = typeof result === 'string' ? { text: result } : result;
      await client.sendMessage({
        roomId, text: reply.text, mediaIds: reply.mediaIds, replyToMessageId: id, lease,
        summary: reply.summary ?? botMessageSummary(reply.text, true), operationId: 'reply:' + id,
      }, active);
    });
  });
}
