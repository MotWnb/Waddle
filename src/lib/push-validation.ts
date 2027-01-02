const MAX_ENDPOINT_LENGTH = 2048;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;

const BLOCKED_IPV4_PREFIXES: readonly [number, number][] = [
  [0, 8],
  [10, 8],
  [100, 10],
  [127, 8],
  [169, 16],
  [172, 12],
  [192, 16],
  [192, 24],
  [198, 8],
  [198, 18],
  [203, 24],
  [224, 4],
];

function isBlockedIPv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [first, second] = parts;
  if (BLOCKED_IPV4_PREFIXES.some(([prefix, bits]) => first >> (8 - bits) === prefix >> (8 - bits))) return true;
  return first === 192 && second === 0 && parts[2] === 2;
}

function ipv4FromHex(hex: string): string {
  const value = BigInt(`0x${hex}`);
  return [
    Number((value >> 24n) & 0xffn),
    Number((value >> 16n) & 0xffn),
    Number((value >> 8n) & 0xffn),
    Number(value & 0xffn),
  ].join('.');
}

function normalizeIPv6(address: string): string | null {
  let scope: string | undefined;
  let body = address;
  const percent = body.indexOf('%');
  if (percent !== -1) {
    scope = body.slice(percent + 1);
    body = body.slice(0, percent);
    if (!scope) return null;
  }
  const halves = body.split('::');
  if (halves.length > 2) return null;
  const parseGroup = (text: string): number[] | null => {
    if (!text) return [];
    const groups = text.split(':');
    const values: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
      values.push(Number.parseInt(group, 16));
    }
    return values;
  };
  const left = parseGroup(halves[0]);
  const right = halves.length === 2 ? parseGroup(halves[1]) : [];
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  return `${[...left, ...Array(missing).fill(0), ...right].map((group) => group.toString(16).padStart(4, '0')).join(':')}|${scope ?? ''}`;
}

function isBlockedIPv6(address: string): boolean {
  const normalized = normalizeIPv6(address);
  if (normalized === null) return true;
  const [raw, scope] = normalized.split('|');
  if (scope !== '') return true;
  const groups = raw.split(':').map((group) => Number.parseInt(group, 16));
  const prefix = groups[0];
  if (prefix === 0 || prefix === 1) return true;
  if ((prefix & 0xfe00) === 0xfc00) return true;
  if ((prefix & 0xffc0) === 0xfe80) return true;
  if ((prefix & 0xff00) === 0xff00) return true;
  if (prefix === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return true;
  if ((prefix & 0xffc0) === 0xfec0) return true;
  if (prefix === 0x2002) return true;
  if ((prefix & 0xffff) === 0x0000 && groups.slice(1).every((group) => group === 0)) return true;
  if ((prefix & 0xffff) === 0xffff) {
    return isBlockedIPv4(ipv4FromHex(groups.slice(6).map((group) => group.toString(16).padStart(4, '0')).join('')));
  }
  if ((prefix & 0xff00) === 0x2000 && (groups[1] & 0x00ff) === 0x0001) {
    switch (groups[2]) {
      case 0x0000:
      case 0x0001:
      case 0x0002:
      case 0x0003:
        return true;
      default:
        return false;
    }
  }
  return false;
}

function isBlockedHostname(hostname: string): boolean {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return isBlockedIPv6(hostname.slice(1, -1).toLowerCase());
  }
  if (/^[0-9a-f]{1,8}$/i.test(hostname)) {
    return isBlockedIPv4(ipv4FromHex(hostname.toLowerCase().padStart(8, '0')));
  }
  const normalized = hostname.replace(/^0+/, '');
  if (/^[0-9.]+$/.test(normalized)) {
    const labels = normalized.split('.');
    if (labels.length > 4 || labels.some((label) => !/^[0-9]{1,3}$/.test(label))) return true;
    const value = labels.reduce((acc, label) => acc * 256n + BigInt(label), 0n);
    const octets = [
      Number((value >> 24n) & 0xffn),
      Number((value >> 16n) & 0xffn),
      Number((value >> 8n) & 0xffn),
      Number(value & 0xffn),
    ];
    return isBlockedIPv4(octets.join('.'));
  }
  if (!hostname.includes('.')) return true;
  return hostname.endsWith('.localhost') || hostname.endsWith('.local')
    || hostname.endsWith('.internal') || hostname.endsWith('.home.arpa')
    || hostname.endsWith('.localdomain') || hostname.endsWith('.lan');
}

// Public literal IPv4 addresses are deliberately rejected. Workers cannot perform
// synchronous DNS resolution inside endpoint validation, so allowing arbitrary
// public IP literals would let an attacker point a subscription at an IP that
// later resolves to an internal address via DNS rebinding or hosting reuse.
// Public hostnames still cover standard push services (FCM, Mozilla, Apple, etc.).
export function validatePushEndpoint(endpoint: string): boolean {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > MAX_ENDPOINT_LENGTH) return false;
  if (/[\u0000-\u001f\u007f]/.test(endpoint)) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  if (url.port !== '' && url.port !== '443') return false;
  if (url.hash !== '') return false;
  if (url.pathname === '/' || url.pathname === '') return false;
  if (url.href.length > MAX_ENDPOINT_LENGTH) return false;
  const hostname = url.hostname.toLowerCase();
  if (!hostname || hostname.endsWith('.')) return false;
  if (isBlockedHostname(hostname)) return false;
  return true;
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!BASE64URL_PATTERN.test(value) || value.endsWith('=')) return null;
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padding = (4 - (normalized.length % 4)) % 4;
  if (padding === 3) return null;
  try {
    const binary = atob(normalized + '='.repeat(padding));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const expected = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return expected === value ? bytes : null;
  } catch {
    return null;
  }
}

export function validatePushKeys(p256dh: string, auth: string): boolean {
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return false;
  const publicKey = decodeBase64Url(p256dh);
  const authSecret = decodeBase64Url(auth);
  if (!publicKey || !authSecret) return false;
  return publicKey.length === 65 && publicKey[0] === 0x04 && authSecret.length === 16;
}
