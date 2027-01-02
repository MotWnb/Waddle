import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import {
  signJWT,
  verifyJWT,
  parseCookies,
  makeAuthCookie,
  clearAuthCookie,
  isAllowedEmail,
  checkOAuthState,
  completeOAuthLogin, microsoftTenant, getValidSession, makeOAuthStateCookie, clearOAuthStateCookie,
  isAllowedOrigin, hasValidOrigin, oauthStateCookieName } from '../src/utils/auth';
import { provisionUser } from '../src/lib/users';
import { POST as signout } from '../src/pages/api/auth/signout';

const SECRET = 'a'.repeat(32);
const ALLOWED = 'sam@example.com, owner@example.com, session@example.com';

describe('JWT sign/verify', () => {
  it('round-trips a payload', async () => {
    const token = await signJWT({ sub: '1', email: 'sam@example.com', name: 'Sam' }, SECRET);
    const payload = await verifyJWT(token, SECRET);
    expect(payload?.sub).toBe('1');
    expect(payload?.email).toBe('sam@example.com');
    expect(payload?.name).toBe('Sam');
  });

  it('rejects a token signed with a different secret', async () => {
    const token = await signJWT({ sub: '1', email: 'sam@example.com' }, SECRET);
    const payload = await verifyJWT(token, 'b'.repeat(32));
    expect(payload).toBeNull();
  });

  it('rejects a malformed token', async () => {
    expect(await verifyJWT('not-a-jwt', SECRET)).toBeNull();
  });

  it('rejects an expired token', async () => {
    const token = await signJWT({ sub: '1', email: 'sam@example.com' }, SECRET);
    const [header, body, sig] = token.split('.');
    const decoded = JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')));
    decoded.exp = Math.floor(Date.now() / 1000) - 10;
    const reencoded = btoa(JSON.stringify(decoded)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
    expect(await verifyJWT(`${header}.${reencoded}.${sig}`, SECRET)).toBeNull();
  });
});

describe('cookie helpers', () => {
  it('parses a cookie header into a record', () => {
    expect(parseCookies('a=1; b=2')).toEqual({ a: '1', b: '2' });
  });

  it('returns an empty object for a null header', () => {
    expect(parseCookies(null)).toEqual({});
  });

  it('tolerates malformed percent-encoding without throwing', () => {
    expect(parseCookies('a=%E0%A4%A; b=2; c=hello%20world')).toEqual({
      a: '%E0%A4%A', b: '2', c: 'hello world',
    });
  });

  it('makeAuthCookie sets HttpOnly, SameSite=Lax, Secure, and a 7-day Max-Age', () => {
    const cookie = makeAuthCookie('token123');
    expect(cookie).toContain('auth-token=token123');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain(`Max-Age=${60 * 60 * 24 * 7}`);
  });

  it('clearAuthCookie expires the cookie immediately', () => {
    expect(clearAuthCookie()).toContain('Max-Age=0');
  });
});

describe('isAllowedEmail', () => {
  it('allows an exact configured email', () => {
    expect(isAllowedEmail('sam@example.com', 'sam@example.com')).toBe(true);
  });

  it('normalizes whitespace and case on both the email and configured entries', () => {
    expect(isAllowedEmail('  Sam@Example.Com  ', ' OTHER@example.com , SAM@EXAMPLE.COM ')).toBe(true);
  });

  it('allows any of multiple configured emails', () => {
    expect(isAllowedEmail('owner@example.com', 'sam@example.com, owner@example.com')).toBe(true);
  });

  it('rejects same-domain addresses that are not listed', () => {
    expect(isAllowedEmail('other@example.com', 'sam@example.com')).toBe(false);
  });

  it('rejects domain strings and substring matches', () => {
    for (const configured of ['example.com', '@example.com', 'sam@example.com.evil.com', 'not-sam@example.com']) {
      expect(isAllowedEmail('sam@example.com', configured)).toBe(false);
    }
  });

  it('fails closed on missing or empty config', () => {
    for (const configured of [undefined, '', '   ', ' , , ']) {
      expect(isAllowedEmail('sam@example.com', configured)).toBe(false);
    }
  });
});

import { getGoogleAuthUrl, exchangeGoogleCode } from '../src/utils/auth';
import { vi, afterEach } from 'vitest';

describe('getGoogleAuthUrl', () => {
  it('builds a Google OAuth consent URL with the given params', () => {
    const url = new URL(getGoogleAuthUrl(
      'client-id', 'https://todo.example.com/api/auth/callback', 'state-123',
    ));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('client-id');
    expect(url.searchParams.get('redirect_uri')).toBe('https://todo.example.com/api/auth/callback');
    expect(url.searchParams.get('state')).toBe('state-123');
    expect(url.searchParams.get('scope')).toBe('openid email profile');
    expect(url.searchParams.get('hd')).toBeNull();
  });
});

describe('exchangeGoogleCode', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exchanges a code for the user profile on success', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ email: 'sam@example.com', name: 'Sam', verified_email: true }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const profile = await exchangeGoogleCode('code', 'id', 'secret', 'https://todo.example.com/api/auth/callback');
    expect(profile).toEqual({ email: 'sam@example.com', name: 'Sam' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns null when the userinfo email is not verified', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ email: 'sam@example.com', name: 'Sam', verified_email: false }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const profile = await exchangeGoogleCode('code', 'id', 'secret', 'https://todo.example.com/api/auth/callback');
    expect(profile).toBeNull();
  });

  it('returns null when the token exchange fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('bad request', { status: 400 })));
    const profile = await exchangeGoogleCode('code', 'id', 'secret', 'https://todo.example.com/api/auth/callback');
    expect(profile).toBeNull();
  });

  it('returns null when the userinfo request fails', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 }))
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    const profile = await exchangeGoogleCode('code', 'id', 'secret', 'https://todo.example.com/api/auth/callback');
    expect(profile).toBeNull();
  });
});

