// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MachineSelection } from '@/features/device-link/selectedMachineStore';
import type { SwitcherDevice } from '@/features/device-link/switcherDevices';
import type { SessionLampAggregate } from '../../lib/sessionLampAggregation';
import { DeviceRail } from '../DeviceRail';

const mocks = vi.hoisted(() => ({
  devices: [] as SwitcherDevice[],
  directory: [] as DeviceLinkDeviceView[],
  selectedDeviceId: 'all' as MachineSelection,
  select: vi.fn(),
  toggle: vi.fn(),
  navigateToView: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  openDeviceStatusModal: vi.fn(),
  openRemoteDesktop: vi.fn(async () => {}),
  remoteSummary: {
    available: true,
    onlineCount: 2,
    totalCount: 3,
    controlledBy: [] as readonly { deviceId: string; name: string }[],
    executingBy: [] as readonly { deviceId: string; name: string }[],
    viewingBy: [] as readonly { deviceId: string; name: string }[],
    hasNewArrival: false,
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useMachineSwitcher: () => ({
    devices: mocks.devices,
    selectedDeviceId: mocks.selectedDeviceId,
    select: mocks.select,
    toggle: mocks.toggle,
  }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.directory,
}));
vi.mock('@/features/remote-device/DeviceConnectionIndicator', () => ({
  useRemoteDeviceSummary: () => mocks.remoteSummary,
}));
vi.mock('@/features/remote-device/DeviceIcon', () => ({
  DeviceIcon: ({ name }: { name?: string | null }) => <span data-device-icon={name ?? 'device'} />,
}));
vi.mock('@/features/remote-device/deviceStatusModalStore', () => ({
  openDeviceStatusModal: mocks.openDeviceStatusModal,
}));
vi.mock('@/hooks/useActiveMainView', () => ({
  useActiveMainView: () => ({ navigateToView: mocks.navigateToView }),
}));
vi.mock('@/lib/toast', () => ({
  toast: { warning: mocks.toastWarning, error: mocks.toastError },
}));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: import('@/components/ui/tooltip').TipProps) => children,
}));

function makeDevice(deviceId: string, patch: Partial<SwitcherDevice> = {}): SwitcherDevice {
  return { deviceId, name: deviceId, status: 'connected', online: true, ...patch };
}

function makeDirectoryDevice(
  deviceId: string,
  patch: Partial<DeviceLinkDeviceView> = {},
): DeviceLinkDeviceView {
  return {
    deviceId,
    name: deviceId,
    platform: 'darwin',
    online: true,
    remoteControlEnabled: true,
    controlEnabled: true,
    remoteDesktopEnabled: true,
    isSelf: false,
    ...patch,
  } as DeviceLinkDeviceView;
}

function renderRail(
  lamps?: ReadonlyMap<string, SessionLampAggregate>,
  onCreateProject?: (target: { deviceId: string; deviceName: string } | null) => void,
) {
  return render(
    <MemoryRouter>
      <DeviceRail lamps={lamps} onCreateProject={onCreateProject} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mocks.devices = [];
  mocks.directory = [];
  mocks.selectedDeviceId = 'all';
  mocks.remoteSummary = {
    available: true,
    onlineCount: 2,
    totalCount: 3,
    controlledBy: [],
    executingBy: [],
    viewingBy: [],
    hasNewArrival: false,
  };
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { openRemoteDesktop: mocks.openRemoteDesktop },
  });
  vi.clearAllMocks();
});

afterEach(cleanup);

