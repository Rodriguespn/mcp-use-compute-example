/**
 * OAuth 2.1 Authorization & Consent UI hosted directly on Supabase Compute.
 *
 * Supabase Auth hosts /auth/v1/oauth/{authorize,token,register} and discovery.
 * When an MCP client initiates OAuth, Supabase redirects the user's browser to:
 *   SITE_URL + authorization_url_path?authorization_id=<uuid>
 *
 * Because Supabase Compute strips `/compute/v1/<service-name>` before
 * forwarding to this container, server routes match `/auth/*`, while browser
 * URLs, fetch calls, and session cookie Path use `${publicBasePath}/auth/*`.
 */

import type { FetchHandler } from "mcp-use";
import {
  createClient,
  type OAuthAuthorizationDetails,
  type SupabaseClient,
} from "@supabase/supabase-js";

export interface CreateAuthHandlerOptions {
  supabaseUrl: string;
  publishableKey: string;
  /** External URL path prefix stripped by the gateway, e.g. "/compute/v1/mcp" or "". */
  publicBasePath: string;
}

const SESSION_COOKIE = "sb-mcp-session";

interface StoredSession {
  access_token: string;
  refresh_token: string;
}

function createServerClient(url: string, key: string): SupabaseClient {
  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c] ?? c
  );
}

function parseSessionCookie(
  cookieHeader: string | undefined
): StoredSession | null {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  if (!match?.[1]) return null;
  try {
    return JSON.parse(decodeURIComponent(match[1])) as StoredSession;
  } catch {
    return null;
  }
}

function isLocalHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  try {
    const hostname = new URL("http://" + host).hostname.toLowerCase();
    return (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname === "[::1]" ||
      /^127(?:\.\d{1,3}){3}$/.test(hostname)
    );
  } catch {
    return false;
  }
}

function serializeSessionCookie(
  session: StoredSession,
  host: string | undefined,
  publicBasePath: string
): string {
  const value = encodeURIComponent(JSON.stringify(session));
  const secureFlag = isLocalHostHeader(host) ? "" : "; Secure";
  const cookiePath = `${publicBasePath}/auth`;
  return `${SESSION_COOKIE}=${value}; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=900${secureFlag}`;
}