import { getGitHubAuthUrl, exchangeGitHubCode, getMicrosoftAuthUrl, exchangeMicrosoftCode } from '../src/utils/auth';

describe('getGitHubAuthUrl', () => {
  it('builds a GitHub OAuth consent URL requesting the user:email scope', () => {
    const url = new URL(getGitHubAuthUrl(
      'client-id', 'https://todo.example.com/api/auth/callback/github', 'state-123',
    ));
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('client-id');
    expect(url.searchParams.get('redirect_uri')).toBe('https://todo.example.com/api/auth/callback/github');
    expect(url.searchParams.get('state')).toBe('state-123');
    expect(url.searchParams.get('scope')).toBe('read:user user:email');
  });
});

describe('exchangeGitHubCode', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('picks the primary, verified email from /user/emails', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'Sam' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { email: 'sam-secondary@example.com', primary: false, verified: true },
        { email: 'sam-unverified@example.com', primary: true, verified: false },
        { email: 'sam@example.com', primary: true, verified: true },
      ]), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const profile = await exchangeGitHubCode('code', 'id', 'secret', 'https://todo.example.com/api/auth/callback/github');
    expect(profile).toEqual({ email: 'sam@example.com', name: 'Sam' });
  });

  it('returns null when no email is both primary and verified', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'Sam' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { email: 'sam@example.com', primary: true, verified: false },
      ]), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const profile = await exchangeGitHubCode('code', 'id', 'secret', 'https://todo.example.com/api/auth/callback/github');
    expect(profile).toBeNull();
  });

  it('returns null when the token exchange fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('bad request', { status: 400 })));
    const profile = await exchangeGitHubCode('code', 'id', 'secret', 'https://todo.example.com/api/auth/callback/github');
    expect(profile).toBeNull();
  });
});

describe('getMicrosoftAuthUrl', () => {
  it('builds a Microsoft OAuth consent URL scoped to the given tenant', () => {
    const url = new URL(getMicrosoftAuthUrl(
      'client-id', 'https://todo.example.com/api/auth/callback/microsoft', 'state-123', 'common',
    ));
    expect(url.origin + url.pathname).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
    expect(url.searchParams.get('client_id')).toBe('client-id');
    expect(url.searchParams.get('redirect_uri')).toBe('https://todo.example.com/api/auth/callback/microsoft');
    expect(url.searchParams.get('state')).toBe('state-123');
    expect(url.searchParams.get('scope')).toBe('openid email profile User.Read');
  });

  it('URL-encodes the tenant into the path so it cannot inject an extra path segment', () => {
    const url = getMicrosoftAuthUrl(
      'client-id', 'https://todo.example.com/api/auth/callback/microsoft', 'state-123', 'weird/tenant?x=1',
    );
    expect(url).toContain('/weird%2Ftenant%3Fx%3D1/oauth2/v2.0/authorize');
  });
});

describe('exchangeMicrosoftCode', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exchanges a code for the user profile using mail', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        mail: 'sam@example.com', userPrincipalName: 'sam_example.com#EXT#@samtenant.onmicrosoft.com', displayName: 'Sam',
      }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const profile = await exchangeMicrosoftCode(
      'code', 'id', 'secret', 'https://todo.example.com/api/auth/callback/microsoft', 'common',
    );
    expect(profile).toEqual({ email: 'sam@example.com', name: 'Sam' });
  });

  it('falls back to userPrincipalName when mail is null', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        mail: null, userPrincipalName: 'sam@example.com', displayName: 'Sam',
      }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const profile = await exchangeMicrosoftCode(
      'code', 'id', 'secret', 'https://todo.example.com/api/auth/callback/microsoft', 'common',
    );
    expect(profile?.email).toBe('sam@example.com');
  });

  it('returns null when the token exchange fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('bad request', { status: 400 })));
    const profile = await exchangeMicrosoftCode(
      'code', 'id', 'secret', 'https://todo.example.com/api/auth/callback/microsoft', 'common',
    );
    expect(profile).toBeNull();
  });
});

