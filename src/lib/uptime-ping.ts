export function buildUptimePingRequest({
  DASH_UPTIME_URL: url,
  UPTIME_PING_TOKEN: token,
}: {
  DASH_UPTIME_URL?: string;
  UPTIME_PING_TOKEN?: string;
}): Request | null {
  if (!url || !token) return null;
  return new Request(url, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
}

export async function pingDashUptime(env: { DASH_UPTIME_URL?: string; UPTIME_PING_TOKEN?: string }): Promise<void> {
  const request = buildUptimePingRequest(env);
  if (!request) return;
  const r = await fetch(request);
  if (!r.ok) console.error('dash uptime check failed', r.status);
}