function clearSessionCookie(
  host: string | undefined,
  publicBasePath: string
): string {
  const secureFlag = isLocalHostHeader(host) ? "" : "; Secure";
  const cookiePath = `${publicBasePath}/auth`;
  return `${SESSION_COOKIE}=; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;
}

type RestoredSession =
  | { ok: true; userLabel: string; setCookie?: string }
  | { ok: false; setCookie: string };

async function restoreSession(
  supabase: SupabaseClient,
  session: StoredSession,
  host: string | undefined,
  publicBasePath: string
): Promise<RestoredSession> {
  const { data, error } = await supabase.auth.setSession(session);
  if (error || !data.user) {
    return { ok: false, setCookie: clearSessionCookie(host, publicBasePath) };
  }
  const userLabel =
    data.user.email ??
    (data.user.is_anonymous ? `Guest (${data.user.id.slice(0, 8)})` : data.user.id);

  if (
    data.session &&
    (data.session.access_token !== session.access_token ||
      data.session.refresh_token !== session.refresh_token)
  ) {
    return {
      ok: true,
      userLabel,
      setCookie: serializeSessionCookie(
        {
          access_token: data.session.access_token,
          refresh_token: data.session.refresh_token,
        },
        host,
        publicBasePath
      ),
    };
  }
  return { ok: true, userLabel };
}

function withSetCookie(response: Response, cookie: string): Response {
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", cookie);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export function createAuthHandler({
  supabaseUrl,
  publishableKey,
  publicBasePath,
}: CreateAuthHandlerOptions): FetchHandler {
  const authBase = `${publicBasePath}/auth`;

  return async (request) => {
    const url = new URL(request.url);
    // Support both stripped (/auth/...) and prefixed (${publicBasePath}/auth/...)
    const pathname =
      publicBasePath && url.pathname.startsWith(`${publicBasePath}/`)
        ? url.pathname.slice(publicBasePath.length)
        : url.pathname;
    const method = request.method;
    const host =
      request.headers.get("x-forwarded-host") ??
      request.headers.get("host") ??
      undefined;
    const cookieHeader = request.headers.get("cookie") ?? undefined;

    if (pathname === "/auth/consent" && method === "GET") {
      const authorizationId = url.searchParams.get("authorization_id");
      if (!authorizationId) {
        return htmlResponse(
          renderInfoPage(
            "OAuth Consent Endpoint",
            "This endpoint handles Supabase OAuth 2.1 authorization requests from MCP clients. Connect an MCP client to start an OAuth flow and be redirected here with an <code>authorization_id</code>."
          ),
          200
        );
      }

      const session = parseSessionCookie(cookieHeader);
      if (!session) {
        return htmlResponse(renderSignInPage(authBase));
      }

      const supabase = createServerClient(supabaseUrl, publishableKey);
      const restored = await restoreSession(
        supabase,
        session,
        host,
        publicBasePath
      );
      if (!restored.ok) {
        return withSetCookie(
          htmlResponse(renderSignInPage(authBase)),
          restored.setCookie
        );
      }

      const { data, error } =
        await supabase.auth.oauth.getAuthorizationDetails(authorizationId);

      if (error || !data) {
        return htmlResponse(
          renderInfoPage(
            "Authorization Error",
            escapeHtml(error?.message ?? "Failed to load authorization details.")
          ),
          400
        );
      }

      if ("redirect_url" in data) {
        const response = Response.redirect(data.redirect_url, 302);
        return restored.setCookie === undefined
          ? response
          : withSetCookie(response, restored.setCookie);
      }

      const response = htmlResponse(
        renderConsentPage(data, authBase, restored.userLabel)
      );
      return restored.setCookie === undefined
        ? response
        : withSetCookie(response, restored.setCookie);
    }

    if (pathname === "/auth/signin" && method === "POST") {
      const supabase = createServerClient(supabaseUrl, publishableKey);
      let body: { mode?: string; email?: string; password?: string } = {};
      try {
        const text = await request.text();
        if (text.trim().length > 0) {
          body = JSON.parse(text) as typeof body;
        }
      } catch {
        return Response.json({ error: "Invalid request body" }, { status: 400 });
      }

      const mode = body.mode ?? "anonymous";
      let sessionData: StoredSession | null = null;
      let errMsg: string | null = null;

      if (mode === "password") {
        const email = body.email?.trim() ?? "";
        const password = body.password ?? "";
        if (!email || !password) {
          return Response.json(
            { error: "Email and password are required." },
            { status: 400 }
          );
        }
        const { data, error } = await supabase.auth.signInWithPassword({
          email,
          password,
        });
        if (error || !data.session) {
          errMsg = error?.message ?? "Invalid email or password.";
        } else {
          sessionData = {
            access_token: data.session.access_token,
            refresh_token: data.session.refresh_token,
          };
        }
      } else if (mode === "signup") {
        const email = body.email?.trim() ?? "";
        const password = body.password ?? "";
        if (!email || password.length < 6) {
          return Response.json(
            { error: "Provide an email and a password of at least 6 characters." },
            { status: 400 }
          );
        }
        const { data, error } = await supabase.auth.signUp({ email, password });
        if (error) {
          errMsg = error.message;
        } else if (!data.session) {
          errMsg =
            "Account created, but email confirmation is enabled. Confirm your email or continue as guest.";
        } else {
          sessionData = {
            access_token: data.session.access_token,
            refresh_token: data.session.refresh_token,
          };
        }
      } else {
        const { data, error } = await supabase.auth.signInAnonymously();
        if (error || !data.session) {
          errMsg =
            error?.message ??
            "Anonymous sign-in failed. Enable Anonymous sign-ins in Supabase Auth.";
        } else {
          sessionData = {
            access_token: data.session.access_token,
            refresh_token: data.session.refresh_token,
          };
        }
      }

      if (!sessionData) {
        return Response.json({ error: errMsg ?? "Sign-in failed" }, { status: 400 });
      }

      return withSetCookie(
        Response.json({ ok: true }),
        serializeSessionCookie(sessionData, host, publicBasePath)
      );
    }

    if (pathname === "/auth/signout" && method === "POST") {
      return withSetCookie(
        Response.json({ ok: true }),
        clearSessionCookie(host, publicBasePath)
      );
    }

    if (pathname === "/auth/consent" && method === "POST") {
      const authorizationId = url.searchParams.get("authorization_id");
      if (!authorizationId) {
        return Response.json(
          { error: "Missing authorization_id" },
          { status: 400 }
        );
      }

      let approve: unknown;
      try {
        const body = (await request.json()) as { approve: unknown };
        approve = body.approve;
      } catch {
        return Response.json({ error: "invalid_json" }, { status: 400 });
      }
      if (typeof approve !== "boolean") {
        return Response.json(
          { error: "approve must be a boolean" },
          { status: 400 }
        );
      }

      const session = parseSessionCookie(cookieHeader);
      if (!session) {
        return Response.json({ error: "not_authenticated" }, { status: 401 });
      }

      const supabase = createServerClient(supabaseUrl, publishableKey);
      const restored = await restoreSession(
        supabase,
        session,
        host,
        publicBasePath
      );
      if (!restored.ok) {
        return withSetCookie(
          Response.json({ error: "not_authenticated" }, { status: 401 }),
          restored.setCookie
        );
      }

      const { data, error } = approve
        ? await supabase.auth.oauth.approveAuthorization(authorizationId, {
            skipBrowserRedirect: true,
          })
        : await supabase.auth.oauth.denyAuthorization(authorizationId, {
            skipBrowserRedirect: true,
          });

      if (error || !data) {
        const response = Response.json(
          { error: error?.message ?? "Consent failed" },
          { status: 500 }
        );
        return restored.setCookie === undefined
          ? response
          : withSetCookie(response, restored.setCookie);
      }

      const response = Response.json({ redirect_url: data.redirect_url });
      return restored.setCookie === undefined
        ? response
        : withSetCookie(response, restored.setCookie);
    }

    return new Response("Not Found", { status: 404 });
  };
}

// ---------------------------------------------------------------------------
// Self-contained HTML pages (served directly from Supabase Compute)
// ---------------------------------------------------------------------------

function commonStyles(): string {
  return `
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
      display: flex; justify-content: center; align-items: center;
      min-height: 100vh; margin: 0; padding: 16px;
      background: #0c0e12; color: #f3f4f6;
    }
    .card {
      background: #161a22; border: 1px solid #262c38;
      padding: 28px; border-radius: 12px;
      box-shadow: 0 12px 32px rgba(0,0,0,0.35);
      max-width: 440px; width: 100%;
    }
    .badge {
      display: inline-block; font-size: 11px; font-weight: 600;
      letter-spacing: 0.04em; text-transform: uppercase;
      color: #3ecf8e; background: rgba(62,207,142,0.12);
      border: 1px solid rgba(62,207,142,0.3);
      padding: 3px 8px; border-radius: 999px; margin-bottom: 12px;
    }
    h1 { margin: 0 0 8px; font-size: 22px; }
    p { margin: 0 0 16px; color: #9ca3af; font-size: 14px; line-height: 1.5; }
    .field { margin-bottom: 12px; }
    label { display: block; font-size: 12px; color: #9ca3af; margin-bottom: 4px; }
    input {
      width: 100%; padding: 10px 12px; border-radius: 8px;
      border: 1px solid #2d3544; background: #0f1218; color: #f3f4f6;
      font-size: 14px;
    }
    .scopes { list-style: none; padding: 0; margin: 0 0 18px; border: 1px solid #262c38; border-radius: 8px; overflow: hidden; }
    .scopes li { padding: 10px 12px; border-bottom: 1px solid #262c38; font-size: 13px; background: #0f1218; }
    .scopes li:last-child { border-bottom: none; }
    .buttons { display: flex; gap: 10px; margin-top: 16px; }
    button {
      padding: 10px 16px; border: none; border-radius: 8px;
      font-size: 14px; font-weight: 600; cursor: pointer; flex: 1;
      transition: opacity 0.15s ease;
    }
    button:disabled { opacity: 0.55; cursor: wait; }
    .primary { background: #3ecf8e; color: #052e1c; }
    .primary:hover { opacity: 0.92; }
    .secondary { background: #232936; color: #e5e7eb; border: 1px solid #323a4c; }
    .secondary:hover { background: #2b3242; }
    .divider {
      display: flex; align-items: center; gap: 10px;
      margin: 16px 0; color: #6b7280; font-size: 12px;
    }
    .divider::before, .divider::after {
      content: ""; flex: 1; height: 1px; background: #262c38;
    }
    .user-row {
      display: flex; align-items: center; justify-content: space-between;
      padding: 8px 12px; border-radius: 8px; background: #0f1218;
      border: 1px solid #262c38; margin-bottom: 16px; font-size: 13px;
    }
    .link-btn {
      background: none; border: none; color: #9ca3af; font-size: 12px;
      padding: 0; flex: 0; text-decoration: underline; cursor: pointer;
    }
    .msg { margin-top: 12px; font-size: 13px; color: #f87171; min-height: 1.2em; }
    code { background: #0f1218; padding: 2px 5px; border-radius: 4px; font-size: 12px; }
  `;
}

function renderInfoPage(title: string, messageHtml: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>${commonStyles()}</style>
</head>
<body>
  <div class="card">
    <span class="badge">Supabase Compute · MCP Auth</span>
    <h1>${escapeHtml(title)}</h1>
    <p>${messageHtml}</p>
  </div>
</body>
</html>`;
}

function renderSignInPage(authBase: string): string {
  const safeBase = JSON.stringify(authBase);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in · Supabase MCP</title>
  <style>${commonStyles()}</style>
</head>
<body>
  <div class="card">
    <span class="badge">Supabase Compute · OAuth 2.1</span>
    <h1>Sign in to authorize</h1>
    <p>Sign in to your Supabase account to approve access for this MCP client.</p>

    <form id="pw-form">
      <div class="field">
        <label for="email">Email</label>
        <input id="email" type="email" autocomplete="email" placeholder="you@example.com" required />
      </div>
      <div class="field">
        <label for="password">Password</label>
        <input id="password" type="password" autocomplete="current-password" placeholder="••••••••" required />
      </div>
      <div class="buttons">
        <button type="submit" class="primary" data-mode="password">Sign in</button>
        <button type="button" class="secondary" id="signup-btn">Sign up</button>
      </div>
    </form>

    <div class="divider">or quick demo</div>

    <div class="buttons" style="margin-top:0">
      <button type="button" class="secondary" id="guest-btn">Continue as guest</button>
    </div>

    <div class="msg" id="msg" role="alert"></div>
  </div>
  <script>
    const AUTH_BASE = ${safeBase};
    const msgEl = document.getElementById('msg');

    async function submitAuth(payload) {
      msgEl.textContent = '';
      const authorizationId = new URLSearchParams(location.search).get('authorization_id') ?? '';
      const res = await fetch(AUTH_BASE + '/signin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        window.location.href = AUTH_BASE + '/consent?authorization_id=' + encodeURIComponent(authorizationId);
      } else {
        msgEl.textContent = data.error || 'Sign-in failed.';
      }
    }

    document.getElementById('pw-form').addEventListener('submit', (e) => {
      e.preventDefault();
      submitAuth({
        mode: 'password',
        email: document.getElementById('email').value,
        password: document.getElementById('password').value,
      });
    });

    document.getElementById('signup-btn').addEventListener('click', () => {
      submitAuth({
        mode: 'signup',
        email: document.getElementById('email').value,
        password: document.getElementById('password').value,
      });
    });

    document.getElementById('guest-btn').addEventListener('click', () => {
      submitAuth({ mode: 'anonymous' });
    });
  </script>
</body>
</html>`;
}

function renderConsentPage(
  details: OAuthAuthorizationDetails,
  authBase: string,
  userLabel: string
): string {
  const safeBase = JSON.stringify(authBase);
  const clientName = escapeHtml(details.client.name || "Unknown MCP client");
  const scopes = details.scope
    ? details.scope.split(" ").filter(Boolean).map(escapeHtml)
    : ["Access your RLS-scoped notes & profile"];

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize ${clientName}</title>
  <style>${commonStyles()}</style>
</head>
<body>
  <div class="card">
    <span class="badge">Supabase Compute · OAuth 2.1</span>
    <h1>Authorize Application</h1>
    <div class="user-row">
      <span>Signed in as <strong>${escapeHtml(userLabel)}</strong></span>
      <button type="button" class="link-btn" id="switch-btn">Switch</button>
    </div>
    <p><strong>${clientName}</strong> is requesting access to your Supabase-backed MCP server:</p>
    <ul class="scopes">
      ${scopes.map((s) => `<li>${s}</li>`).join("")}
    </ul>
    <div class="buttons">
      <button type="button" class="secondary" id="deny-btn">Deny</button>
      <button type="button" class="primary" id="allow-btn">Allow</button>
    </div>
    <div class="msg" id="msg" role="alert"></div>
  </div>
  <script>
    const AUTH_BASE = ${safeBase};
    const msgEl = document.getElementById('msg');

    async function decide(approve) {
      msgEl.textContent = '';
      const authorizationId = new URLSearchParams(location.search).get('authorization_id') ?? '';
      const res = await fetch(
        AUTH_BASE + '/consent?authorization_id=' + encodeURIComponent(authorizationId),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ approve }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (data.redirect_url) {
        window.location.href = data.redirect_url;
      } else {
        msgEl.textContent = data.error || 'Consent submission failed.';
      }
    }

    document.getElementById('allow-btn').addEventListener('click', () => decide(true));
    document.getElementById('deny-btn').addEventListener('click', () => decide(false));
    document.getElementById('switch-btn').addEventListener('click', async () => {
      const authorizationId = new URLSearchParams(location.search).get('authorization_id') ?? '';
      await fetch(AUTH_BASE + '/signout', { method: 'POST', credentials: 'include' });
      window.location.href = AUTH_BASE + '/consent?authorization_id=' + encodeURIComponent(authorizationId);
    });
  </script>
</body>
</html>`;
}