describe('checkOAuthState', () => {
  const makeRequest = (query: string, cookie: string | null) => new Request(`https://todo.example.com/api/auth/callback${query}`, {
    headers: cookie ? { cookie } : {},
  });

  it('returns the code when state matches the cookie', () => {
    const req = makeRequest('?code=abc&state=xyz', 'oauth-state-github=xyz');
    expect(checkOAuthState(req, 'github')).toEqual({ code: 'abc' });
  });

  it('returns null when the state does not match the cookie', () => {
    const req = makeRequest('?code=abc&state=xyz', 'oauth-state-github=different');
    expect(checkOAuthState(req, 'github')).toBeNull();
  });

  it('returns null when code or state is missing', () => {
    expect(checkOAuthState(makeRequest('?state=xyz', 'oauth-state-github=xyz'), 'github')).toBeNull();
    expect(checkOAuthState(makeRequest('?code=abc', null), 'github')).toBeNull();
  });

  it('rejects a state from another provider (T11)', () => {
    const req = makeRequest('?code=abc&state=xyz', 'oauth-state-microsoft=xyz');
    expect(checkOAuthState(req, 'github')).toBeNull();
    expect(checkOAuthState(req, 'microsoft')).toEqual({ code: 'abc' });
  });

  it('uses distinct provider-specific cookie names and clears them', () => {
    expect(oauthStateCookieName('github')).toBe('oauth-state-github');
    expect(makeOAuthStateCookie('github', 's')).toContain('oauth-state-github=s');
    expect(clearOAuthStateCookie('github')).toContain('oauth-state-github=;');
    expect(clearOAuthStateCookie('github')).toContain('Max-Age=0');
  });
});

describe('origin validation', () => {
  it('accepts only the exact same origin', () => {
    expect(isAllowedOrigin(new Request('https://todo.example.com/api/auth/signout', {
      headers: { origin: 'https://todo.example.com' },
    }))).toBe(true);
    for (const origin of ['https://evil.example', 'https://todo.example.com.evil.example', 'null']) {
      expect(isAllowedOrigin(new Request('https://todo.example.com/api/auth/signout', {
        headers: { origin },
      }))).toBe(false);
    }
    expect(isAllowedOrigin(new Request('https://todo.example.com/api/auth/signout'))).toBe(false);
  });

  it('requires an explicit same-origin signal for action POSTs', () => {
    const req = (headers: Record<string, string>) => new Request('https://todo.example.com/_actions/x', {
      method: 'POST', headers,
    });
    expect(hasValidOrigin(req({ origin: 'https://todo.example.com' }))).toBe(true);
    expect(hasValidOrigin(req({ 'sec-fetch-site': 'same-origin' }))).toBe(true);
    expect(hasValidOrigin(req({}))).toBe(false);
    expect(hasValidOrigin(req({ 'sec-fetch-site': 'none' }))).toBe(false);
    expect(hasValidOrigin(req({ 'sec-fetch-site': 'same-site' }))).toBe(false);
    expect(hasValidOrigin(req({ origin: 'https://todo.example.com', 'sec-fetch-site': 'cross-site' }))).toBe(false);
  });
});

