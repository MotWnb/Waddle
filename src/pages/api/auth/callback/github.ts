import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { exchangeGitHubCode, checkOAuthState, completeOAuthLogin, clearOAuthStateCookie } from '../../../../utils/auth';

export const GET: APIRoute = async ({ request }) => {
  const url = new URL(request.url);
  if (!env.AUTH_GITHUB_ID) {
    return new Response('GitHub sign-in is not configured', { status: 404, headers: { 'Set-Cookie': clearOAuthStateCookie('github') } });
  }
  const checked = checkOAuthState(request, 'github');
  if (!checked) return new Response(null, { status: 302, headers: { Location: `${url.origin}/auth/error?reason=state`, 'Set-Cookie': clearOAuthStateCookie('github') } });

  const redirectUri = `${url.origin}/api/auth/callback/github`;
  const profile = await exchangeGitHubCode(checked.code, env.AUTH_GITHUB_ID, env.AUTH_GITHUB_SECRET, redirectUri);
  if (!profile) {
    return new Response(null, { status: 302, headers: { Location: `${url.origin}/auth/error?reason=exchange`, 'Set-Cookie': clearOAuthStateCookie('github') } });
  }

  return completeOAuthLogin(env.DB, env.JWT_SECRET, env.ALLOWED_EMAILS, url.origin, profile, request.headers.get('cookie'), 'github');
};
