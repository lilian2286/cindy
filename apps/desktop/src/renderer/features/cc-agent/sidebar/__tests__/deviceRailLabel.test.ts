import { describe, expect, it } from 'vitest';

import {
  DEVICE_RAIL_MIN_SIDEBAR_WIDTH,
  formatDeviceRailTag,
  shouldShowDeviceRailForWidth,
} from '../deviceRailLabel';

describe('formatDeviceRailTag', () => {
  it('shortens possessive and Apple hardware names into compact rail labels', () => {
    expect(formatDeviceRailTag('yaguodev的Mac Mini')).toBe('Mini');
    expect(formatDeviceRailTag("Alice's MacBook Pro")).toBe('MBP');
    expect(formatDeviceRailTag('Bob’s MacBook Air')).toBe('MBA');
    expect(formatDeviceRailTag('设计室的Mac Studio')).toBe('Studio');
    expect(formatDeviceRailTag('张三的工作站')).toBe('工作站');
  });

  it('drops generic prefixes on multi-token machine names', () => {
    expect(formatDeviceRailTag('Agent-Bridge')).toBe('Bridge');
    expect(formatDeviceRailTag('Cloud-Worker-SG')).toBe('SG');
    expect(formatDeviceRailTag('Lab-GPU-4090')).toBe('4090');
  });

  it('keeps short names intact and handles blank strings', () => {
    expect(formatDeviceRailTag('本机')).toBe('本机');
    expect(formatDeviceRailTag('NAS')).toBe('NAS');
    expect(formatDeviceRailTag('   ')).toBe('');
  });
});

describe('shouldShowDeviceRailForWidth', () => {
  it('hides the rail when the rendered width drops below the narrow-window threshold', () => {
    expect(shouldShowDeviceRailForWidth(DEVICE_RAIL_MIN_SIDEBAR_WIDTH - 1, 260)).toBe(false);
    expect(shouldShowDeviceRailForWidth(DEVICE_RAIL_MIN_SIDEBAR_WIDTH, 260)).toBe(true);
    expect(shouldShowDeviceRailForWidth(280, 200)).toBe(true);
  });

  it('falls back to configured width when rendered width has not been measured', () => {
    expect(shouldShowDeviceRailForWidth(null, 260)).toBe(true);
    expect(shouldShowDeviceRailForWidth(0, 200)).toBe(false);
  });
});
