import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { clearAuthCookie, getValidSession, isAllowedOrigin } from '../../../utils/auth';

export const POST: APIRoute = async ({ url, request }) => {
  if (!isAllowedOrigin(request)) {
    return new Response('Forbidden', { status: 403 });
  }
  const session = await getValidSession(
    request, env.DB, env.JWT_SECRET, env.ALLOWED_EMAILS, env.JWT_SECRET_PREVIOUS,
  );
  if (session) {
    await env.DB.prepare('UPDATE users SET session_version = session_version + 1 WHERE id = ?')
      .bind(session.id).run();
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${url.origin}/login`,
      'Set-Cookie': clearAuthCookie(),
    },
  });
};
