/**
 * Express middleware that adapts Skybridge to the Supabase Compute gateway.
 *
 * The gateway serves this container at `${origin}/compute/v1/<name>` and strips
 * that prefix before forwarding, while Skybridge serves MCP at a fixed `/mcp`.
 * Must be registered before `app.run()` so it runs ahead of Skybridge's routes.
 */

import { toNodeHandler } from "@modelcontextprotocol/node";
import type { RequestHandler } from "express";

import type { FetchHandler } from "./auth-routes.js";
import type { RuntimeConfig } from "./supabase-env.js";

const RESOURCE_METADATA_PARAM = /resource_metadata="[^"]*"/;

export function createComputeBridge(
  config: RuntimeConfig,
  options: { issuer: string; authHandler: FetchHandler }
): RequestHandler {
  const publicUrl = new URL(config.publicMcpUrl);
  const forwardedProto = publicUrl.protocol.replace(/:$/, "");
  const authRoutes = toNodeHandler({ fetch: options.authHandler });
  const authPrefixes = ["/auth/"];
  if (config.publicBasePath) authPrefixes.push(`${config.publicBasePath}/auth/`);

  const protectedResourceMetadata = {
    resource: config.publicMcpUrl,
    authorization_servers: [options.issuer],
    scopes_supported: ["openid", "email", "profile"],
    bearer_methods_supported: ["header"],
    resource_name: "Supabase Compute Notes MCP (Skybridge)",
  };

  return (req, res, next) => {
    // Pin the public origin/prefix: views build asset URLs and the Claude
    // content domain from these, and auth-routes decides the Secure flag.
    req.headers["x-forwarded-host"] = publicUrl.host;
    req.headers["x-forwarded-proto"] = forwardedProto;
    if (config.publicBasePath && req.headers["x-forwarded-prefix"] === undefined) {
      req.headers["x-forwarded-prefix"] = config.publicBasePath;
    }

    // Skybridge advertises the RFC 9728 path-inserted PRM URL, which the
    // gateway never routes to this container.
    const setHeader = res.setHeader.bind(res);
    res.setHeader = (name, value) =>
      setHeader(
        name,
        name.toLowerCase() === "www-authenticate" && typeof value === "string"
          ? value.replace(
              RESOURCE_METADATA_PARAM,
              `resource_metadata="${config.protectedResourceMetadataUrl}"`
            )
          : value
      );

    const queryIndex = req.url.indexOf("?");
    const path = queryIndex === -1 ? req.url : req.url.slice(0, queryIndex);
    const query = queryIndex === -1 ? "" : req.url.slice(queryIndex);

    if (req.method === "GET" && path === "/health") {
      res.json({
        ok: true,
        service: "supabase-compute-skybridge",
        mcpUrl: config.publicMcpUrl,
        consentUrl: `${config.publicMcpUrl}/auth/consent`,
        protectedResourceMetadataUrl: config.protectedResourceMetadataUrl,
        authorizationServer: options.issuer,
      });
      return;
    }

    if (req.method === "GET" && path === "/.well-known/oauth-protected-resource") {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.json(protectedResourceMetadata);
      return;
    }

    if (authPrefixes.some((prefix) => path.startsWith(prefix))) {
      // express.json() already consumed JSON bodies; pass the parsed value on.
      authRoutes(req, res, req.body).catch(next);
      return;
    }

    // MCP lives at the connector URL root. Browsers hitting `/` in dev get the
    // devtools page instead.
    const wantsHtml =
      req.method === "GET" && (req.headers.accept ?? "").includes("text/html");
    if ((path === "/" && !wantsHtml) || path === "/mcp") {
      req.url = `/mcp${query}`;
      // Skybridge hashes the request path into the Claude content domain, so it
      // must match the public connector URL.
      req.originalUrl = `${config.publicBasePath || "/"}${query}`;
    }

    next();
  };
}
