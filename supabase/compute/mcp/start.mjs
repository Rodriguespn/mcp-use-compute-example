/**
 * Production entrypoint for Supabase Compute.
 *
 * Imports the pre-built `.mcp-use/build/index.js` (which registers all inlined
 * MCP Apps views via `mcp-use build --inline`) and bridges Supabase Compute's
 * `/compute/v1/<name>` path-stripping gateway with `mcp-use`:
 *   1. Restores the stripped `/compute/v1/<name>` prefix on forwarded requests
 *      so `MCPServer({ basePath: "/compute/v1/mcp" })` matches both the MCP
 *      endpoint and RFC 8707 OAuth resource path cleanly.
 *   2. Maps `/.well-known/oauth-protected-resource` (under the Compute subpath)
 *      to `mcp-use`'s built-in RFC 9728 handler, and rewrites `WWW-Authenticate`
 *      `resource_metadata` to that reachable Compute subpath URL.
 */

import { createServer } from "node:http";
import { toNodeHandler } from "mcp-use/node";

const supabaseUrl = (process.env.SUPABASE_URL ?? "").replace(/\/+$/, "");
const computeName = process.env.SUPABASE_COMPUTE_NAME?.trim() || "mcp";
const publicBasePath = (
  process.env.PUBLIC_BASE_PATH ?? `/compute/v1/${computeName}`
).replace(/\/+$/, "");

const publicOrigin = supabaseUrl
  ? new URL(supabaseUrl).origin
  : `http://localhost:${process.env.PORT ?? 8080}`;

// mcp-use expects origin-only MCP_URL when basePath carries the route path.
process.env.MCP_URL ??= publicOrigin;
process.env.PUBLIC_BASE_PATH ??= publicBasePath;

const publicMcpUrl = `${new URL(process.env.MCP_URL).origin}${publicBasePath}`;
const authIssuer = supabaseUrl ? `${supabaseUrl}/auth/v1` : "";
const reachableMetadataUrl = `${publicMcpUrl}/.well-known/oauth-protected-resource`;

const { default: server } = await import("./.mcp-use/build/index.js");

function rewriteRequestPath(request, nextPathname) {
  const url = new URL(request.url);
  url.pathname = nextPathname;
  return new Request(url.toString(), request);
}

function rewriteWwwAuthenticate(response) {
  const header = response.headers.get("www-authenticate");
  if (!header || !header.includes("resource_metadata=")) {
    return response;
  }
  const rewritten = header.replace(
    /resource_metadata="[^"]*"/,
    `resource_metadata="${reachableMetadataUrl}"`
  );
  const headers = new Headers(response.headers);
  headers.set("www-authenticate", rewritten);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function computeFetch(request) {
  const url = new URL(request.url);
  const pathname = url.pathname;

  if (
    (pathname === "/health" || pathname === `${publicBasePath}/health`) &&
    request.method === "GET"
  ) {
    return Response.json({
      ok: true,
      service: "supabase-compute-notes",
      mcpUrl: publicMcpUrl,
      consentUrl: `${publicMcpUrl}/auth/consent`,
      protectedResourceMetadataUrl: reachableMetadataUrl,
      authorizationServer: authIssuer,
    });
  }

  let forwarded = request;

  // Map Compute-subpath PRM request to mcp-use's built-in RFC 9728 route
  if (
    pathname === "/.well-known/oauth-protected-resource" ||
    pathname === `${publicBasePath}/.well-known/oauth-protected-resource`
  ) {
    forwarded = rewriteRequestPath(
      request,
      `/.well-known/oauth-protected-resource${publicBasePath}`
    );
  } else if (
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname === `${publicBasePath}/.well-known/oauth-authorization-server`
  ) {
    forwarded = rewriteRequestPath(
      request,
      "/.well-known/oauth-authorization-server"
    );
  } else if (publicBasePath && !pathname.startsWith(`${publicBasePath}/`) && pathname !== publicBasePath) {
    // Restore the `/compute/v1/mcp` prefix stripped by Supabase Compute's proxy
    const restoredPath =
      pathname === "/" ? publicBasePath : `${publicBasePath}${pathname}`;
    forwarded = rewriteRequestPath(request, restoredPath);
  }

  const response = await server.fetch(forwarded);
  if (response.status === 401 || response.status === 403) {
    return rewriteWwwAuthenticate(response);
  }
  return response;
}

const port = Number(process.env.PORT ?? 8080);
const listener = toNodeHandler({ fetch: computeFetch });

createServer((req, res) => {
  void listener(req, res);
}).listen(port, "0.0.0.0", () => {
  console.log(`Listening on 0.0.0.0:${port}`);
  console.log(`MCP endpoint:  ${publicMcpUrl}`);
  console.log(`Consent UI:    ${publicMcpUrl}/auth/consent`);
  console.log(`OAuth PRM:     ${reachableMetadataUrl}`);
});
