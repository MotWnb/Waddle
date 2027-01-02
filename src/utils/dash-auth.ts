import { isAllowedEmail, timingSafeEqual } from './auth';

export interface DashAuthConfig {
  DASH_TOKEN?: string;
  DASH_USER_TOKEN?: string;
  ALLOWED_EMAILS?: string;
}

export interface DashIdentity {
  email: string;
}

export function authorizeDashRequest(
  request: Request,
  config: DashAuthConfig,
): DashIdentity | null {
  if (!config.DASH_TOKEN || !config.DASH_USER_TOKEN || !config.ALLOWED_EMAILS) return null;
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const userToken = request.headers.get('x-dash-user-token')?.trim() ?? '';
  if (!token || !userToken || !timingSafeEqual(token, config.DASH_TOKEN)) return null;

  const claimedColon = userToken.indexOf(':');
  if (claimedColon <= 0) return null;
  const claimedEmail = userToken.slice(0, claimedColon).trim().toLowerCase();
  const claimedSecret = userToken.slice(claimedColon + 1);
  if (!claimedSecret) return null;

  const bindings = config.DASH_USER_TOKEN.split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const split = entry.indexOf(':');
      return split > 0
        ? { email: entry.slice(0, split).trim().toLowerCase(), secret: entry.slice(split + 1).trim() }
        : null;
    })
    .filter((entry): entry is { email: string; secret: string } => Boolean(entry?.email && entry.secret));
  const matched = bindings.filter((entry) => timingSafeEqual(entry.secret, claimedSecret));
  if (matched.length !== 1 || matched[0].email !== claimedEmail || !isAllowedEmail(matched[0].email, config.ALLOWED_EMAILS)) {
    return null;
  }
  return { email: matched[0].email };
}
