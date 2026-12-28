// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import {
  DEFAULT_FEISHU_GROUP_BOT_POLICY,
  type BotImConnectionView,
  type FeishuGroupBotPolicy,
} from '../../../../shared/botImConnection';
import { BotImConnectionDialog } from '../BotImConnectionDialog';
import type { BotImConnectionApi } from '../botImConnectionClient';

vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn(), useInRouterContext: () => true }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { path?: string; scope?: string }) =>
      [key, options?.path ?? options?.scope].filter(Boolean).join(' '),
  }),
}));
vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: () => {} }));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

const scrollIntoView = HTMLElement.prototype.scrollIntoView;
beforeAll(() => { HTMLElement.prototype.scrollIntoView = vi.fn(); });
afterAll(() => { HTMLElement.prototype.scrollIntoView = scrollIntoView; });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const prefix = 'bots.channels.groups.feishuPolicy.scope.';
const binding = { chatId: 'oc_this', appId: 'cli_bot', companionId: 'bot_1' };
const connection: BotImConnectionView = {
  id: 'conn1', botId: binding.companionId, channel: 'feishu', createdAt: 1,
  botContextId: binding.appId, identity: { username: 'Mia', ownerUserId: 'ou_self' },
  status: { kind: 'connected', appId: binding.appId },
};

async function openGroup(settings: Partial<FeishuGroupBotPolicy>, deviceId?: string, projects?: unknown) {
  const policy = { ...DEFAULT_FEISHU_GROUP_BOT_POLICY, ...settings };
  const group = { chatId: binding.chatId, chatName: 'This group', activation: 'mention' as const, policy };
  const snapshot = { connectionId: connection.id, groups: [group, { ...group, chatId: 'oc_other', chatName: 'Other group' }] };
  const setGroupActivation = vi.fn(async () => snapshot);
  const api = { listGroups: vi.fn(async () => snapshot), setGroupActivation } as unknown as BotImConnectionApi;
  const showOpenDirectory = vi.fn();
  vi.stubGlobal('electronAPI', { dialog: { showOpenDirectory }, localDb: { bots: { projects } } });
  render(
    <ConfirmDialogProvider>
      <BotImConnectionDialog connection={connection} api={api} botName="Mia" open deviceId={deviceId} />
    </ConfirmDialogProvider>,
  );
  const open = await screen.findByRole('button', { name: /^This group .*feishuPolicy\.configure/ });
  await act(async () => { fireEvent.click(open); });
  return { showOpenDirectory, setGroupActivation };
}

async function clickButton(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: prefix + name })); });
}

async function selectWiki(mode: string) {
  fireEvent.click(screen.getByRole('combobox', { name: prefix + 'wiki' }));
  fireEvent.click(await screen.findByRole('option', { name: prefix + mode }));
}

describe('Feishu guest read scope', () => {
  it('only offers linked available local projects and saves selected paths explicitly for one group', async () => {
    const option = { linked: true, available: true };
    const list = vi.fn(async () => [
      { ...option, id: '1', path: '/work/client' }, { ...option, id: '2', path: '/work/server' },
      { ...option, id: '3', path: '/work/not-linked', linked: false },
      { ...option, id: '4', path: '/work/unavailable', available: false },
      { ...option, id: '5', path: '/work/remote', deviceId: 'remote' },
    ]);
    const { setGroupActivation, showOpenDirectory } = await openGroup({}, undefined, { list });
    expect(await screen.findByText(prefix + 'linked')).toBeTruthy();
    expect(list).toHaveBeenCalledWith(binding.companionId);
    expect(screen.queryByText(/not-linked|unavailable|remote/)).toBeNull();
    expect(screen.getByText(prefix + 'empty')).toBeTruthy();
    await clickButton('choose /work/client');
    await clickButton('choose /work/server');
    expect(setGroupActivation).not.toHaveBeenCalled();
    expect(showOpenDirectory).not.toHaveBeenCalled();
    await clickButton('save');
    expect(setGroupActivation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: connection.id, chatId: binding.chatId, mode: 'mention',
      policy: { guestProjectRoots: ['/work/client', '/work/server'] },
    }));
  });

  it('keeps inherited wiki access when sharing only picked folders with this group', async () => {
    const { showOpenDirectory, setGroupActivation } = await openGroup({ guestWiki: { ...binding, spaces: 'all' } });
    expect(screen.getByText(prefix + 'empty')).toBeTruthy();
    expect(screen.getByText(prefix + 'inherited ' + prefix + 'all')).toBeTruthy();
    expect(showOpenDirectory).not.toHaveBeenCalled();
    showOpenDirectory.mockResolvedValueOnce({ success: true, path: null })
      .mockResolvedValueOnce({ success: true, path: '/work/client' })
      .mockResolvedValueOnce({ success: true, path: '/work/server' });
    await clickButton('add');
    expect(screen.queryByText(prefix + 'save')).toBeNull();
    await clickButton('add');
    await clickButton('add');
    expect(setGroupActivation).not.toHaveBeenCalled();
    await clickButton('save');
    expect(setGroupActivation).toHaveBeenCalledWith({
      id: connection.id, mode: 'mention', chatId: binding.chatId, chatName: 'This group',
      policy: { guestProjectRoots: ['/work/client', '/work/server'] },
    });
  });

  it('allows revoking the last legacy folder and opting out of wiki inheritance together', async () => {
    const { setGroupActivation } = await openGroup({ projectDir: '/work/legacy', guestWiki: { ...binding, spaces: ['123'] } });
    await clickButton('remove /work/legacy');
    await selectWiki('off');
    await clickButton('save');
    expect(setGroupActivation).toHaveBeenCalledWith(expect.objectContaining({
      policy: { guestProjectRoots: [], guestWikiSpaces: 'off' },
    }));
  });

  it('preserves long IDs and rejects malformed or oversized lists without changing projects', async () => {
    const { setGroupActivation } = await openGroup({ guestProjects: { ...binding, roots: ['/work/site'] } });
    await selectWiki('selected');
    const input = screen.getByRole('textbox', { name: prefix + 'ids' });
    for (const value of ['abc', '0', '010', '1'.repeat(25), Array.from({ length: 51 }, (_, i) => i + 1).join(',')]) {
      fireEvent.change(input, { target: { value } });
      expect(screen.getByText(prefix + 'invalid')).toBeTruthy();
      expect(screen.getByRole('button', { name: prefix + 'save' }).hasAttribute('disabled')).toBe(true);
    }
    expect(setGroupActivation).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '9876543210123456789，101, 101' } });
    await clickButton('save');
    expect(setGroupActivation).toHaveBeenCalledWith(expect.objectContaining({
      policy: { guestWikiSpaces: ['9876543210123456789', '101'] },
    }));
  });

  it('discards a draft on switching groups and does not share by default', async () => {
    const { setGroupActivation } = await openGroup({});
    await selectWiki('all');
    fireEvent.click(screen.getByRole('button', { name: /^Other group .*feishuPolicy\.configure/ }));
    expect(screen.queryByText(prefix + 'save')).toBeNull();
    expect(screen.getByText(prefix + 'inherited ' + prefix + 'off')).toBeTruthy();
    expect(setGroupActivation).not.toHaveBeenCalled();
  });

  it.each([['chat', undefined], ['read-only-project', 'remote-device']] as const)(
    'hides the local picker in %s on %s',
    async (guestPermission, deviceId) => {
      await openGroup({ guestPermission }, deviceId);
      expect(screen.queryByText(prefix + 'add')).toBeNull();
    },
  );
});
