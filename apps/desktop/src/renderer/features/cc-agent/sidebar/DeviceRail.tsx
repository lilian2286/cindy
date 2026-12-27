import {
  useCallback,
  useContext,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { Ban, Check, FolderPlus, LayoutGrid, Monitor, MonitorCog } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';

import { linkMenuPosition } from '@/components/chat/linkInteraction';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import {
  deviceInstanceSuffixes,
  formatDeviceInstanceName,
  isDevelopmentDevice,
} from '@/features/device-link/deviceInstanceIdentity';
import {
  MACHINE_ALL,
  MACHINE_LOCAL,
  isMachineSelected,
} from '@/features/device-link/selectedMachineStore';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useMachineSwitcher } from '@/features/device-link/useMachineSwitcher';
import { useRemoteDeviceSummary } from '@/features/remote-device/DeviceConnectionIndicator';
import { DeviceIcon } from '@/features/remote-device/DeviceIcon';
import { openDeviceStatusModal } from '@/features/remote-device/deviceStatusModalStore';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import type { DialogueDeviceTarget } from '../lib/dialogueCreateTarget';
import type { SessionLampAggregate } from '../lib/sessionLampAggregation';
import { DeviceLampsContext } from './deviceLampsContext';
import { formatDeviceRailTag } from './deviceRailLabel';
import { MENU_ITEM_CLASS } from './menuStyles';
import { useEnsureConversationListVisible } from './useEnsureConversationListVisible';

const RAIL_MENU_COLLISION_PADDING = { top: 58, right: 8, bottom: 8, left: 8 };

function fallbackLocalPlatform(): string | null {
  if (typeof navigator === 'undefined') return null;
  const ua = navigator.userAgent;
  if (/Mac/i.test(ua)) return 'darwin';
  if (/Win/i.test(ua)) return 'win32';
  if (/Linux/i.test(ua)) return 'linux';
  return null;
}

interface RailDeviceEntry {
  id: string;
  isLocal: boolean;
  name: string;
  fullLabel: string;
  tag: string;
  online: boolean;
  connecting: boolean;
  rejected: boolean;
  canOpenRemoteDesktop: boolean;
  icon: ReactNode;
}

interface DeviceRailMenuState {
  entry: RailDeviceEntry;
  x: number;
  y: number;
}

interface DeviceLamp {
  hint: string;
  badge: ReactNode;
}

export interface DeviceRailProps {
  lamps?: ReadonlyMap<string, SessionLampAggregate> | null;
  onCreateProject?: (target: DialogueDeviceTarget | null) => void;
}