describe('DeviceRail', () => {
  it('hides completely when no remote devices are configured', () => {
    renderRail();
    expect(screen.queryByTestId('sidebar-device-rail')).toBeNull();
  });

  it('renders All, Local, and shortened remote device tiles and switches selection on click', () => {
    mocks.devices = [
      makeDevice('bridge', { name: 'Agent-Bridge' }),
      makeDevice('mini', { name: 'yaguodev的Mac Mini' }),
    ];
    mocks.selectedDeviceId = ['mini'];
    renderRail();

    expect(screen.getByTestId('device-rail-all').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('device-rail-item-mini').getAttribute('aria-pressed')).toBe('true');
    expect(within(screen.getByTestId('device-rail-item-bridge')).getByText('Bridge')).toBeTruthy();
    expect(within(screen.getByTestId('device-rail-item-mini')).getByText('Mini')).toBeTruthy();

    fireEvent.click(screen.getByTestId('device-rail-item-bridge'));
    expect(mocks.select).toHaveBeenLastCalledWith(['bridge']);
    expect(mocks.navigateToView).toHaveBeenCalledWith('cc-agent');

    fireEvent.click(screen.getByTestId('device-rail-item-local'), { ctrlKey: true });
    expect(mocks.toggle).toHaveBeenCalledWith('local');

    fireEvent.click(screen.getByTestId('device-rail-all'));
    expect(mocks.select).toHaveBeenLastCalledWith('all');
  });

  it('warns without selecting a revoked device and reflects device lamps in aria descriptions', () => {
    mocks.devices = [
      makeDevice('bridge', { name: 'Agent-Bridge' }),
      makeDevice('offline-nas', { name: 'Home-NAS', online: false }),
      makeDevice('revoked', { name: 'Revoked-PC', status: 'rejected' }),
    ];
    renderRail(
      new Map([
        ['local', { running: true, dotTone: null }],
        ['bridge', { running: false, dotTone: 'done' }],
        ['offline-nas', { running: false, dotTone: 'done' }],
      ]),
    );

    expect(screen.getByTestId('device-rail-item-local').getAttribute('aria-description')).toBe(
      'ccAgent.sidebar.status.running',
    );
    expect(screen.getByTestId('device-rail-item-bridge').getAttribute('aria-description')).toBe(
      'agentIsland.native.summaryUnread',
    );
    expect(screen.getByTestId('device-rail-item-offline-nas').getAttribute('aria-description')).toBe(
      'ccAgent.sidebar.deviceGroup.offline',
    );

    fireEvent.click(screen.getByTestId('device-rail-item-revoked'));
    expect(mocks.toastWarning).toHaveBeenCalledWith('settings.remoteControl.accessRevokedByPeer');
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it('opens device management modal from the rail footer', () => {
    mocks.devices = [makeDevice('bridge', { name: 'Agent-Bridge' })];
    renderRail();

    const manage = screen.getByTestId('device-rail-manage');
    expect(manage.textContent).toContain('2');
    fireEvent.click(manage);
    expect(mocks.openDeviceStatusModal).toHaveBeenCalledWith({ tab: 'devices' });
  });

  it('exposes multi-select, create project, remote desktop, and manage device in the context menu', async () => {
    const onCreateProject = vi.fn();
    mocks.devices = [makeDevice('mini', { name: 'yaguodev的Mac Mini' })];
    mocks.directory = [makeDirectoryDevice('mini', { name: 'yaguodev的Mac Mini' })];
    renderRail(undefined, onCreateProject);

    fireEvent.contextMenu(screen.getByTestId('device-rail-item-mini'));
    const menu = await screen.findByRole('menu');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'remoteDesktop.shortcut.open' }));
    expect(mocks.openRemoteDesktop).toHaveBeenCalledWith({
      deviceId: 'mini',
      name: 'yaguodev的Mac Mini',
    });

    fireEvent.contextMenu(screen.getByTestId('device-rail-item-mini'));
    const createMenu = await screen.findByRole('menu');
    fireEvent.click(within(createMenu).getByRole('menuitem', { name: 'ccAgent.sidebar.newProject' }));
    expect(onCreateProject).toHaveBeenCalledWith({
      deviceId: 'mini',
      deviceName: 'yaguodev的Mac Mini',
    });
  });
});
