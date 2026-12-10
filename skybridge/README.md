# Skybridge on Supabase Compute

The notes example from the root of this repo, ported from `mcp-use` to [Skybridge](https://github.com/alpic-ai/skybridge) 2.1.2. It has the same features: OAuth 2.1 with Supabase Auth as the authorization server (dynamic client registration), a self-hosted sign-in and consent UI, RLS-scoped tools, and the `show_notes` view. It runs on Supabase Compute with no other hosting.

| Endpoint | URL |
| --- | --- |
| MCP endpoint (connect your client here) | `https://<project-ref>.supabase.co/compute/v1/skybridge` |
| Protected resource metadata (RFC 9728) | `https://<project-ref>.supabase.co/compute/v1/skybridge/.well-known/oauth-protected-resource` |
| Authorization server metadata (RFC 8414) | `https://<project-ref>.supabase.co/auth/v1/.well-known/oauth-authorization-server` |
| Consent UI | `https://<project-ref>.supabase.co/compute/v1/skybridge/auth/consent` |
| Health check | `https://<project-ref>.supabase.co/compute/v1/skybridge/health` |

## How it differs from the `mcp-use` example

- **Token checks:** `customProvider` from `skybridge/server` checks the issuer `<SUPABASE_URL>/auth/v1`, the project JWKS and `aud: authenticated`. Tools read the caller from `extra.http.authInfo` and query Postgres with that token and the publishable key, so RLS isolates each user's notes.
- **Prefix bridge:** the Compute gateway strips `/compute/v1/skybridge` before forwarding. `src/compute-bridge.ts` is an Express middleware that:
  - serves `/` as the MCP endpoint, plus `/health` and the protected resource metadata;
  - points `WWW-Authenticate` `resource_metadata` at the prefixed metadata URL;
  - mounts the sign-in and consent routes (`src/auth-routes.ts`) under `/auth`.
- **View assets:** Skybridge serves the view assets from `/assets` under the same public prefix. For Claude, it also sets the `claudemcpcontent.com` sandbox domain from the connector URL.
- **Tool errors:** tools return `isError: true` results. `src/views/show_notes.tsx` shows them, because `useCallTool` does not reject on a tool error.

## Layout

- `supabase/config.toml`: `[compute.skybridge]`, `[auth.oauth_server]` and anonymous sign-ins. Local ports are the root example's ports plus 100, so both stacks can run at the same time.
- `supabase/migrations/20261210004008_create_notes_table.sql`: `public.notes` with per-user RLS. It is the same migration as the root example.
- `supabase/compute/skybridge/`: the pnpm package. The CLI finds it by the default path `supabase/compute/<name>/`.
  - `src/server.ts`: the `Skybridge` app and the 9 tools.
  - `src/views/show_notes.tsx`: the notes board view.
  - `src/compute-bridge.ts`, `src/auth-routes.ts`, `src/supabase-env.ts`: Compute routing, the consent UI, and env parsing.
  - `Dockerfile`: a `node:24-slim` multi-stage build that runs `skybridge build`, `pnpm prune --prod` and `skybridge start`.
  - `scripts/prefix-proxy.mjs`, `scripts/e2e.mjs`: a local stand-in for the gateway, and an end-to-end test that uses the MCP SDK client.

## Deploy

Requirements:

- A project with Compute enabled. Compute runs in `us-west-2`, so a database in another region (for example `eu-west-2`) adds a cross-region round trip to every tool call.
- Supabase CLI 3.6.0 or later, with Compute enabled through `SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=1`. The commands below run it with `npx -y supabase@latest`.

`[auth.oauth_server] authorization_url_path` is a single value per project. Pushing this config moves the consent URL to `/compute/v1/skybridge/auth/consent`, so the `mcp-use` example and this one cannot share a project.

1. Replace `<project-ref>` in `supabase/config.toml` (`site_url` and `additional_redirect_urls`).
2. Run from `skybridge/`:

   ```bash
   export SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=1
   npx -y supabase@latest link --project-ref <project-ref>
   npx -y supabase@latest db push --remote   # without --remote, CLI 3.x targets the local stack
   npx -y supabase@latest config push
   npx -y supabase@latest compute push skybridge
   npx -y supabase@latest compute status skybridge
   npx -y supabase@latest compute logs skybridge
   ```

You don't need to set any secrets. Compute injects `PORT`, `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEYS`. The public MCP URL is `<SUPABASE_URL origin>/compute/v1/<SUPABASE_COMPUTE_NAME or "skybridge">`. Set `MCP_URL` or `PUBLIC_BASE_PATH` to override it.

Connect from Claude Code:

```bash
claude mcp add --transport http supabase-notes-skybridge https://<project-ref>.supabase.co/compute/v1/skybridge
```

In Claude.ai, add the same URL as a custom connector and leave the client ID and secret blank.

To test the deployment, run the e2e from `skybridge/supabase/compute/skybridge/` with `MCP_URL=https://<project-ref>.supabase.co/compute/v1/skybridge node scripts/e2e.mjs`. The first request after a deploy can return `502 compute instance: app unreachable` while the instance starts.

## Run locally

From `skybridge/`, start the stack. CLI 3.6.0 fails to start imgproxy locally (`invalid IMGPROXY_USE_ETAG value`), and this example doesn't use it, so exclude it:

```bash
SUPABASE_EXPERIMENTAL_COMPUTE_ENABLED=1 npx -y supabase@latest start -x imgproxy
```

`link` writes the remote service versions to `supabase/.temp/*-version`, and `start` then pulls those images. With CLI 3.6.0, the pinned `postgrest:v17.1` image doesn't exist. Delete `supabase/.temp/{gotrue,postgres,rest,storage}-version` before you start the local stack.

From `skybridge/supabase/compute/skybridge/`, use the publishable key from `supabase status`:

```bash
pnpm install
node scripts/prefix-proxy.mjs &   # :3000/compute/v1/skybridge → :3200, like the gateway

export SUPABASE_URL=http://127.0.0.1:54421
export SUPABASE_PUBLISHABLE_KEY=<publishable key>
export MCP_URL=http://localhost:3000

pnpm exec skybridge dev --port 3200                  # dev, with HMR
pnpm build && PORT=3200 pnpm start                   # production build

MCP_URL=http://localhost:3000/compute/v1/skybridge node scripts/e2e.mjs
```

The e2e signs in two anonymous users through dynamic client registration and the consent UI. It then checks:

- discovery and the 401 challenge;
- all 9 tools, the view resource, its assets and the Claude sandbox domain;
- that RLS keeps one user's notes away from the other.

Locally, Supabase Auth builds the consent redirect from `site_url`, which still holds the `<project-ref>` placeholder. The e2e logs this and uses `MCP_URL` instead.

To test the image the way Compute runs it:

```bash
docker build -t skybridge-compute .
docker run --rm --network host -e PORT=3200 -e PUBLIC_BASE_PATH=/compute/v1/skybridge \
  -e MCP_URL=http://localhost:3000 -e SUPABASE_URL=http://127.0.0.1:54421 \
  -e SUPABASE_PUBLISHABLE_KEY=<publishable key> skybridge-compute
```
