import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export interface RuntimeConfig {
  isBuildPhase: boolean;
  supabaseUrl: string;
  publishableKey: string;
  jwtSecret?: string;
  audience?: string;
  publicBasePath: string;
  publicMcpUrl: string;
  protectedResourceMetadataUrl: string;
}

function readEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

/**
 * Parse a publishable API key from either:
 * - SUPABASE_PUBLISHABLE_KEY (standard single key), or
 * - SUPABASE_PUBLISHABLE_KEYS (auto-injected by Supabase Compute; may be a raw
 *   string, comma-separated list, or JSON array/object).
 */
export function resolvePublishableKey(): string | undefined {
  const direct = readEnv("SUPABASE_PUBLISHABLE_KEY");
  if (direct !== undefined) return direct;

  const rawMulti = readEnv("SUPABASE_PUBLISHABLE_KEYS");
  if (rawMulti === undefined) {
    // Fallback to legacy anon key only if no publishable key is present
    return readEnv("SUPABASE_ANON_KEY");
  }

  if (rawMulti.startsWith("[") || rawMulti.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(rawMulti);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string" && item.trim().length > 0) {
            return item.trim();
          }
          if (item !== null && typeof item === "object") {
            const candidate =
              (item as Record<string, unknown>).api_key ??
              (item as Record<string, unknown>).key ??
              (item as Record<string, unknown>).value;
            if (typeof candidate === "string" && candidate.trim().length > 0) {
              return candidate.trim();
            }
          }
        }
      } else if (parsed !== null && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        const preferred = record.default ?? Object.values(record)[0];
        if (typeof preferred === "string" && preferred.trim().length > 0) {
          return preferred.trim();
        }
      }
    } catch {
      // Fall through to comma/plain parsing
    }
  }

  const first = rawMulti
    .split(",")
    .map((s) => s.trim())
    .find((s) => s.length > 0);
  return first ?? readEnv("SUPABASE_ANON_KEY");
}

function normalizePathPrefix(raw: string | undefined): string {
  if (!raw || raw === "/") return "";
  const withSlash = raw.startsWith("/") ? raw : `/${raw}`;
  return withSlash.replace(/\/+$/, "");
}

export function getRuntimeConfig(): RuntimeConfig {
  const isBuildPhase = process.env.MCP_USE_PHASE === "build";

  const projectId =
    readEnv("SUPABASE_PROJECT_ID") ?? readEnv("MCP_USE_OAUTH_SUPABASE_PROJECT_ID");
  const supabaseUrlEnv =
    readEnv("SUPABASE_URL") ?? readEnv("MCP_USE_OAUTH_SUPABASE_URL");

  const supabaseUrl = (
    supabaseUrlEnv ??
    (projectId !== undefined ? `https://${projectId}.supabase.co` : undefined) ??
    (isBuildPhase ? "https://build-placeholder.supabase.co" : undefined)
  )?.replace(/\/+$/, "");

  if (supabaseUrl === undefined) {
    throw new Error(
      "Missing Supabase URL: set SUPABASE_URL or SUPABASE_PROJECT_ID."
    );
  }

  const publishableKey =
    resolvePublishableKey() ??
    (isBuildPhase ? "sb_publishable_build_placeholder" : undefined);

  if (publishableKey === undefined) {
    throw new Error(
      "Missing publishable key: set SUPABASE_PUBLISHABLE_KEY or SUPABASE_PUBLISHABLE_KEYS."
    );
  }

  // On Supabase Compute, public services are routed at:
  //   https://<project-ref>.supabase.co/compute/v1/<service-name>
  // and the gateway strips `/compute/v1/<service-name>` before forwarding.
  const explicitPrefix = readEnv("PUBLIC_BASE_PATH");
  const explicitMcpUrl = readEnv("MCP_URL");
  const computeName = readEnv("SUPABASE_COMPUTE_NAME") ?? "mcp";
  const defaultPrefix = `/compute/v1/${computeName}`;

  let publicBasePath: string;
  let publicMcpUrl: string;

  if (explicitMcpUrl !== undefined) {
    const parsed = new URL(explicitMcpUrl);
    const parsedPath = normalizePathPrefix(parsed.pathname);
    publicBasePath =
      explicitPrefix !== undefined
        ? normalizePathPrefix(explicitPrefix)
        : parsedPath || defaultPrefix;
    publicMcpUrl = `${parsed.origin}${publicBasePath}`;
  } else if (isBuildPhase) {
    publicBasePath =
      explicitPrefix !== undefined
        ? normalizePathPrefix(explicitPrefix)
        : defaultPrefix;
    publicMcpUrl = `http://localhost:3000${publicBasePath}`;
  } else {
    publicBasePath =
      explicitPrefix !== undefined
        ? normalizePathPrefix(explicitPrefix)
        : defaultPrefix;
    publicMcpUrl = `${new URL(supabaseUrl).origin}${publicBasePath}`;
  }

  const protectedResourceMetadataUrl = `${publicMcpUrl}/.well-known/oauth-protected-resource`;

  const jwtSecret =
    readEnv("SUPABASE_JWT_SECRET") ?? readEnv("MCP_USE_OAUTH_SUPABASE_JWT_SECRET");
  const audience = readEnv("SUPABASE_AUDIENCE");

  return {
    isBuildPhase,
    supabaseUrl,
    publishableKey,
    ...(jwtSecret !== undefined && { jwtSecret }),
    ...(audience !== undefined && { audience }),
    publicBasePath,
    publicMcpUrl,
    protectedResourceMetadataUrl,
  };
}

/**
 * Create an RLS-scoped Supabase client using the caller's verified OAuth access
 * token and the project's publishable key. Never uses service_role/secret keys.
 */
export function createUserSupabaseClient(
  config: Pick<RuntimeConfig, "supabaseUrl" | "publishableKey">,
  accessToken: string
): SupabaseClient {
  return createClient(config.supabaseUrl, config.publishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  });
}
