import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildUptimePingRequest } from '../src/lib/uptime-ping';

describe('pingDashUptime', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds a ping with only UPTIME_PING_TOKEN, never DASH_TOKEN', () => {
    const request = buildUptimePingRequest({
      DASH_UPTIME_URL: 'https://uptime.example.com/ping',
      UPTIME_PING_TOKEN: 'uptime-only-token',
      DASH_TOKEN: 'dash-capability-token',
    } as any);
    expect(request).not.toBeNull();
    expect(request!.url).toBe('https://uptime.example.com/ping');
    expect(request!.method).toBe('POST');
    expect(request!.headers.get('Authorization')).toBe('Bearer uptime-only-token');
    expect(request!.headers.get('X-Dash-User-Token')).toBeNull();
  });

  it('skips ping when UPTIME_PING_TOKEN is absent', () => {
    expect(buildUptimePingRequest({
      DASH_UPTIME_URL: 'https://uptime.example.com/ping',
      DASH_TOKEN: 'dash-capability-token',
    } as any)).toBeNull();
    expect(buildUptimePingRequest({ UPTIME_PING_TOKEN: 'uptime-only-token' })).toBeNull();
  });
});
