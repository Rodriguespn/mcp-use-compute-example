// End-to-end check of the deployed (or locally proxied) MCP server with the
// MCP SDK client: OAuth discovery, DCR, anonymous sign-in, consent, token,
// tools, the show_notes view resource and its assets, and RLS isolation.
//
//   MCP_URL=http://localhost:3000/compute/v1/skybridge node scripts/e2e.mjs

import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import {
  Client,
  discoverAuthorizationServerMetadata,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";

const MCP_URL = (process.env.MCP_URL ?? "http://localhost:3000/compute/v1/skybridge").replace(/\/$/, "");
const REDIRECT_URL = "http://localhost:9876/callback";
const mcpPath = new URL(MCP_URL).pathname.replace(/\/$/, "");

function step(message) {
  console.log(`✓ ${message}`);
}

/** In-memory OAuth client that drives the consent UI like a browser would. */
class BrowserlessOAuthProvider {
  constructor(label) {
    this.label = label;
    this.cookies = new Map();
    this.authorizationCode = undefined;
  }

  get redirectUrl() {
    return REDIRECT_URL;
  }

  get clientMetadata() {
    return {
      client_name: `skybridge-e2e-${this.label}`,
      redirect_uris: [REDIRECT_URL],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  clientInformation() {
    return this.client;
  }

  saveClientInformation(client) {
    this.client = client;
  }

  tokens() {
    return this.savedTokens;
  }

  saveTokens(tokens) {
    this.savedTokens = tokens;
  }

  saveCodeVerifier(verifier) {
    this.verifier = verifier;
  }

  codeVerifier() {
    return this.verifier;
  }

  saveDiscoveryState(state) {
    this.discovery = state;
  }

  discoveryState() {
    return this.discovery;
  }

  cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  storeCookies(response) {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair, ...attributes] = cookie.split(";").map((part) => part.trim());
      const [name, value] = pair.split("=");
      // Edge proxies add their own cookies (Cloudflare `__cf_bm`, Path=/).
      if (name !== "sb-mcp-session") continue;
      const path = attributes.find((a) => a.toLowerCase().startsWith("path="));
      assert.equal(path, `Path=${mcpPath}/auth`, "session cookie is scoped to the public auth path");
      this.cookies.set(name, value);
    }
    assert.ok(this.cookies.has("sb-mcp-session"), "sign-in sets the sb-mcp-session cookie");
  }

  async redirectToAuthorization(authorizationUrl) {
    const authorize = await fetch(authorizationUrl, { redirect: "manual" });
    assert.equal(authorize.status, 302, "authorize redirects to the consent UI");
    const location = authorize.headers.get("location") ?? "";
    const [redirectBase, query = ""] = location.split("?");
    const authorizationId = new URLSearchParams(query).get("authorization_id");
    assert.ok(authorizationId, `authorize redirect carries authorization_id: ${location}`);
    // Supabase Auth builds this from site_url, which keeps its `<project-ref>`
    // placeholder locally; only the deployed redirect matches MCP_URL.
    const consentUrl = `${MCP_URL}/auth/consent?authorization_id=${authorizationId}`;
    if (redirectBase !== `${MCP_URL}/auth/consent`) {
      console.log(`  (consent redirect ${redirectBase} → using ${MCP_URL}/auth/consent)`);
    }
    step(`[${this.label}] authorize → consent redirect`);

    const signInPage = await fetch(consentUrl, { redirect: "manual" });
    assert.equal(signInPage.status, 200);
    assert.match(await signInPage.text(), /Sign in/);

    const signIn = await fetch(`${MCP_URL}/auth/signin`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "anonymous" }),
    });
    assert.equal(signIn.status, 200, `anonymous sign-in: ${await signIn.clone().text()}`);
    this.storeCookies(signIn);
    step(`[${this.label}] anonymous sign-in sets session cookie`);

    const consentPage = await fetch(consentUrl, {
      headers: { cookie: this.cookieHeader() },
      redirect: "manual",
    });
    assert.equal(consentPage.status, 200, "consent page renders for a signed-in user");

    const approve = await fetch(consentUrl, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: this.cookieHeader() },
      body: JSON.stringify({ approve: true }),
    });
    const approval = await approve.json();
    assert.equal(approve.status, 200, `consent approve: ${JSON.stringify(approval)}`);
    const callback = new URL(approval.redirect_url);
    assert.equal(`${callback.origin}${callback.pathname}`, REDIRECT_URL);
    assert.equal(callback.searchParams.get("state"), authorizationUrl.searchParams.get("state"));
    this.authorizationCode = callback.searchParams.get("code");
    assert.ok(this.authorizationCode, "consent returns an authorization code");
    step(`[${this.label}] consent approved → authorization code`);
  }
}

async function connect(label) {
  const provider = new BrowserlessOAuthProvider(label);
  const first = new StreamableHTTPClientTransport(new URL(MCP_URL), { authProvider: provider });
  const client = new Client({ name: `skybridge-e2e-${label}`, version: "1.0.0" });
  await assert.rejects(client.connect(first), UnauthorizedError);
  await first.finishAuth(provider.authorizationCode);
  assert.ok(provider.tokens()?.access_token, "token exchange returns an access token");
  step(`[${label}] DCR client ${provider.client.client_id} exchanged code for tokens`);

  const authed = new Client({ name: `skybridge-e2e-${label}`, version: "1.0.0" });
  await authed.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), { authProvider: provider }));
  step(`[${label}] initialize as ${authed.getServerVersion()?.name}`);
  return { client: authed, provider };
}