export function DeviceRail({ lamps: suppliedLamps, onCreateProject }: DeviceRailProps): ReactNode {
  const { t } = useTranslation();
  const { devices, selectedDeviceId, select, toggle } = useMachineSwitcher();
  const contextLamps = useContext(DeviceLampsContext);
  const lamps = suppliedLamps ?? contextLamps;
  const deviceDirectory = useDeviceLinkDeviceList() ?? [];
  const remoteSummary = useRemoteDeviceSummary();
  const ensureConversationListVisible = useEnsureConversationListVisible();

  const [menuState, setMenuState] = useState<DeviceRailMenuState | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const restoreFocusOnCloseRef = useRef(false);

  const openContextMenu = useCallback(
    (entry: RailDeviceEntry, event: ReactMouseEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      triggerRef.current = event.currentTarget;
      restoreFocusOnCloseRef.current = false;
      const pos = linkMenuPosition(event);
      setMenuState({ entry, x: pos.x, y: pos.y });
    },
    [],
  );

  const handleTileKeyDown = useCallback(
    (entry: RailDeviceEntry, event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      event.stopPropagation();
      triggerRef.current = event.currentTarget;
      restoreFocusOnCloseRef.current = false;
      const rect = event.currentTarget.getBoundingClientRect();
      setMenuState({ entry, x: rect.right, y: rect.top });
    },
    [],
  );

  if (devices.length === 0) return null;

  const selfDevice = deviceDirectory.find((device) => device.isSelf);
  const deviceDirectoryById = new Map(
    deviceDirectory.map((device) => [device.deviceId, device] as const),
  );
  const instanceSuffixes = deviceInstanceSuffixes(deviceDirectory);

  const localName = t('ccAgent.sidebar.machineSwitcher.localMachine');
  const localSuffix = selfDevice ? instanceSuffixes.get(selfDevice.deviceId) : undefined;
  const localDev = selfDevice ? isDevelopmentDevice(selfDevice) : false;
  const localFullLabel = formatDeviceInstanceName(localName, localSuffix, localDev);

  const entries: RailDeviceEntry[] = [
    {
      id: MACHINE_LOCAL,
      isLocal: true,
      name: localName,
      fullLabel: localFullLabel,
      tag: t('ccAgent.sidebar.deviceRail.localShort'),
      online: true,
      connecting: false,
      rejected: false,
      canOpenRemoteDesktop: false,
      icon: (
        <DeviceIcon
          deviceId={selfDevice?.deviceId}
          platform={selfDevice?.platform ?? fallbackLocalPlatform()}
          isMobile={false}
          modelLabel={selfDevice?.deviceInfo?.modelLabel}
          osVersion={selfDevice?.deviceInfo?.osVersion}
          name={selfDevice?.selfName || selfDevice?.name}
          app={selfDevice?.app}
          size={16}
        />
      ),
    },
    ...devices.map((device) => {
      const directoryDevice = deviceDirectoryById.get(device.deviceId);
      const suffix = instanceSuffixes.get(device.deviceId);
      const development = isDevelopmentDevice(directoryDevice ?? device);
      const displayName = suffix ? directoryDevice?.name.trim() || device.name : device.name;
      const fullLabel = formatDeviceInstanceName(displayName, suffix, development);
      const isMobile = isMobilePlatform(directoryDevice?.platform ?? null);
      const rejected = device.status === 'rejected';
      const connecting = device.status === 'connecting';
      const canOpenRemoteDesktop =
        !rejected &&
        Boolean(directoryDevice) &&
        !directoryDevice!.isSelf &&
        !isMobile &&
        directoryDevice!.online &&
        directoryDevice!.remoteControlEnabled &&
        directoryDevice!.controlEnabled &&
        directoryDevice!.remoteDesktopEnabled !== false;

      return {
        id: device.deviceId,
        isLocal: false,
        name: displayName,
        fullLabel,
        tag: formatDeviceRailTag(displayName),
        online: device.online,
        connecting,
        rejected,
        canOpenRemoteDesktop,
        icon: (
          <DeviceIcon
            deviceId={device.deviceId}
            platform={directoryDevice?.platform ?? null}
            isMobile={isMobile}
            modelLabel={directoryDevice?.deviceInfo?.modelLabel}
            osVersion={directoryDevice?.deviceInfo?.osVersion}
            name={displayName}
            app={directoryDevice?.app}
            size={16}
          />
        ),
      };
    }),
  ];

  const offlineLabel = t('ccAgent.sidebar.deviceGroup.offline');
  const connectingLabel = t('ccAgent.sidebar.machineSwitcher.connecting');
  const lampLabels = {
    done: t('agentIsland.native.summaryUnread'),
    awaiting: t('ccAgent.sidebar.status.needsAttention'),
    error: t('agentIsland.native.error'),
  };

  const lampFor = (entry: RailDeviceEntry): DeviceLamp | null => {
    if (!entry.online || entry.rejected) return null;
    const lamp = lamps?.get(entry.id);
    if (lamp?.dotTone) {
      return {
        hint: lampLabels[lamp.dotTone],
        badge: (
          <AttentionDot
            size={6}
            tone={lamp.dotTone}
            className="pointer-events-none absolute right-1 top-1 ring-2 ring-sidebar"
          />
        ),
      };
    }
    if (!lamp?.running) return null;
    return {
      hint: t('ccAgent.sidebar.status.running'),
      badge: (
        <span
          aria-hidden
          className="pointer-events-none absolute right-1 top-1 size-1.5 rounded-full bg-[var(--status-bar-accent)] ring-2 ring-sidebar session-status-breathing"
        />
      ),
    };
  };

  const pick = (entry: RailDeviceEntry, additive: boolean) => {
    if (entry.rejected) {
      toast.warning(t('settings.remoteControl.accessRevokedByPeer'));
      return;
    }
    if (additive) toggle(entry.id);
    else select([entry.id]);
    ensureConversationListVisible();
  };

  const selectAll = () => {
    select(MACHINE_ALL);
    ensureConversationListVisible();
  };

  const openRemoteDesktop = (entry: RailDeviceEntry) => {
    void window.electronAPI
      .openRemoteDesktop({ deviceId: entry.id, name: entry.fullLabel })
      .catch(() => toast.error(t('remoteDesktop.connectionError')));
  };

  const isAllSelected = selectedDeviceId === MACHINE_ALL;
  const allOnlineCount = devices.filter((device) => device.online).length + 1;

  const isExecuting = remoteSummary.executingBy.length > 0;
  const isViewing = !isExecuting && remoteSummary.viewingBy.length > 0;
  const isControlled = isExecuting || isViewing;
  const manageDotColor = remoteSummary.hasNewArrival
    ? 'var(--remote-status-ready)'
    : isControlled
      ? 'var(--status-bar-accent)'
      : remoteSummary.onlineCount > 0
        ? 'var(--remote-status-ready)'
        : 'var(--remote-status-disconnected)';

  const manageTooltip = (
    <div className="space-y-0.5">
      <div className="font-medium">
        {remoteSummary.onlineCount > 0
          ? t('remoteDevice.indicator.tooltipOnline', { count: remoteSummary.onlineCount })
          : t('remoteDevice.indicator.tooltipNone')}
      </div>
      <div className="opacity-80">{t('ccAgent.sidebar.machineSwitcher.manageDevices')}</div>
    </div>
  );

  const managePillStyle: CSSProperties | undefined = remoteSummary.hasNewArrival
    ? {
        borderColor: 'color-mix(in srgb, var(--status-success) 36%, transparent)',
        backgroundColor: 'color-mix(in srgb, var(--status-success) 12%, transparent)',
      }
    : undefined;

  return (
    <nav
      data-testid="sidebar-device-rail"
      aria-label={t('ccAgent.sidebar.deviceRail.ariaLabel')}
      className="flex w-[46px] shrink-0 flex-col items-center border-r border-sidebar-border pb-2.5 pt-1"
    >
      <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <Tip
          side="right"
          text={
            <div className="space-y-0.5">
              <div className="font-medium">{t('ccAgent.sidebar.machineSwitcher.allMachines')}</div>
              <div className="opacity-80">
                {t('remoteDevice.indicator.tooltipOnline', { count: allOnlineCount })}
              </div>
            </div>
          }
        >
          <button
            type="button"
            data-testid="device-rail-all"
            aria-label={t('ccAgent.sidebar.machineSwitcher.allMachines')}
            aria-pressed={isAllSelected}
            onClick={selectAll}
            className={cn(
              'relative flex h-[38px] w-[38px] shrink-0 flex-col items-center justify-center gap-0.5 rounded-[10px] border transition-colors duration-[var(--motion-fast)] motion-reduce:transition-none',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              isAllSelected
                ? 'border-[var(--sidebar-item-active-border)] bg-sidebar-item-active text-sidebar-item-active-foreground'
                : 'border-transparent text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)]',
            )}
          >
            {isAllSelected && (
              <span
                aria-hidden
                className="pointer-events-none absolute -left-[4px] top-2 bottom-2 w-[2.5px] rounded-r-full bg-sidebar-item-active-foreground"
              />
            )}
            <LayoutGrid size={15} strokeWidth={1.85} aria-hidden className="shrink-0" />
            <span className="max-w-[34px] truncate text-10 font-medium leading-none">
              {t('ccAgent.sidebar.deviceRail.allShort')}
            </span>
          </button>
        </Tip>

        <div className="my-0.5 h-px w-5 shrink-0 bg-sidebar-border" aria-hidden />

        {entries.map((entry) => {
          const selected = isMachineSelected(selectedDeviceId, entry.id);
          const lamp = lampFor(entry);
          const statusHint = entry.rejected
            ? t('settings.remoteControl.accessRevokedByPeer')
            : !entry.online
              ? offlineLabel
              : lamp?.hint ?? (entry.connecting ? connectingLabel : undefined);
          const muted = !entry.online || entry.rejected;

          return (
            <Tip
              key={entry.id}
              side="right"
              text={
                <div className="space-y-0.5">
                  <div className="font-medium">{entry.fullLabel}</div>
                  {statusHint && <div className="opacity-80">{statusHint}</div>}
                </div>
              }
            >
              <button
                type="button"
                data-testid={`device-rail-item-${entry.id}`}
                aria-label={entry.fullLabel}
                aria-pressed={selected}
                aria-description={statusHint}
                onClick={(event) => pick(entry, event.metaKey || event.ctrlKey)}
                onContextMenu={(event) => openContextMenu(entry, event)}
                onKeyDown={(event) => handleTileKeyDown(entry, event)}
                className={cn(
                  'relative flex h-[38px] w-[38px] shrink-0 flex-col items-center justify-center gap-0.5 rounded-[10px] border transition-colors duration-[var(--motion-fast)] motion-reduce:transition-none',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  selected
                    ? 'border-[var(--sidebar-item-active-border)] bg-sidebar-item-active text-sidebar-item-active-foreground'
                    : muted
                      ? 'border-transparent text-[var(--text-placeholder)] hover:bg-sidebar-item-hover hover:text-[var(--text-tertiary)]'
                      : 'border-transparent text-[var(--sidebar-list-muted)] hover:bg-sidebar-item-hover hover:text-[var(--sidebar-nav-text)]',
                )}
              >
                {selected && (
                  <span
                    aria-hidden
                    className="pointer-events-none absolute -left-[4px] top-2 bottom-2 w-[2.5px] rounded-r-full bg-sidebar-item-active-foreground"
                  />
                )}
                <span
                  className={cn(
                    'relative inline-flex h-4 w-4 shrink-0 items-center justify-center',
                    entry.connecting && 'animate-pulse motion-reduce:animate-none',
                    muted && 'opacity-50',
                  )}
                >
                  {entry.icon}
                  {entry.rejected && (
                    <Ban size={11} strokeWidth={2.2} className="absolute inset-0 m-auto" aria-hidden />
                  )}
                </span>
                <span className="max-w-[34px] truncate text-10 font-medium leading-none">
                  {entry.tag}
                </span>
                {lamp?.badge}
              </button>
            </Tip>
          );
        })}
      </div>

      <div className="mt-1 flex w-full shrink-0 flex-col items-center border-t border-sidebar-border pt-2">
        <Tip text={manageTooltip} side="right">
          <button
            type="button"
            data-testid="device-rail-manage"
            aria-label={t('ccAgent.sidebar.machineSwitcher.manageDevices')}
            onClick={() => openDeviceStatusModal({ tab: 'devices' })}
            style={managePillStyle}
            className={cn(
              'flex h-7 w-9 shrink-0 items-center justify-center gap-1 rounded-full border text-10 font-medium tabular-nums transition-colors',
              'border-[var(--sidebar-user-card-border)] bg-[var(--sidebar-user-card-bg)] text-[var(--sidebar-user-card-text)]',
              'hover:bg-sidebar-item-hover',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            )}
          >
            {remoteSummary.available ? (
              <>
                <span
                  aria-hidden
                  className={cn(
                    'size-1.5 shrink-0 rounded-full',
                    isExecuting && 'session-status-breathing',
                  )}
                  style={{ backgroundColor: manageDotColor }}
                />
                <span>{remoteSummary.onlineCount}</span>
              </>
            ) : (
              <MonitorCog size={14} strokeWidth={1.8} aria-hidden />
            )}
          </button>
        </Tip>
      </div>

      <DropdownMenu
        open={menuState !== null}
        onOpenChange={(open) => {
          if (!open) setMenuState(null);
        }}
      >
        <DropdownMenuFixedAnchor x={menuState?.x ?? 0} y={menuState?.y ?? 0} />
        <DropdownMenuContent
          align="start"
          sideOffset={2}
          collisionPadding={RAIL_MENU_COLLISION_PADDING}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.stopPropagation()}
          onEscapeKeyDown={() => {
            restoreFocusOnCloseRef.current = true;
          }}
          onCloseAutoFocus={(event) => {
            if (!restoreFocusOnCloseRef.current) return;
            restoreFocusOnCloseRef.current = false;
            event.preventDefault();
            if (triggerRef.current?.isConnected) triggerRef.current.focus({ preventScroll: true });
          }}
        >
          {menuState && (
            <>
              {!menuState.entry.rejected && (
                <DropdownMenuItem
                  className={MENU_ITEM_CLASS}
                  onSelect={() => {
                    const target = menuState.entry;
                    setMenuState(null);
                    toggle(target.id);
                    ensureConversationListVisible();
                  }}
                >
                  <Check size={14} strokeWidth={2} className="shrink-0 opacity-75" aria-hidden />
                  <span className="truncate">
                    {isMachineSelected(selectedDeviceId, menuState.entry.id)
                      ? t('ccAgent.sidebar.machineSwitcher.deselect')
                      : t('ccAgent.sidebar.machineSwitcher.multiSelect')}
                  </span>
                </DropdownMenuItem>
              )}
              {onCreateProject && !menuState.entry.rejected && (
                <DropdownMenuItem
                  disabled={!menuState.entry.online}
                  className={MENU_ITEM_CLASS}
                  onSelect={() => {
                    const target = menuState.entry;
                    setMenuState(null);
                    onCreateProject(
                      target.isLocal ? null : { deviceId: target.id, deviceName: target.name },
                    );
                  }}
                >
                  <FolderPlus size={14} strokeWidth={1.8} className="shrink-0 opacity-75" aria-hidden />
                  <span className="truncate">{t('ccAgent.sidebar.newProject')}</span>
                </DropdownMenuItem>
              )}
              {menuState.entry.canOpenRemoteDesktop && (
                <DropdownMenuItem
                  className={MENU_ITEM_CLASS}
                  onSelect={() => {
                    const target = menuState.entry;
                    setMenuState(null);
                    openRemoteDesktop(target);
                  }}
                >
                  <Monitor size={14} strokeWidth={1.8} className="shrink-0 opacity-75" aria-hidden />
                  <span className="truncate">{t('remoteDesktop.shortcut.open')}</span>
                </DropdownMenuItem>
              )}
              {!menuState.entry.rejected && <DropdownMenuSeparator />}
              <DropdownMenuItem
                className={MENU_ITEM_CLASS}
                onSelect={() => {
                  const target = menuState.entry;
                  setMenuState(null);
                  openDeviceStatusModal(
                    target.isLocal
                      ? { tab: 'this-device' }
                      : { tab: 'devices', focusDeviceId: target.id },
                  );
                }}
              >
                <MonitorCog size={14} strokeWidth={1.8} className="shrink-0 opacity-75" aria-hidden />
                <span className="truncate">{t('ccAgent.sidebar.machineSwitcher.manageDevices')}</span>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </nav>
  );
}
