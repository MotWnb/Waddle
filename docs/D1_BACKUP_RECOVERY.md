# D1 Backup and Recovery (Cloudflare Free Plan)

## Scope

This runbook covers the five application tables in the Waddle D1 database:
`users`, `projects`, `sections`, `tasks`, and `push_subscriptions`.
Migrations are tracked separately in `d1_migrations` and shipped in `migrations/`.
Migration `0009_add_user_session_version.sql` adds
`users.session_version INTEGER NOT NULL DEFAULT 1` for per-user session
revocation; pre-0009 dumps omit this column and its migration row.
Browser sessions are signed JWT cookies (`JWT_SECRET`); MCP OAuth sessions live in `OAUTH_KV`, and push-notification delivery/retry state lives in `NOTIFICATION_STATE`.
Restoring D1 does **not** restore KV, JWT secrets, or GitHub OAuth credentials.

All commands use Wrangler CLI and never embed secrets in shell arguments.

## Production bindings and token separation

- `NOTIFICATION_STATE`: dedicated KV namespace bound as `NOTIFICATION_STATE` in `wrangler.toml`. One namespace per deployment; never share it with `OAUTH_KV` or another Worker. Example name: `waddle-stage0-notification-state` (example ID `00000000000000000000000000000002` in `wrangler.example.toml`; replace with your own ID).
- When `NOTIFICATION_STATE` is absent, the notification sweep fails closed: it logs `state_unavailable`, increments the failed metric, and leaves `tasks.notified_at` untouched. Bind the KV namespace **before** deploying the retry-safe notification sweep or enabling push cron delivery.
- `UPTIME_PING_TOKEN`: dedicated low-privilege token for `DASH_UPTIME_URL` cron pings. Keep it distinct from `DASH_TOKEN` so an uptime endpoint cannot read or mutate `/api/today` tasks. Only set `DASH_UPTIME_URL` together with `UPTIME_PING_TOKEN`.
- `DASH_TOKEN` + `DASH_USER_TOKEN`: `/api/today` requires `Authorization: Bearer <DASH_TOKEN>` **and** `X-Dash-User-Token: <email>:<userToken>`. `DASH_USER_TOKEN` is a comma-separated list of `<email>:<userToken>` bindings, unique per email, and each bound email must also be in `ALLOWED_EMAILS`. The caller cannot override identity with a query/body `email` parameter. Missing or empty `DASH_TOKEN`, `DASH_USER_TOKEN`, or `ALLOWED_EMAILS` fails closed. Keep `DASH_TOKEN` distinct from every `<userToken>` and from `UPTIME_PING_TOKEN`.

### Rotate `DASH_USER_TOKEN` (per user)

1. Generate a fresh random token (`openssl rand -hex 32`) for the single user and replace only that user's `<email>:<userToken>` entry in `DASH_USER_TOKEN`; keep all other entries unchanged.
2. Push the updated secret: `npx wrangler secret put DASH_USER_TOKEN`.
3. Update that dashboard client's `X-Dash-User-Token` header; old headers now fail with 401/403 and cannot read or mutate tasks.
4. Verify `/api/today` with the new header and verify a second user's old header still works. If rotating `DASH_TOKEN`, update every dashboard client; `DASH_UPTIME_URL` uses `UPTIME_PING_TOKEN` instead and is unaffected.

## Backup (remote production)

1. Confirm the target database name matches `wrangler.toml` (`database_name`).
2. Export a full D1-compatible SQL dump:

   ```bash
   node scripts/d1-backup.mjs export \
     --database <production-database-name> \
     --config wrangler.toml \
     --remote \
     --output backups/waddle-<YYYYMMDD-HHMMSS>.sql
   ```

3. Store the dump outside the Git repository with restricted permissions. It contains
   user email addresses, task contents, and Web Push subscription material.
4. Verify the dump has the `PRAGMA defer_foreign_keys=TRUE;` header and all five
   `CREATE TABLE` statements. The utility validates this automatically. Dumps
   created on migration 0009 or later include `users.session_version` and the
   `0009_add_user_session_version.sql` row in `d1_migrations`.

## Restore verification (disposable local D1)

The automated round-trip test uses a fresh isolated directory under `.d1-backup/`
and the disposable local database name `waddle-stage1-restore-test`. It does not
touch the production remote database or existing Cloudflare resources.

```bash
npm run db:backup:roundtrip
```

The command seeds a sample user, two projects, a section, parent/child tasks with
recurrence and notification fields, two distinct `users.session_version` values,
and a push subscription; exports via
`wrangler d1 export`; drops and recreates the tables in a separate disposable
local D1; applies the dump with `wrangler d1 execute --file`; and compares JSON
row snapshots for all five tables.

