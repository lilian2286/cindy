import type { StreamingPlanSnapshot } from '../types.js';
import { buildMarkdownCardV2 } from './cards.js';
import { fitIntermediateCard, fitsOneCard } from './cardLayout.js';
import { splitMarkdownForCards } from './cardSplit.js';
import type { GroupOrigin } from './groupDispatch.js';

export type GroupProgress = {
  phase: 'tool' | 'writing' | 'waiting';
  steps: number;
  text?: string;
  plan?: StreamingPlanSnapshot | null;
};

export type GroupCardPorts = {
  resultOnly(): boolean;
  create(origin: GroupOrigin, card: unknown, uuid: string, check: () => void): Promise<string | null>;
  patch(origin: GroupOrigin, message: string, card: unknown, check: () => void): Promise<boolean>;
};

export type GroupCardState = {
  opener?: string;
  message?: string;
  pendingAt?: number;
  disabled?: boolean;
  index?: number;
};

export function splitGroupAnswer(text: string) {
  return splitMarkdownForCards(text, chunk => fitsOneCard(buildMarkdownCardV2(chunk), chunk));
}

export function withoutOpener(text: string, opener?: string) {
  const body = text.trim();
  if (!opener || !body.startsWith(opener)) return body;
  if (opener === body) return '已完成。';
  const rest = body.slice(opener.length);
  return /^\s/.test(rest) ? rest.trim() || body : body;
}

function openerFor(progress: GroupProgress, worker: boolean) {
  const text = progress.phase === 'tool' ? progress.text?.trim() : '';
  if (text && text.length <= 320 && !text.includes('```')) return text;
  return worker ? '我在后台处理这条请求，进度和结果会更新在下面的卡片里。'
    : '这条需要一点时间，我会把进度和结果更新在下面的卡片里。';
}

function progressCard(progress: GroupProgress, opener: string) {
  const status = progress.phase === 'waiting' ? '等待确认'
    : progress.phase === 'writing' ? '正在整理答复'
      : progress.steps > 0 ? '正在处理第 ' + progress.steps + ' 步' : '正在处理';
  const text = progress.text?.trim();
  const body = text && text !== opener ? withoutOpener(text, opener) : '';
  return fitIntermediateCard(['**' + status + '**', body].filter(Boolean).join('\n\n'), undefined, progress.plan);
}

export function createGroupPreview(
  worker: boolean,
  publish: (opener: string, card: unknown) => Promise<void>,
  onFailure: () => void,
) {
  let latest: GroupProgress = { phase: 'tool', steps: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let active = true;
  let dirty = false;
  let lastCard = '';
  let opener = '';
  let firstText = '';
  let nextAt = Date.now() + (worker ? 2000 : 5000);

  function schedule() {
    if (!active || timer || pending) return;
    timer = setTimeout(flush, Math.max(0, nextAt - Date.now()));
    timer.unref?.();
  }

  function flush() {
    timer = undefined;
    if (!active) return;
    dirty = false;
    pending = Promise.resolve().then(async () => {
      if (!active) return;
      opener ||= firstText || openerFor(latest, worker);
      const card = progressCard(latest, opener);
      const key = JSON.stringify(card);
      if (key === lastCard) return;
      lastCard = key;
      nextAt = Date.now() + 1500;
      await publish(opener, card);
    }).catch(() => {
      active = false;
      onFailure();
    }).finally(() => {
      pending = undefined;
      if (dirty) schedule();
    });
  }

  schedule();
  return {
    update(progress: GroupProgress) {
      if (!active) return;
      latest = progress;
      dirty = true;
      if (!opener && !firstText && progress.phase === 'tool' && progress.text?.trim()) {
        firstText = openerFor(progress, worker);
        clearTimeout(timer);
        timer = undefined;
        nextAt = Date.now();
      }
      schedule();
    },
    stop() {
      active = false;
      clearTimeout(timer);
      return pending;
    },
  };
}
