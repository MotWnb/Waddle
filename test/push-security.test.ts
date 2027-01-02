import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendPush, type PushEnv } from '../src/lib/push';
import { subscribePushSchema, unsubscribePushSchema } from '../src/lib/validation';
import { validatePushEndpoint, validatePushKeys } from '../src/lib/push-validation';

const validP256dh = 'BAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc';
const validAuth = 'CQkJCQkJCQkJCQkJCQkJCQ';

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - (normalized.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function makePushEnv(): Promise<PushEnv> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
  ) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
  const publicKey = new Uint8Array(65);
  publicKey[0] = 0x04;
  publicKey.set(fromBase64url(jwk.x!), 1);
  publicKey.set(fromBase64url(jwk.y!), 33);
  return {
    VAPID_PUBLIC_KEY: base64url(publicKey),
    VAPID_PRIVATE_KEY: jwk.d!,
    VAPID_SUBJECT: 'mailto:test@example.com',
  };
}

async function makeSubscriptionKeys(): Promise<{ p256dh: string; auth: string }> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'],
  ) as CryptoKeyPair;
  const p256dh = base64url(new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey)));
  const auth = base64url(crypto.getRandomValues(new Uint8Array(16)));
  return { p256dh, auth };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('push endpoint and key validation', () => {
  it('accepts standard HTTPS push endpoints on port 443', () => {
    expect(validatePushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
    expect(validatePushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/token')).toBe(true);
    expect(validatePushEndpoint('https://web.push.apple.com/QHw6...')).toBe(true);
    expect(validatePushEndpoint('https://push.services.mozilla.com/send/token')).toBe(true);
    expect(validatePushEndpoint('https://push.example:443/send')).toBe(true);
    expect(validatePushEndpoint('https://[2606:4700::1111]/send')).toBe(true);
  });

  it('rejects non-HTTPS schemes, credentials, fragments, and non-standard ports', () => {
    for (const endpoint of [
      'http://push.example/send',
      'ftp://push.example/send',
      'javascript:alert(1)',
      'https://user:pass@push.example/send',
      'https://push.example:8443/send',
      'https://push.example/send#frag',
      'https://push.example',
      'not-a-url',
      `https://push.example/${'a'.repeat(2100)}`,
    ]) {
      expect(validatePushEndpoint(endpoint), endpoint).toBe(false);
    }
  });

  it('rejects loopback, private, link-local, metadata, and IPv4-mapped IPv6 hosts', () => {
    for (const endpoint of [
      'https://localhost/send',
      'https://service.local/send',
      'https://127.0.0.1/send',
      'https://127.1/send',
      'https://2130706433/send',
      'https://0177.0.0.1/send',
      'https://10.0.0.1/send',
      'https://172.16.0.1/send',
      'https://192.168.1.1/send',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.100.100.200/latest/meta-data/',
      'https://0.0.0.0/send',
      'https://[::1]/send',
      'https://[::]/send',
      'https://[fc00::1]/send',
      'https://[fe80::1]/send',
      'https://[::ffff:127.0.0.1]/send',
      'https://[::ffff:169.254.169.254]/send',
      'https://[fd00:ec2::254]/send',
    ]) {
      expect(validatePushEndpoint(endpoint), endpoint).toBe(false);
    }
  });

  it('rejects NAT64, site-local, 6to4 IPv6 ranges and local hostname suffixes', () => {
    for (const endpoint of [
      'https://[64:ff9b::127.0.0.1]/send',
      'https://[64:ff9b::169.254.169.254]/send',
      'https://[64:ff9b::8.8.8.8]/send',
      'https://[fec0::1]/send',
      'https://[fec1:ffff:ffff:ffff:ffff:ffff:ffff:ffff]/send',
      'https://[2002:7f00:0001::1]/send',
      'https://[2002:a9fe:a9fe::1]/send',
      'https://[2002:0808:0808::1]/send',
      'https://service.localdomain/send',
      'https://service.lan/send',
    ]) {
      expect(validatePushEndpoint(endpoint), endpoint).toBe(false);
    }
  });

  it('conservatively rejects public literal IPv4 addresses', () => {
    expect(validatePushEndpoint('https://1.1.1.1/send')).toBe(false);
    expect(validatePushEndpoint('https://8.8.8.8/send')).toBe(false);
  });

  it('accepts valid P-256 keys and rejects malformed keys', () => {
    expect(validatePushKeys(validP256dh, validAuth)).toBe(true);
    expect(validatePushKeys(validP256dh.slice(0, -1) + 'A', validAuth)).toBe(true);
    expect(validatePushKeys('p', 'a')).toBe(false);
    expect(validatePushKeys('', validAuth)).toBe(false);
    expect(validatePushKeys(validP256dh, '')).toBe(false);
    expect(validatePushKeys(Buffer.from(new Uint8Array(65)).toString('base64url'), validAuth)).toBe(false);
    expect(validatePushKeys(validP256dh, Buffer.from(new Uint8Array(16)).toString('base64url'))).toBe(true);
    expect(validatePushKeys(validP256dh, '!!!!')).toBe(false);
    expect(validatePushKeys(validP256dh, 'A'.repeat(22) + '=')).toBe(false);
  });

  it('applies endpoint and key validation in subscribe/unsubscribe schemas', () => {
    expect(subscribePushSchema.safeParse({
      endpoint: 'https://push.example/abc', p256dh: validP256dh, auth: validAuth,
    }).success).toBe(true);
    expect(subscribePushSchema.safeParse({
      endpoint: 'https://169.254.169.254/latest/meta-data/', p256dh: validP256dh, auth: validAuth,
    }).success).toBe(false);
    expect(subscribePushSchema.safeParse({
      endpoint: 'https://push.example/abc', p256dh: 'bad', auth: 'bad',
    }).success).toBe(false);
    expect(unsubscribePushSchema.safeParse({ endpoint: 'https://push.example/abc' }).success).toBe(true);
    expect(unsubscribePushSchema.safeParse({ endpoint: 'http://push.example/abc' }).success).toBe(false);
  });
});

describe('sendPush', () => {
  it('blocks unsafe endpoints and malformed keys before fetching', async () => {
    const pushEnv = await makePushEnv();
    const fetchMock = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    for (const subscription of [
      { endpoint: 'http://push.example/send', p256dh: validP256dh, auth: validAuth },
      { endpoint: 'https://169.254.169.254/latest/meta-data/', p256dh: validP256dh, auth: validAuth },
      { endpoint: 'https://[::1]/send', p256dh: validP256dh, auth: validAuth },
      { endpoint: 'https://push.example/send', p256dh: 'bad', auth: validAuth },
      { endpoint: 'https://push.example/send', p256dh: validP256dh, auth: 'bad' },
    ]) {
      expect(await sendPush(pushEnv, subscription, { data: { title: 'Test' } })).toEqual({ ok: false, expired: false, retryable: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('delivers to a safe public push endpoint with redirects disabled', async () => {
    const pushEnv = await makePushEnv();
    const keys = await makeSubscriptionKeys();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await sendPush(pushEnv, { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', ...keys }, {
      data: { title: 'Test' },
    });
    expect(result).toMatchObject({ ok: true, expired: false, status: 201, retryable: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://fcm.googleapis.com/fcm/send/abc');
    expect(fetchMock.mock.calls[0][1].redirect).toBe('error');
  });
});
