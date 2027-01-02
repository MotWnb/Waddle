import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET as getGoogleAuth } from '../src/pages/api/auth/google';
import { GET as getGitHubAuth } from '../src/pages/api/auth/github';
import { GET as googleCallback } from '../src/pages/api/auth/callback';
import { GET as githubCallback } from '../src/pages/api/auth/callback/github';

describe('auth initiation routes', () => {
  it('returns 404 for Google when Google OAuth is not configured', async () => {
    const response = await (getGoogleAuth as any)({
      request: new Request('https://todo.test/api/auth/google'),
    });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Google sign-in is not configured');
  });

  it('redirects to GitHub when GitHub OAuth is configured', async () => {
    const response = await (getGitHubAuth as any)({
      request: new Request('https://todo.test/api/auth/github'),
    });
    expect(response.status).toBe(302);
    const location = response.headers.get('Location');
    expect(location).toContain('https://github.com/login/oauth/authorize');
    expect(new URL(location!).searchParams.get('client_id')).toBe('test-github-client-id');
    expect(response.headers.get('Set-Cookie')).toContain('oauth-state-github=');
  });
});

describe('OAuth callback hardening', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('guards the Google callback when Google OAuth is not configured', async () => {
    const response = await (googleCallback as any)({
      request: new Request('https://todo.test/api/auth/callback?code=c&state=s', {
        headers: { cookie: 'oauth-state-google=s' },
      }),
    });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Google sign-in is not configured');
  });

  it('clears the provider state cookie when GitHub callback state is missing (T11)', async () => {
    const response = await (githubCallback as any)({
      request: new Request('https://todo.test/api/auth/callback/github?code=c&state=s'),
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://todo.test/auth/error?reason=state');
    expect(response.headers.getSetCookie().some((c) => c.includes('oauth-state-github=;') && c.includes('Max-Age=0'))).toBe(true);
  });

  it('rejects a Microsoft state on the GitHub callback and clears the GitHub state cookie (T11)', async () => {
    const response = await (githubCallback as any)({
      request: new Request('https://todo.test/api/auth/callback/github?code=c&state=s', {
        headers: { cookie: 'oauth-state-microsoft=s' },
      }),
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://todo.test/auth/error?reason=state');
    expect(response.headers.getSetCookie().some((c) => c.includes('oauth-state-github=;'))).toBe(true);
  });

  it('clears the state cookie when the GitHub code exchange fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('bad request', { status: 400 })));
    const response = await (githubCallback as any)({
      request: new Request('https://todo.test/api/auth/callback/github?code=c&state=s', {
        headers: { cookie: 'oauth-state-github=s' },
      }),
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://todo.test/auth/error?reason=exchange');
    expect(response.headers.getSetCookie().some((c) => c.includes('oauth-state-github=;'))).toBe(true);
  });

  it('clears the state cookie on success and a replay without the cookie is rejected (T11)', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ name: 'Back' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { email: 'back@example.com', primary: true, verified: true },
      ]), { status: 200 })));
    const response = await (githubCallback as any)({
      request: new Request('https://todo.test/api/auth/callback/github?code=c&state=s', {
        headers: { cookie: 'oauth-state-github=s' },
      }),
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://todo.test/app/today');
    const cookies = response.headers.getSetCookie();
    expect(cookies.some((c) => c.includes('auth-token='))).toBe(true);
    expect(cookies.some((c) => c.includes('oauth-state-github=;') && c.includes('Max-Age=0'))).toBe(true);

    const replay = await (githubCallback as any)({
      request: new Request('https://todo.test/api/auth/callback/github?code=c&state=s'),
    });
    expect(replay.status).toBe(302);
    expect(replay.headers.get('Location')).toBe('https://todo.test/auth/error?reason=state');
  });
});