const text = (result) => result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

// 1. Unauthenticated discovery, as a connector sees it.
const health = await fetch(`${MCP_URL}/health`);
assert.equal(health.status, 200);
step("GET /health 200");

const unauthenticated = await fetch(MCP_URL, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
});
assert.equal(unauthenticated.status, 401);
const challenge = unauthenticated.headers.get("www-authenticate") ?? "";
const prmUrl = challenge.match(/resource_metadata="([^"]+)"/)?.[1];
assert.equal(prmUrl, `${MCP_URL}/.well-known/oauth-protected-resource`, challenge);
step(`401 with WWW-Authenticate resource_metadata=${prmUrl}`);

const prm = await (await fetch(prmUrl)).json();
assert.equal(prm.resource, MCP_URL);
const [issuer] = prm.authorization_servers;
step(`PRM resource=${prm.resource} authorization_servers=[${issuer}]`);

const asMetadata = await discoverAuthorizationServerMetadata(issuer);
assert.equal(asMetadata?.issuer, issuer);
assert.ok(asMetadata.registration_endpoint, "AS advertises dynamic client registration");
step(`AS metadata issuer=${asMetadata.issuer}`);

// 2. Full OAuth flow for two independent users.
const { client: alice, provider: aliceAuth } = await connect("alice");
const { client: bob } = await connect("bob");

// 3. Tools and the view resource.
const { tools } = await alice.listTools();
const toolNames = tools.map((t) => t.name).sort();
assert.deepEqual(toolNames, [
  "create-note",
  "delete-note",
  "get-note",
  "get-user-info",
  "list-tags",
  "search-notes",
  "show_notes",
  "toggle-pin-note",
  "update-note",
]);
step(`tools/list: ${toolNames.join(", ")}`);

const showNotesTool = tools.find((t) => t.name === "show_notes");
const viewUri = showNotesTool._meta?.ui?.resourceUri;
assert.ok(viewUri, `show_notes links a view resource: ${JSON.stringify(showNotesTool._meta)}`);
const { contents } = await alice.readResource({ uri: viewUri });
const html = contents[0].text;
const assetUrls = [...html.matchAll(/(?:src|href)="(https?:\/\/[^"]+)"/g)].map((m) => m[1]);
assert.ok(assetUrls.length > 0, "view HTML references assets");
for (const assetUrl of assetUrls) {
  // Prod serves `/assets/*`; dev serves Vite modules, still under the prefix.
  assert.ok(assetUrl.startsWith(`${MCP_URL}/`), `asset URL keeps the public prefix: ${assetUrl}`);
  const asset = await fetch(assetUrl);
  assert.equal(asset.status, 200, assetUrl);
}
step(`resources/read ${viewUri}: ${assetUrls.length} assets load 200 under ${mcpPath}/`);

// Claude sandboxes views on a domain derived from the connector URL.
const claude = new Client({ name: "claude-ai", version: "1.0.0" });
await claude.connect(
  new StreamableHTTPClientTransport(new URL(MCP_URL), {
    authProvider: aliceAuth,
    requestInit: { headers: { "user-agent": "claude-user" } },
  })
);
const claudeView = await claude.readResource({ uri: viewUri });
const claudeDomain = `${createHash("sha256").update(MCP_URL).digest("hex").slice(0, 32)}.claudemcpcontent.com`;
assert.equal(claudeView.contents[0]._meta?.ui?.domain, claudeDomain);
await claude.close();
step(`Claude view domain ${claudeDomain} = sha256(${MCP_URL})`);

// 4. Tool calls.
const aliceInfo = (await alice.callTool({ name: "get-user-info", arguments: {} })).structuredContent;
const bobInfo = (await bob.callTool({ name: "get-user-info", arguments: {} })).structuredContent;
assert.notEqual(aliceInfo.id, bobInfo.id);
assert.equal(aliceInfo.resource, MCP_URL);
step(`get-user-info: alice=${aliceInfo.id.slice(0, 8)} bob=${bobInfo.id.slice(0, 8)}`);

const title = `e2e note ${Date.now()}`;
const created = await alice.callTool({
  name: "create-note",
  arguments: { title, body: "written through Skybridge", tag: "work" },
});
assert.ok(!created.isError, text(created));
const noteId = created.structuredContent.note.id;
step(`create-note → ${noteId}`);

const board = await alice.callTool({ name: "show_notes", arguments: {} });
assert.ok(!board.isError, text(board));
assert.ok(board.structuredContent.notes.some((n) => n.id === noteId));
step(`show_notes: ${board.structuredContent.notes.length} notes for ${board.structuredContent.user.label}`);

const found = await alice.callTool({ name: "search-notes", arguments: { query: title } });
assert.equal(found.structuredContent.total, 1);
step("search-notes finds the new note");

// 5. RLS isolation.
const bobSearch = await bob.callTool({ name: "search-notes", arguments: { query: title } });
assert.equal(bobSearch.structuredContent.total, 0);
const bobGet = await bob.callTool({ name: "get-note", arguments: { id: noteId } });
assert.equal(bobGet.isError, true);
await bob.callTool({ name: "delete-note", arguments: { id: noteId } });
const aliceGet = await alice.callTool({ name: "get-note", arguments: { id: noteId } });
assert.ok(!aliceGet.isError, "bob's delete did not touch alice's note");
step("RLS: bob cannot search, read, or delete alice's note");

await alice.callTool({ name: "delete-note", arguments: { id: noteId } });
await alice.close();
await bob.close();
console.log("\nAll checks passed.");