### Restoring pre-0009 dumps into 0009 schema

Local restores automatically detect a missing `users.session_version` column or
missing `0009_add_user_session_version.sql` migration row, and apply outstanding
schema upgrades after loading the dump. The upgrade adds the column with
`DEFAULT 1` and records the migration row. Existing users receive
`session_version = 1` by the column default, so their current JWT cookies are
revoked once and must sign in again.

For a remote restore of a pre-0009 dump, the restore script applies the same
0009 upgrade automatically; verify `users.session_version` and the
`0009_add_user_session_version.sql` row in `d1_migrations` before deploying
auth-hardened code.

## Restore procedure (remote target: explicit approval required)

Restoring over a remote database is destructive. Ensure you have a fresh backup
and explicit approval before proceeding.

1. Create or identify a disposable remote D1 database for a dry run (for example,
   `waddle-stage1-restore-test`) and put its `database_id` in a separate ignored config.
2. Apply migrations to the disposable database:

   ```bash
   npx wrangler d1 migrations apply DB --remote -c <disposable-config.toml>
   ```

3. Restore the dump into the disposable database:

   ```bash
   node scripts/d1-backup.mjs restore \
     --dump backups/waddle-<YYYYMMDD-HHMMSS>.sql \
     --database <disposable-database-name> \
     --config <disposable-config.toml> \
     --remote
   ```

   The restore script clears existing application rows and migration state in a
   single cleanup file before applying the full dump; do not run it against a
   database you intend to keep untouched.

4. Verify row counts and representative records with `wrangler d1 execute --remote`.
5. Only after a successful dry run, point the deployment's `wrangler.toml` to the
   verified database, redeploy the Worker, and re-test `/health`, login, and MCP.

## Recovery checklist

- [ ] Confirm the failure scope (D1 data, Worker deployment, KV, or secrets).
- [ ] Export a current dump before any destructive action.
- [ ] Rehearse restore on a disposable local or remote D1 database.
- [ ] Verify row counts and relational integrity (parent/child tasks, projects).
- [ ] Confirm `wrangler.toml` points to the intended D1 and KV resources.
- [ ] Redeploy and verify `/health`, GitHub sign-in, D1 reads/writes, and MCP.
- [ ] Record the incident, dump timestamp, and restored database ID without secrets.

## KV backup and rebuild

KV namespaces are not covered by `scripts/d1-backup.mjs` dumps. Back up or rebuild each namespace separately:

- `OAUTH_KV` (if enabled): holds MCP OAuth client grants/tokens. Export keys and values with `wrangler kv key list` / `wrangler kv key get` or `wrangler kv bulk get` into a restricted file outside Git; treat values as bearer credentials. Rebuild by re-running MCP OAuth consent, or re-import via `wrangler kv bulk put`. Revoking all MCP grants is as simple as deleting the keys in this namespace (or pointing `OAUTH_KV` to a fresh empty namespace).
- `NOTIFICATION_STATE`: holds short-lived `delivery:<taskId>:<endpoint>` retry/backoff state. It is rebuildable; the safest recovery is to point `NOTIFICATION_STATE` to a **new empty namespace** and redeploy. Existing `tasks.notified_at` values still prevent duplicate reminders for already-notified tasks; re-creating delivery state only affects in-flight/retryable deliveries. Do not share a namespace with another deployment.
- After any KV ID change, update `wrangler.toml` and redeploy, then verify cron logs no longer emit `state_unavailable` and `/health`, GitHub sign-in, and MCP still work.

## Secret rotation and containment

All secrets are set with `npx wrangler secret put <NAME>` from a local ignored file; never paste values into Git, chat, TODO/PROGRESS files, screenshots, or logs. After each rotation, redeploy/restart consumers as required and verify `/health`, GitHub sign-in, D1 reads/writes, and MCP.

