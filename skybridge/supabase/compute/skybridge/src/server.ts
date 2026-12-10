import { type AuthInfo, customProvider, Skybridge } from "skybridge/server";
import { z } from "zod";

import { createAuthHandler } from "./auth-routes.js";
import { createComputeBridge } from "./compute-bridge.js";
import { createUserSupabaseClient, getRuntimeConfig } from "./supabase-env.js";

const config = getRuntimeConfig();
const issuer = `${config.supabaseUrl}/auth/v1`;

/** Supabase Auth access-token claims the tools read. */
type SupabaseClaims = {
  email?: string;
  role?: string;
  aal?: string;
  session_id?: string;
  user_metadata?: { name?: string; full_name?: string };
};

const noteSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  tag: z.string(),
  pinned: z.boolean(),
  created_at: z.string(),
});

const noteDetailSchema = noteSchema.extend({
  updated_at: z.string(),
});

function mapNote(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    title: String(row.title),
    body: String(row.body ?? ""),
    tag: String(row.tag ?? "general"),
    pinned: Boolean(row.pinned),
    created_at: String(row.created_at),
  };
}

function mapNoteDetail(row: Record<string, unknown>) {
  return {
    ...mapNote(row),
    updated_at: String(row.updated_at ?? row.created_at),
  };
}

function caller(authInfo: AuthInfo<SupabaseClaims & { subject?: string }> | undefined) {
  const userId = authInfo?.extra?.subject;
  if (authInfo === undefined || userId === undefined) {
    // Unreachable: Skybridge rejects unauthenticated /mcp requests with 401.
    throw new Error("Missing verified Supabase access token.");
  }
  const claims = authInfo.extra ?? {};
  return {
    token: authInfo.token,
    id: userId,
    email: claims.email || null,
    name: claims.user_metadata?.name ?? claims.user_metadata?.full_name ?? null,
    role: claims.role ?? null,
    aal: claims.aal ?? null,
    sessionId: claims.session_id ?? null,
    scopes: authInfo.scopes,
    expiresAt: authInfo.expiresAt ?? 0,
  };
}

const errorResult = (text: string) => ({ isError: true, content: text });