describe('completeOAuthLogin', () => {
  it('rejects a profile outside the exact allowlist without provisioning a user', async () => {
    const res = await completeOAuthLogin(
      env.DB, 'a'.repeat(32), 'sam@example.com', 'https://todo.example.com', { email: 'other@example.com', name: 'Sam' },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('https://todo.example.com/auth/error?reason=domain');
  });

  it('fails closed when the allowlist is missing', async () => {
    const res = await completeOAuthLogin(
      env.DB, 'a'.repeat(32), undefined, 'https://todo.example.com', { email: 'sam@example.com', name: 'Sam' },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('https://todo.example.com/auth/error?reason=domain');
  });

  it('provisions the user and returns a signed-in redirect with an auth cookie', async () => {
    const res = await completeOAuthLogin(
      env.DB, 'a'.repeat(32), ' Sam@Example.com , multiprovider@example.com ', 'https://todo.example.com',
      { email: 'multiprovider@example.com', name: 'Sam' },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('https://todo.example.com/app/today');
    const cookie = res.headers.get('Set-Cookie');
    expect(cookie).toContain('auth-token=');
    expect(cookie).toContain('HttpOnly');

    const token = cookie!.match(/auth-token=([^;]+)/)![1];
    const payload = await verifyJWT(token, 'a'.repeat(32));
    expect(payload?.email).toBe('multiprovider@example.com');
    expect(payload?.sv).toBe(1);
  });

  it('clears the provider state cookie on success and on domain rejection', async () => {
    const ok = await completeOAuthLogin(
      env.DB, 'a'.repeat(32), 'sam@example.com', 'https://todo.example.com',
      { email: 'sam@example.com', name: 'Sam' }, null, 'github',
    );
    expect(ok.headers.getSetCookie().some((c) => c.includes('oauth-state-github=;') && c.includes('Max-Age=0'))).toBe(true);
    const denied = await completeOAuthLogin(
      env.DB, 'a'.repeat(32), 'sam@example.com', 'https://todo.example.com',
      { email: 'other@example.com', name: 'Other' }, null, 'github',
    );
    expect(denied.headers.get('Set-Cookie')).toContain('oauth-state-github=;');
  });
});

describe('session revocation and allowlist enforcement', () => {
  async function issueSession(email = 'session@example.com') {
    const user = await provisionUser(env.DB, email, null);
    const token = await signJWT({ sub: String(user.id), email: user.email, sv: user.session_version }, env.JWT_SECRET);
    return { user, token, request: new Request('https://todo.example.com/app/today', { headers: { cookie: makeAuthCookie(token) } }) };
  }

  it('accepts a token matching the current session_version and allowlist', async () => {
    const { request } = await issueSession();
    expect(await getValidSession(request, env.DB, env.JWT_SECRET, ALLOWED)).not.toBeNull();
  });

  it('accepts a token signed with JWT_SECRET_PREVIOUS during rotation', async () => {
    const { request } = await issueSession();
    expect(await getValidSession(request, env.DB, 'b'.repeat(32), ALLOWED, env.JWT_SECRET)).not.toBeNull();
  });

  it('rejects a legacy token without sv and tokens with a mismatched version', async () => {
    const { user, token } = await issueSession();
    const legacy = makeAuthCookie(await signJWT({ sub: String(user.id), email: user.email }, env.JWT_SECRET));
    const stale = makeAuthCookie(await signJWT({ sub: String(user.id), email: user.email, sv: (user.session_version ?? 1) + 1 }, env.JWT_SECRET));
    for (const cookie of [legacy, stale]) {
      const request = new Request('https://todo.example.com/app/today', { headers: { cookie } });
      expect(await getValidSession(request, env.DB, env.JWT_SECRET, ALLOWED)).toBeNull();
    }
    expect(token).toBeTruthy();
  });

  it('rejects a session when the user is removed from ALLOWED_EMAILS (T9)', async () => {
    const { request } = await issueSession();
    expect(await getValidSession(request, env.DB, env.JWT_SECRET, 'other@example.com')).toBeNull();
    expect(await getValidSession(request, env.DB, env.JWT_SECRET, undefined)).toBeNull();
  });

  it('invalidates a replayed token after POST /api/auth/signout (T8)', async () => {
    const { request, token, user } = await issueSession();
    const res = await (signout as any)({
      url: new URL('https://todo.example.com/api/auth/signout'),
      request: new Request('https://todo.example.com/api/auth/signout', {
        method: 'POST',
        headers: { cookie: makeAuthCookie(token), origin: 'https://todo.example.com' },
      }),
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('Set-Cookie')).toContain('Max-Age=0');
    const updated = await env.DB.prepare('SELECT session_version FROM users WHERE id = ?')
      .bind(user.id).first<{ session_version: number }>();
    expect(updated?.session_version).toBe(user.session_version + 1);
    expect(await getValidSession(request, env.DB, env.JWT_SECRET, ALLOWED)).toBeNull();
  });

  it('rejects cross-origin signout without incrementing session_version', async () => {
    const { request, user } = await issueSession();
    const res = await (signout as any)({
      url: new URL('https://todo.example.com/api/auth/signout'),
      request: new Request('https://todo.example.com/api/auth/signout', {
        method: 'POST',
        headers: { origin: 'https://evil.example' },
      }),
    });
    expect(res.status).toBe(403);
    expect(await getValidSession(request, env.DB, env.JWT_SECRET, ALLOWED)).not.toBeNull();
    const unchanged = await env.DB.prepare('SELECT session_version FROM users WHERE id = ?')
      .bind(user.id).first<{ session_version: number }>();
    expect(unchanged?.session_version).toBe(user.session_version);
  });
});

describe('microsoftTenant', () => {
  it('only enables a specific tenant', () => {
    for (const t of [undefined, '', 'common', 'Organizations', 'consumers']) expect(microsoftTenant('id', t)).toBeNull();
    expect(microsoftTenant(undefined, 'my-tenant')).toBeNull();
    expect(microsoftTenant('id', 'my-tenant')).toBe('my-tenant');
  });
});