| Secret / config | Rotation procedure | Impact |
|---|---|---|
| `JWT_SECRET` | Generate a new 32+ byte random value and `wrangler secret put JWT_SECRET`. | Global: invalidates all signed browser JWT sessions (7-day TTL) and MCP OAuth consent cookies at once. Announce a short sign-out window. |
| `DASH_TOKEN` | Generate a new token, update `DASH_TOKEN`, and update every `/api/today` dashboard client. | Rejects old dashboard Bearer tokens. Keep distinct from `UPTIME_PING_TOKEN` and all `DASH_USER_TOKEN` entries. |
| `UPTIME_PING_TOKEN` | Generate a new token, update `UPTIME_PING_TOKEN`, and update the `DASH_UPTIME_URL` endpoint's expected header. | Only affects 15-minute uptime pings; does not grant `/api/today` access. |
| `DASH_USER_TOKEN` | Replace only the affected `<email>:<userToken>` entry and `wrangler secret put DASH_USER_TOKEN`; see per-user steps above. | Revokes that dashboard user's access without affecting other users. |
| `MCP_TOKEN` | Generate a new token, `wrangler secret put MCP_TOKEN`, and update MCP client `Authorization` headers. | Old static MCP bearer tokens fail immediately. `MCP_USER_EMAIL` must still be an existing, allowlisted user. |
| `AUTH_GITHUB_SECRET` | Generate a new client secret in the GitHub OAuth App, then `wrangler secret put AUTH_GITHUB_SECRET`. `AUTH_GITHUB_ID` can stay the same. | Invalidates in-flight GitHub OAuth code exchanges using the old secret; existing browser JWT sessions remain until `JWT_SECRET` rotation or expiry. |
| `VAPID_PRIVATE_KEY` | Generate a new VAPID keypair with the command in `.env.example`; set `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` together, keeping `VAPID_SUBJECT` unchanged. | Existing browser push subscriptions are bound to the old public key; clients must unsubscribe and re-subscribe. A temporary notification gap is expected. |

### `ALLOWED_EMAILS` containment and removal

`ALLOWED_EMAILS` is a comma-separated exact email allowlist enforced at each OAuth callback and re-checked on authenticated requests; missing or empty fails closed. To remove or contain an account:

1. Remove the address from `ALLOWED_EMAILS` and `wrangler secret put ALLOWED_EMAILS`.
2. Revoke remaining live access: increment `users.session_version` for the affected user (or rotate `JWT_SECRET` to invalidate all sessions), remove/replace that user's `<email>:<userToken>` entry from `DASH_USER_TOKEN`, and remove/revoke MCP grants for that user from `OAUTH_KV` or rotate `MCP_TOKEN` / `MCP_USER_EMAIL`.
3. Removing the email from `ALLOWED_EMAILS` blocks existing browser/MCP sessions immediately on their next authenticated request; incrementing `session_version` invalidates those sessions at the database level as well.
4. Verify sign-in succeeds for remaining allowlisted emails and fails with `/auth/error?reason=domain` for the removed address.

### GitHub OAuth callback changes

Redirect URIs are derived from the request origin (`${origin}/api/auth/callback/github`). Before moving `waddle.652476.xyz` to another custom domain (or enabling a new origin), update the GitHub OAuth App in GitHub → Settings → Developer settings → OAuth Apps:

1. Set Homepage URL to the new `https://<your-domain>` and add the new Authorization callback URL `https://<your-domain>/api/auth/callback/github` (keep existing URLs until traffic is fully switched).
2. For local development, add `http://localhost:4321/api/auth/callback/github` if needed.
3. Deploy/redeploy the Worker on the new origin, then verify `/api/auth/github` returns a 302 whose `redirect_uri` exactly matches the registered callback, and complete a browser sign-in with an `ALLOWED_EMAILS` address.

## Free Plan operational limits

- Workers Free SSR CPU limit is **10 ms** per request. Observed unauthenticated routes (`/health`, `/login`, `/api/auth/github`, `/api/mcp`, OAuth metadata) used 1–4 ms CPU; authenticated SSR/D1 flows and the notification sweep must still be measured under representative load.
- D1 row reads, writes, and storage quotas are shared account-wide across all D1 databases. Full remote exports consume row reads; keep backups periodic and retain a small rolling set.
- KV reads/writes and storage are shared account-wide. The 5-minute notification sweep performs per-row `delivery:` KV get/put plus D1 updates; with `LIMIT 100` per tick, worst case is roughly 100 KV reads/writes per cron invocation. Watch for sustained `state_unavailable`, `delivery_commit_failed`, or high `failed` counts in structured JSON logs (no dedicated alert exists yet).
- Free Plan includes one `*/5 * * * *` Cron Trigger on the deployed Worker; the 15-minute uptime ping borrows this trigger, so avoid adding extra cron schedules.
- Run large exports/restores via Wrangler CLI, not inside Worker requests. A `wrangler d1 execute --file` restore may execute multiple statements in one call; very large dumps may need splitting or a quiet window. D1 migrations are append-only and must not be reordered; restoring a pre-0009 dump into a newer Worker requires applying `0009_add_user_session_version.sql` after the dump. The restore script applies this additive upgrade automatically in both local and remote modes; otherwise reconcile `d1_migrations` and apply missing migrations in order.
- Secrets (`JWT_SECRET`, `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`, `ALLOWED_EMAILS`) must be re-provisioned with `wrangler secret put` when recreating the Worker; they are never included in SQL dumps.
- Backup SQL dumps contain email addresses, task contents, and Web Push keys; store them outside Git with restricted permissions.