export const app = new Skybridge({
  name: "supabase-compute-notes-skybridge",
  version: "1.0.0",
  title: "Supabase Compute Notes MCP (Skybridge)",
  description:
    "All-on-Supabase Skybridge server with OAuth 2.1, self-hosted consent UI, Postgres RLS, and MCP Apps views.",
  oauth: customProvider<SupabaseClaims>({
    issuer,
    audience: config.audience ?? "authenticated",
    baseUrl: config.publicMcpUrl,
  }),
  handler: (server) =>
    server
      .registerTool(
        {
          name: "show_notes",
          title: "Show notes board",
          description:
            "Open the interactive Notes Board UI view to browse and manage notes visually. Convention: `show_*` tools render an interactive UI view. For listing or searching notes directly without rendering a UI, use `search-notes` instead.",
          inputSchema: {
            tag: z
              .string()
              .optional()
              .describe("Optional tag filter (e.g. 'work', 'idea', 'general')"),
          },
          outputSchema: {
            user: z.object({ id: z.string(), label: z.string() }),
            filterTag: z.string().nullable(),
            notes: z.array(noteSchema),
          },
          annotations: { readOnlyHint: true },
          view: {
            component: "show_notes",
            description: "Interactive RLS-protected Notes Board",
            prefersBorder: true,
          },
        },
        async ({ tag }, extra) => {
          const user = caller(extra.http?.authInfo);
          const supabase = createUserSupabaseClient(config, user.token);
          let query = supabase
            .from("notes")
            .select("id, title, body, tag, pinned, created_at")
            .order("pinned", { ascending: false })
            .order("created_at", { ascending: false });

          const normalizedTag = tag?.trim().toLowerCase();
          if (normalizedTag) {
            query = query.eq("tag", normalizedTag);
          }

          const { data, error } = await query;
          if (error) {
            return errorResult(`Failed to list notes: ${error.message}`);
          }

          const notes = (data ?? []).map((row) => mapNote(row));
          const userLabel =
            user.email ?? user.name ?? `User ${user.id.slice(0, 8)}`;

          const summary =
            notes.length === 0
              ? `No notes found for ${userLabel}${normalizedTag ? ` under tag "${normalizedTag}"` : ""}.`
              : notes
                  .map(
                    (n) =>
                      `- ${n.pinned ? "[PINNED] " : ""}**${n.title}** (#${n.tag}): ${n.body || "(empty)"}`
                  )
                  .join("\n");

          return {
            content: summary,
            structuredContent: {
              user: { id: user.id, label: userLabel },
              filterTag: normalizedTag ?? null,
              notes,
            },
          };
        }
      )
      .registerTool(
        {
          name: "create-note",
          title: "Create note",
          description:
            "Create a new note in Postgres for the authenticated user (enforced by RLS).",
          inputSchema: {
            title: z.string().min(1).max(160).describe("Note title"),
            body: z.string().max(4000).optional().describe("Note body text"),
            tag: z.string().max(40).optional().describe("Category tag"),
            pinned: z.boolean().optional().describe("Pin this note to the top"),
          },
          outputSchema: { note: noteSchema },
        },
        async ({ title, body = "", tag = "general", pinned = false }, extra) => {
          const user = caller(extra.http?.authInfo);
          const supabase = createUserSupabaseClient(config, user.token);
          const cleanTag = tag.trim().toLowerCase() || "general";

          const { data, error } = await supabase
            .from("notes")
            .insert({
              user_id: user.id,
              title: title.trim(),
              body: body.trim(),
              tag: cleanTag,
              pinned,
            })
            .select("id, title, body, tag, pinned, created_at")
            .single();

          if (error || !data) {
            return errorResult(
              `Failed to create note: ${error?.message ?? "unknown error"}`
            );
          }

          const note = mapNote(data);
          return {
            content: `Created note "${note.title}" (#${note.tag}).`,
            structuredContent: { note },
          };
        }
      )
      .registerTool(
        {
          name: "toggle-pin-note",
          title: "Toggle pin note",
          description: "Toggle the pinned state of one of your notes in Postgres.",
          inputSchema: {
            id: z.string().uuid().describe("Note UUID"),
            pinned: z.boolean().describe("Desired pinned state"),
          },
          outputSchema: { note: noteSchema },
        },
        async ({ id, pinned }, extra) => {
          const user = caller(extra.http?.authInfo);
          const supabase = createUserSupabaseClient(config, user.token);
          const { data, error } = await supabase
            .from("notes")
            .update({ pinned })
            .eq("id", id)
            .select("id, title, body, tag, pinned, created_at")
            .single();

          if (error || !data) {
            return errorResult(
              `Failed to update note: ${error?.message ?? "not found"}`
            );
          }

          const note = mapNote(data);
          return {
            content: `${note.pinned ? "Pinned" : "Unpinned"} "${note.title}".`,
            structuredContent: { note },
          };
        }
      )
      .registerTool(
        {
          name: "delete-note",
          title: "Delete note",
          description: "Delete one of your notes in Postgres (enforced by RLS).",
          inputSchema: {
            id: z.string().uuid().describe("Note UUID"),
          },
          outputSchema: { deletedId: z.string() },
          annotations: { destructiveHint: true },
        },
        async ({ id }, extra) => {
          const user = caller(extra.http?.authInfo);
          const supabase = createUserSupabaseClient(config, user.token);
          const { error } = await supabase.from("notes").delete().eq("id", id);

          if (error) {
            return errorResult(`Failed to delete note: ${error.message}`);
          }

          return {
            content: `Deleted note ${id}.`,
            structuredContent: { deletedId: id },
          };
        }
      )
      .registerTool(
        {
          name: "search-notes",
          title: "Search notes (no UI)",
          description:
            "List, filter, or search the authenticated user's notes directly as structured data without opening a UI view. Use this for headless agent note lookup, filtering by tag/pinned state, or text search.",
          inputSchema: {
            query: z
              .string()
              .max(200)
              .optional()
              .describe("Case-insensitive text search across note title, body, and tag"),
            tag: z
              .string()
              .max(40)
              .optional()
              .describe("Exact tag filter (e.g. 'work', 'idea', 'todo', 'general')"),
            pinnedOnly: z
              .boolean()
              .optional()
              .describe("When true, return only pinned notes"),
            limit: z
              .number()
              .int()
              .min(1)
              .max(100)
              .optional()
              .describe("Maximum number of notes to return (default 25, max 100)"),
          },
          outputSchema: {
            total: z.number(),
            notes: z.array(noteDetailSchema),
          },
          annotations: { readOnlyHint: true },
        },
        async ({ query, tag, pinnedOnly, limit = 25 }, extra) => {
          const user = caller(extra.http?.authInfo);
          const supabase = createUserSupabaseClient(config, user.token);
          let dbQuery = supabase
            .from("notes")
            .select("id, title, body, tag, pinned, created_at, updated_at")
            .order("pinned", { ascending: false })
            .order("created_at", { ascending: false })
            .limit(200);

          const normalizedTag = tag?.trim().toLowerCase();
          if (normalizedTag) {
            dbQuery = dbQuery.eq("tag", normalizedTag);
          }
          if (pinnedOnly === true) {
            dbQuery = dbQuery.eq("pinned", true);
          }

          const { data, error } = await dbQuery;
          if (error) {
            return errorResult(`Failed to search notes: ${error.message}`);
          }

          let notes = (data ?? []).map((row) => mapNoteDetail(row));

          const needle = query?.trim().toLowerCase();
          if (needle) {
            notes = notes.filter(
              (n) =>
                n.title.toLowerCase().includes(needle) ||
                n.body.toLowerCase().includes(needle) ||
                n.tag.toLowerCase().includes(needle)
            );
          }

          const total = notes.length;
          const sliced = notes.slice(0, limit);

          const text =
            sliced.length === 0
              ? "No matching notes found."
              : sliced
                  .map(
                    (n) =>
                      `- [${n.id}] ${n.pinned ? "[PINNED] " : ""}**${n.title}** (#${n.tag}): ${n.body || "(empty)"}`
                  )
                  .join("\n");

          return {
            content: text,
            structuredContent: { total, notes: sliced },
          };
        }
      )
      .registerTool(
        {
          name: "get-note",
          title: "Get note (no UI)",
          description:
            "Fetch a single note by its UUID directly without rendering a UI view (enforced by RLS).",
          inputSchema: {
            id: z.string().uuid().describe("Note UUID"),
          },
          outputSchema: { note: noteDetailSchema },
          annotations: { readOnlyHint: true },
        },
        async ({ id }, extra) => {
          const user = caller(extra.http?.authInfo);
          const supabase = createUserSupabaseClient(config, user.token);
          const { data, error } = await supabase
            .from("notes")
            .select("id, title, body, tag, pinned, created_at, updated_at")
            .eq("id", id)
            .maybeSingle();

          if (error) {
            return errorResult(`Failed to fetch note: ${error.message}`);
          }
          if (!data) {
            return errorResult(`Note ${id} not found.`);
          }

          const note = mapNoteDetail(data);
          return {
            content: `${note.pinned ? "[PINNED] " : ""}**${note.title}** (#${note.tag})\n\n${note.body || "(empty)"}`,
            structuredContent: { note },
          };
        }
      )
      .registerTool(
        {
          name: "update-note",
          title: "Update note (no UI)",
          description:
            "Edit an existing note's title, body, tag, and/or pinned state directly without a UI (enforced by RLS). Pass `appendBody` to append text to the existing body instead of replacing it.",
          inputSchema: {
            id: z.string().uuid().describe("Note UUID"),
            title: z.string().min(1).max(160).optional().describe("New note title"),
            body: z.string().max(4000).optional().describe("Replace note body text"),
            appendBody: z
              .string()
              .min(1)
              .max(2000)
              .optional()
              .describe("Append text to the end of the existing note body"),
            tag: z.string().min(1).max(40).optional().describe("New category tag"),
            pinned: z.boolean().optional().describe("Pin or unpin the note"),
          },
          outputSchema: { note: noteDetailSchema },
        },
        async ({ id, title, body, appendBody, tag, pinned }, extra) => {
          if (
            title === undefined &&
            body === undefined &&
            appendBody === undefined &&
            tag === undefined &&
            pinned === undefined
          ) {
            return errorResult(
              "Provide at least one field to update: title, body, appendBody, tag, or pinned."
            );
          }

          if (body !== undefined && appendBody !== undefined) {
            return errorResult("Specify either `body` or `appendBody`, not both.");
          }

          const user = caller(extra.http?.authInfo);
          const supabase = createUserSupabaseClient(config, user.token);
          const patch: Record<string, unknown> = {};

          if (title !== undefined) {
            const trimmed = title.trim();
            if (!trimmed) {
              return errorResult("Title cannot be empty.");
            }
            patch.title = trimmed;
          }

          if (body !== undefined) {
            patch.body = body.trim();
          } else if (appendBody !== undefined) {
            const { data: existing, error: readErr } = await supabase
              .from("notes")
              .select("body")
              .eq("id", id)
              .maybeSingle();
            if (readErr) {
              return errorResult(`Failed to load note: ${readErr.message}`);
            }
            if (!existing) {
              return errorResult(`Note ${id} not found.`);
            }
            const prevBody = String(existing.body ?? "");
            const combined = prevBody
              ? `${prevBody}\n${appendBody.trim()}`
              : appendBody.trim();
            if (combined.length > 4000) {
              return errorResult("Updated body exceeds the 4000 character limit.");
            }
            patch.body = combined;
          }

          if (tag !== undefined) {
            patch.tag = tag.trim().toLowerCase() || "general";
          }

          if (pinned !== undefined) {
            patch.pinned = pinned;
          }

          const { data, error } = await supabase
            .from("notes")
            .update(patch)
            .eq("id", id)
            .select("id, title, body, tag, pinned, created_at, updated_at")
            .maybeSingle();

          if (error) {
            return errorResult(`Failed to update note: ${error.message}`);
          }
          if (!data) {
            return errorResult(`Note ${id} not found.`);
          }

          const note = mapNoteDetail(data);
          return {
            content: `Updated note "${note.title}" (#${note.tag}${note.pinned ? ", pinned" : ""}).`,
            structuredContent: { note },
          };
        }
      )
      .registerTool(
        {
          name: "list-tags",
          title: "List note tags (no UI)",
          description:
            "Return all tags used across the authenticated user's notes along with total and pinned counts, without rendering a UI view.",
          outputSchema: {
            totalNotes: z.number(),
            tags: z.array(
              z.object({
                tag: z.string(),
                count: z.number(),
                pinnedCount: z.number(),
              })
            ),
          },
          annotations: { readOnlyHint: true },
        },
        async (_params, extra) => {
          const user = caller(extra.http?.authInfo);
          const supabase = createUserSupabaseClient(config, user.token);
          const { data, error } = await supabase.from("notes").select("tag, pinned");

          if (error) {
            return errorResult(`Failed to list tags: ${error.message}`);
          }

          const counts = new Map<string, { count: number; pinnedCount: number }>();
          for (const row of data ?? []) {
            const t = String(row.tag ?? "general");
            const current = counts.get(t) ?? { count: 0, pinnedCount: 0 };
            current.count += 1;
            if (row.pinned) current.pinnedCount += 1;
            counts.set(t, current);
          }

          const tags = Array.from(counts.entries())
            .map(([tag, stats]) => ({ tag, ...stats }))
            .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

          const totalNotes = (data ?? []).length;
          const text =
            tags.length === 0
              ? "No notes or tags yet."
              : tags
                  .map(
                    (t) =>
                      `- #${t.tag}: ${t.count} note${t.count === 1 ? "" : "s"}${t.pinnedCount ? ` (${t.pinnedCount} pinned)` : ""}`
                  )
                  .join("\n");

          return {
            content: text,
            structuredContent: { totalNotes, tags },
          };
        }
      )
      .registerTool(
        {
          name: "get-user-info",
          title: "Get user info",
          description:
            "Return the verified Supabase user identity and OAuth metadata for the caller.",
          outputSchema: {
            id: z.string(),
            email: z.string().nullable(),
            name: z.string().nullable(),
            role: z.string().nullable(),
            aal: z.string().nullable(),
            sessionId: z.string().nullable(),
            scopes: z.array(z.string()),
            expiresAt: z.number(),
            resource: z.string().nullable(),
          },
          annotations: { readOnlyHint: true },
        },
        (_params, extra) => {
          const { token: _token, ...user } = caller(extra.http?.authInfo);
          const data = { ...user, resource: config.publicMcpUrl };
          return {
            content: JSON.stringify(data, null, 2),
            structuredContent: data,
          };
        }
      ),
});

const authHandler = createAuthHandler({
  supabaseUrl: config.supabaseUrl,
  publishableKey: config.publishableKey,
  publicBasePath: config.publicBasePath,
});
app.use(createComputeBridge(config, { issuer, authHandler }));

export type AppType = typeof app;
