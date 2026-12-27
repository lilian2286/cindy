export const DEVICE_RAIL_WIDTH = 46;
export const DEVICE_RAIL_MIN_SIDEBAR_WIDTH = 224;

const GENERIC_DEVICE_TOKENS = new Set([
  'agent',
  'cloud',
  'computer',
  'desktop',
  'dev',
  'home',
  'host',
  'lab',
  'laptop',
  'linux',
  'mac',
  'machine',
  'my',
  'node',
  'pc',
  'server',
  'this',
  'win',
  'windows',
  'work',
  'worker',
]);

export function shouldShowDeviceRailForWidth(
  renderedWidth: number | null,
  configuredWidth: number,
): boolean {
  const effectiveWidth =
    renderedWidth !== null && renderedWidth > 0 ? renderedWidth : configuredWidth;
  return effectiveWidth >= DEVICE_RAIL_MIN_SIDEBAR_WIDTH;
}

export function formatDeviceRailTag(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return '';

  const possessive = /^.+?(?:的|['’]s\s+)(.+)$/i.exec(trimmed);
  let candidate = possessive && possessive[1].trim().length >= 2 ? possessive[1].trim() : trimmed;

  if (/^MacBook\s+Pro\b/i.test(candidate)) return 'MBP';
  if (/^MacBook\s+Air\b/i.test(candidate)) return 'MBA';
  const macModel = /^Mac\s+(Mini|Studio|Pro)\b/i.exec(candidate);
  if (macModel) return macModel[1];

  if (candidate.length <= 6) return candidate;

  const tokens = candidate.split(/[\s\-_·/]+/).filter(Boolean);
  if (tokens.length > 1) {
    const distinctive = tokens.filter(
      (token) => !GENERIC_DEVICE_TOKENS.has(token.toLowerCase()),
    );
    if (distinctive.length === 1) return distinctive[0];
    if (distinctive.length > 1) {
      const joined = distinctive.join('-');
      return joined.length <= 6 ? joined : distinctive[distinctive.length - 1];
    }
    return tokens[tokens.length - 1];
  }

  return candidate;
}
