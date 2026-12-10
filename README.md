# All-on-Supabase `mcp-use` Server (MCP Apps Views + OAuth 2.1 + Consent UI)

Full-stack **Model Context Protocol (MCP)** server with interactive **MCP Apps (`mcp-use` views)**, **Supabase Auth OAuth 2.1 + Dynamic Client Registration**, **self-hosted HTML Sign-In & Consent UI**, and **Postgres Row Level Security (RLS)** — deployed **100% on Supabase** via **Supabase Compute** (no external hosting, no custom domain required).

The same example built with [Skybridge](https://github.com/alpic-ai/skybridge) lives in [`skybridge/`](./skybridge/README.md).

## Endpoints (Once Deployed)

Replace `<project-ref>` with your Supabase project reference:

| Endpoint | URL |
| --- | --- |
| **MCP Endpoint (connect your MCP client here)** | `https://<project-ref>.supabase.co/compute/v1/mcp` |
| **OAuth Protected Resource Metadata (RFC 9728)** | `https://<project-ref>.supabase.co/compute/v1/mcp/.well-known/oauth-protected-resource` |
| **OAuth Authorization Server Metadata (RFC 8414)** | `https://<project-ref>.supabase.co/auth/v1/.well-known/oauth-authorization-server` |
| **Self-Hosted OAuth Consent UI** | `https://<project-ref>.supabase.co/compute/v1/mcp/auth/consent` |
| **Health Check** | `https://<project-ref>.supabase.co/compute/v1/mcp/health` |

## Architecture & Supabase Compute Notes

1. **`text/html; charset=utf-8` works natively on Compute (no custom domain needed):** Unlike Edge Functions (which rewrite `text/html` to `text/plain` on `*.supabase.co`), Compute serves the OAuth sign-in and consent screens directly as `text/html; charset=utf-8`.
2. **Gateway path stripping + `mcp-use` OAuth subpath bridge:** Compute exposes public services at `/compute/v1/<name>` and strips that prefix before forwarding to the container, while origin-root `/.well-known/oauth-protected-resource/...` hits Supabase's API gateway (`401 UNAUTHORIZED_MISSING_API_KEY`). `supabase/compute/mcp/start.mjs` bridges both cleanly:
   - Restores `/compute/v1/mcp` on forwarded requests so `MCPServer({ basePath: "/compute/v1/mcp" })` matches `oauth.resource` (RFC 8707) natively.
   - Maps `/compute/v1/mcp/.well-known/oauth-protected-resource` to `mcp-use`'s built-in RFC 9728 handler and rewrites `WWW-Authenticate` `resource_metadata` to that reachable Compute subpath URL.
   - Scopes consent UI browser `fetch` paths and `HttpOnly; Secure` session cookies to `/compute/v1/mcp/auth`.
3. **Self-contained MCP Apps views (`mcp-use build --inline`):** `views/notes-board/view.tsx` is compiled and inlined inside the Docker build (`public.ecr.aws/docker/library/node:22-slim`) so `resources/read` serves a single-file `text/html;profile=mcp-app` bundle with zero external view script fetches.
4. **Zero manual secrets needed:** Compute auto-injects `PORT`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEYS`, `SUPABASE_JWKS`, and `SUPABASE_DB_URL`. All tool queries use the caller's verified OAuth access token with the project publishable key so Postgres RLS enforces per-user isolation on `public.notes`.
5. **Tool naming convention:** Tools with an attached UI view use the `show_*` prefix (`show_notes`), while headless agent tools (`search-notes`, `get-note`, `create-note`, `update-note`, `toggle-pin-note`, `delete-note`, `list-tags`, `get-user-info`) manage notes directly without rendering UI.

## Quick Start

### Prerequisites

- A Supabase project with **Supabase Compute** enabled (Private Alpha, `us-west-2`)
- **Supabase CLI** `v2.120.0+` logged in (`supabase login`)

### 1. Update `supabase/config.toml`

Replace `<project-ref>` in `supabase/config.toml` under `[auth]`:

```toml
[auth]
site_url = "https://<project-ref>.supabase.co"
additional_redirect_urls = [
  "https://<project-ref>.supabase.co/compute/v1/mcp/auth/consent",
  "http://localhost:3000/auth/consent",
]
enable_anonymous_sign_ins = true

[auth.oauth_server]
enabled = true
authorization_url_path = "/compute/v1/mcp/auth/consent"
allow_dynamic_registration = true
```

### 2. Apply the RLS Migration & Push Auth Config

```bash
# Apply the RLS-protected public.notes table
supabase db query --linked --project-ref <project-ref> \
  -f supabase/migrations/20261210004008_create_notes_table.sql

# Optional: verify zero security/performance advisor warnings
supabase db advisors --linked --project-ref <project-ref>

# Push Auth + OAuth 2.1 server configuration
supabase config push --project-ref <project-ref>
```

### 3. Deploy to Supabase Compute

```bash
supabase compute push mcp --project-ref <project-ref>

# Inspect live status and logs
supabase compute status mcp --project-ref <project-ref>
supabase compute logs mcp --project-ref <project-ref> --follow
```

### 4. Connect from Claude

- **Claude.ai / Claude Desktop:** Go to **Customize → Connectors → Add custom connector**, paste `https://<project-ref>.supabase.co/compute/v1/mcp` (leave OAuth Client ID/Secret blank for Dynamic Client Registration), click **Connect**, and sign in / approve via the Compute-hosted consent UI.
- **Claude Code:**
  ```bash
  claude mcp add --transport http supabase-notes https://<project-ref>.supabase.co/compute/v1/mcp
  ```

## Project Layout

- `supabase/config.toml` — `[experimental] compute = true`, `[compute.mcp]`, and `[auth.oauth_server]`
- `supabase/migrations/20261210004008_create_notes_table.sql` — `public.notes` table + per-user `(select auth.uid()) = user_id` RLS policies
- `supabase/compute/mcp/src/index.ts` — `mcp-use` v2 `MCPServer` + RLS-scoped tools (`show_notes` bound to `notes-board`, plus headless tools `search-notes`, `get-note`, `create-note`, `update-note`, `toggle-pin-note`, `delete-note`, `list-tags`, `get-user-info`)
- `supabase/compute/mcp/src/auth-routes.ts` — Self-hosted OAuth 2.1 Sign-In (Email/Password + Guest/Anonymous) & Consent HTML routes
- `supabase/compute/mcp/src/supabase-env.ts` — Auto-injected Compute env & publishable key parser + per-request RLS Supabase client helper
- `supabase/compute/mcp/views/notes-board/view.tsx` — Interactive React + Tailwind MCP App view (`useToolContext<"show_notes">()`, `useCallTool`, `useSendFollowUp`, `useViewTool`)
- `supabase/compute/mcp/start.mjs` — Production Compute entrypoint bridging `/compute/v1/mcp` path stripping + RFC 9728 `WWW-Authenticate`
- `supabase/compute/mcp/Dockerfile` — Multi-stage Node 22 (`node:22-slim`) Docker build running `mcp-use build --inline`
