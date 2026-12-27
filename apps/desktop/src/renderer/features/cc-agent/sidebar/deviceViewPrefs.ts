import { useSyncExternalStore } from 'react';

import { useAuth } from '@/contexts/AuthContext';
import {
  readSidebarOwnerStorage,
  sidebarOwnerStorageKey,
  writeSidebarOwnerStorage,
} from '@/lib/sidebarOwnerStorage';

export type SidebarDeviceView = 'rail' | 'devices' | 'list';

const KEY = 'sidebar.deviceView.v1';

export function sidebarDeviceViewUsesLamps(view: SidebarDeviceView): boolean {
  return view === 'rail' || view === 'devices';
}

export function readSidebarDeviceView(ownerId: string | null): SidebarDeviceView {
  const stored = readSidebarOwnerStorage(KEY, ownerId);
  if (stored === 'devices' || stored === 'list' || stored === 'rail') return stored;
  return 'rail';
}

let cached: { ownerId: string | null; view: SidebarDeviceView } | null = null;
const subscribers = new Set<() => void>();

function emit(): void {
  subscribers.forEach((notify) => notify());
}

function onStorage(event: StorageEvent): void {
  const ownerId = cached?.ownerId;
  if (!ownerId) return;
  if (event.key !== null && event.key !== sidebarOwnerStorageKey(KEY, ownerId)) return;
  cached = null;
  emit();
}

function subscribe(notify: () => void): () => void {
  if (subscribers.size === 0) window.addEventListener('storage', onStorage);
  subscribers.add(notify);
  return () => {
    subscribers.delete(notify);
    if (subscribers.size === 0) window.removeEventListener('storage', onStorage);
  };
}

function snapshot(ownerId: string | null): SidebarDeviceView {
  if (!cached || cached.ownerId !== ownerId) {
    cached = { ownerId, view: readSidebarDeviceView(ownerId) };
  }
  return cached.view;
}

export function setSidebarDeviceView(ownerId: string | null, view: SidebarDeviceView): void {
  if (cached?.ownerId === ownerId && cached.view === view) return;
  cached = { ownerId, view };
  writeSidebarOwnerStorage(KEY, ownerId, view);
  emit();
}

export function useSidebarDeviceView(): SidebarDeviceView {
  const { dataOwnerId } = useAuth();
  return useSyncExternalStore(subscribe, () => snapshot(dataOwnerId));
}

export function resetSidebarDeviceViewForTest(): void {
  cached = null;
}
