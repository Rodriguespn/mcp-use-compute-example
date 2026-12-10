import { MCPServer } from "mcp-use";
import { oauthSupabaseProvider } from "mcp-use/oauth/supabase";
import { z } from "zod";

import { createAuthHandler } from "./auth-routes.js";
import { createUserSupabaseClient, getRuntimeConfig } from "./supabase-env.js";

const config = getRuntimeConfig();

// mcp-use requires origin-only MCP_URL when combined with basePath, OR exact
// matching oauth.resource + basePath.
const publicOrigin = new URL(config.publicMcpUrl).origin;
process.env.MCP_URL ??= publicOrigin;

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

const listNotesOutputSchema = z.object({
  user: z.object({
    id: z.string(),
    label: z.string(),
  }),
  filterTag: z.string().nullable(),
  notes: z.array(noteSchema),
});

const getUserInfoOutputSchema = z.object({
  id: z.string(),
  email: z.string().nullable(),
  name: z.string().nullable(),
  role: z.string().nullable(),
  aal: z.string().nullable(),
  sessionId: z.string().nullable(),
  scopes: z.array(z.string()),
  expiresAt: z.number(),
  resource: z.string().nullable(),
});

const server = new MCPServer({
  name: "supabase-compute-notes",
  version: "1.0.0",
  title: "Supabase Compute Notes MCP",
  description:
    "All-on-Supabase mcp-use server with OAuth 2.1, self-hosted consent UI, Postgres RLS, and MCP Apps views.",
  basePath: config.publicBasePath || "/",
  legacy: "stateless",
  publicLandingPage: true,
  oauth: oauthSupabaseProvider({
    supabaseUrl: config.supabaseUrl,
    resource: config.publicMcpUrl,
    resourceName: "Supabase Compute Notes MCP",
    ...(config.jwtSecret !== undefined && { jwtSecret: config.jwtSecret }),
    ...(config.audience !== undefined && { audience: config.audience }),
  }),
});

export const showNotes = server.tool(
  {
    name: "show_notes",
    title: "Show notes board",
    description:
      "Open the interactive Notes Board UI view to browse and manage notes visually. Convention: `show_*` tools render an interactive UI view. For listing or searching notes directly without rendering a UI, use `search-notes` instead.",
    inputSchema: z.object({
      tag: z
        .string()
        .optional()
        .describe("Optional tag filter (e.g. 'work', 'idea', 'general')"),
    }),
    outputSchema: listNotesOutputSchema,
    annotations: { readOnlyHint: true },
    view: {
      name: "notes-board",
      description: "Interactive RLS-protected Notes Board",
      prefersBorder: true,
    },
  },
  async ({ tag }, ctx) => {
    const supabase = createUserSupabaseClient(config, ctx.auth.accessToken);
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
      return {
        isError: true,
        content: [{ type: "text", text: `Failed to list notes: ${error.message}` }],
      };
    }

    const notes = (data ?? []).map((row) => ({
      id: String(row.id),
      title: String(row.title),
      body: String(row.body ?? ""),
      tag: String(row.tag ?? "general"),
      pinned: Boolean(row.pinned),
      created_at: String(row.created_at),
    }));

    const userLabel =
      ctx.auth.user.email ??
      ctx.auth.user.name ??
      `User ${ctx.auth.user.id.slice(0, 8)}`;

    const structured = {
      user: { id: ctx.auth.user.id, label: userLabel },
      filterTag: normalizedTag ?? null,
      notes,
    };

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
      content: [{ type: "text", text: summary }],
      structuredContent: structured,
    };
  }
);

export const createNote = server.tool(
  {
    name: "create-note",
    title: "Create note",
    description:
      "Create a new note in Postgres for the authenticated user (enforced by RLS).",
    inputSchema: z.object({
      title: z.string().min(1).max(160).describe("Note title"),
      body: z.string().max(4000).optional().describe("Note body text"),
      tag: z.string().max(40).optional().describe("Category tag"),
      pinned: z.boolean().optional().describe("Pin this note to the top"),
    }),
    outputSchema: z.object({ note: noteSchema }),
  },
  async ({ title, body = "", tag = "general", pinned = false }, ctx) => {
    const supabase = createUserSupabaseClient(config, ctx.auth.accessToken);
    const cleanTag = tag.trim().toLowerCase() || "general";

    const { data, error } = await supabase
      .from("notes")
      .insert({
        user_id: ctx.auth.user.id,
        title: title.trim(),
        body: body.trim(),
        tag: cleanTag,
        pinned,
      })
      .select("id, title, body, tag, pinned, created_at")
      .single();

    if (error || !data) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Failed to create note: ${error?.message ?? "unknown error"}`,
          },
        ],
      };
    }

    const note = {
      id: String(data.id),
      title: String(data.title),
      body: String(data.body ?? ""),
      tag: String(data.tag ?? "general"),
      pinned: Boolean(data.pinned),
      created_at: String(data.created_at),
    };

    return {
      content: [{ type: "text", text: `Created note "${note.title}" (#${note.tag}).` }],
      structuredContent: { note },
    };
  }
);

export const togglePinNote = server.tool(
  {
    name: "toggle-pin-note",
    title: "Toggle pin note",
    description: "Toggle the pinned state of one of your notes in Postgres.",
    inputSchema: z.object({
      id: z.string().uuid().describe("Note UUID"),
      pinned: z.boolean().describe("Desired pinned state"),
    }),
    outputSchema: z.object({ note: noteSchema }),
  },
  async ({ id, pinned }, ctx) => {
    const supabase = createUserSupabaseClient(config, ctx.auth.accessToken);
    const { data, error } = await supabase
      .from("notes")
      .update({ pinned })
      .eq("id", id)
      .select("id, title, body, tag, pinned, created_at")
      .single();

    if (error || !data) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Failed to update note: ${error?.message ?? "not found"}`,
          },
        ],
      };
    }

    const note = {
      id: String(data.id),
      title: String(data.title),
      body: String(data.body ?? ""),
      tag: String(data.tag ?? "general"),
      pinned: Boolean(data.pinned),
      created_at: String(data.created_at),
    };

    return {
      content: [
        {
          type: "text",
          text: `${note.pinned ? "Pinned" : "Unpinned"} "${note.title}".`,
        },
      ],
      structuredContent: { note },
    };
  }
);

export const deleteNote = server.tool(
  {
    name: "delete-note",
    title: "Delete note",
    description: "Delete one of your notes in Postgres (enforced by RLS).",
    inputSchema: z.object({
      id: z.string().uuid().describe("Note UUID"),
    }),
    outputSchema: z.object({ deletedId: z.string() }),
    annotations: { destructiveHint: true },
  },
  async ({ id }, ctx) => {
    const supabase = createUserSupabaseClient(config, ctx.auth.accessToken);
    const { error } = await supabase.from("notes").delete().eq("id", id);

    if (error) {
      return {
        isError: true,
        content: [{ type: "text", text: `Failed to delete note: ${error.message}` }],
      };
    }

    return {
      content: [{ type: "text", text: `Deleted note ${id}.` }],
      structuredContent: { deletedId: id },
    };
  }
);

export const searchNotes = server.tool(
  {
    name: "search-notes",
    title: "Search notes (no UI)",
    description:
      "List, filter, or search the authenticated user's notes directly as structured data without opening a UI view. Use this for headless agent note lookup, filtering by tag/pinned state, or text search.",
    inputSchema: z.object({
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
    }),
    outputSchema: z.object({
      total: z.number(),
      notes: z.array(noteDetailSchema),
    }),
    annotations: { readOnlyHint: true },
  },
  async ({ query, tag, pinnedOnly, limit = 25 }, ctx) => {
    const supabase = createUserSupabaseClient(config, ctx.auth.accessToken);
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
      return {
        isError: true,
        content: [{ type: "text", text: `Failed to search notes: ${error.message}` }],
      };
    }

    let notes = (data ?? []).map((row) =>
      mapNoteDetail(row as Record<string, unknown>)
    );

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
      content: [{ type: "text", text }],
      structuredContent: { total, notes: sliced },
    };
  }
);

export const getNote = server.tool(
  {
    name: "get-note",
    title: "Get note (no UI)",
    description:
      "Fetch a single note by its UUID directly without rendering a UI view (enforced by RLS).",
    inputSchema: z.object({
      id: z.string().uuid().describe("Note UUID"),
    }),
    outputSchema: z.object({ note: noteDetailSchema }),
    annotations: { readOnlyHint: true },
  },
  async ({ id }, ctx) => {
    const supabase = createUserSupabaseClient(config, ctx.auth.accessToken);
    const { data, error } = await supabase
      .from("notes")
      .select("id, title, body, tag, pinned, created_at, updated_at")
      .eq("id", id)
      .maybeSingle();

    if (error) {
      return {
        isError: true,
        content: [{ type: "text", text: `Failed to fetch note: ${error.message}` }],
      };
    }
    if (!data) {
      return {
        isError: true,
        content: [{ type: "text", text: `Note ${id} not found.` }],
      };
    }

    const note = mapNoteDetail(data as Record<string, unknown>);
    return {
      content: [
        {
          type: "text",
          text: `${note.pinned ? "[PINNED] " : ""}**${note.title}** (#${note.tag})\n\n${note.body || "(empty)"}`,
        },
      ],
      structuredContent: { note },
    };
  }
);

export const updateNote = server.tool(
  {
    name: "update-note",
    title: "Update note (no UI)",
    description:
      "Edit an existing note's title, body, tag, and/or pinned state directly without a UI (enforced by RLS). Pass `appendBody` to append text to the existing body instead of replacing it.",
    inputSchema: z.object({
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
    }),
    outputSchema: z.object({ note: noteDetailSchema }),
  },
  async ({ id, title, body, appendBody, tag, pinned }, ctx) => {
    if (
      title === undefined &&
      body === undefined &&
      appendBody === undefined &&
      tag === undefined &&
      pinned === undefined
    ) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Provide at least one field to update: title, body, appendBody, tag, or pinned.",
          },
        ],
      };
    }

    if (body !== undefined && appendBody !== undefined) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Specify either `body` or `appendBody`, not both.",
          },
        ],
      };
    }

    const supabase = createUserSupabaseClient(config, ctx.auth.accessToken);
    const patch: Record<string, unknown> = {};

    if (title !== undefined) {
      const trimmed = title.trim();
      if (!trimmed) {
        return {
          isError: true,
          content: [{ type: "text", text: "Title cannot be empty." }],
        };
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
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to load note: ${readErr.message}` }],
        };
      }
      if (!existing) {
        return {
          isError: true,
          content: [{ type: "text", text: `Note ${id} not found.` }],
        };
      }
      const prevBody = String(existing.body ?? "");
      const combined = prevBody
        ? `${prevBody}\n${appendBody.trim()}`
        : appendBody.trim();
      if (combined.length > 4000) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Updated body exceeds the 4000 character limit.",
            },
          ],
        };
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
      return {
        isError: true,
        content: [{ type: "text", text: `Failed to update note: ${error.message}` }],
      };
    }
    if (!data) {
      return {
        isError: true,
        content: [{ type: "text", text: `Note ${id} not found.` }],
      };
    }

    const note = mapNoteDetail(data as Record<string, unknown>);
    return {
      content: [
        {
          type: "text",
          text: `Updated note "${note.title}" (#${note.tag}${note.pinned ? ", pinned" : ""}).`,
        },
      ],
      structuredContent: { note },
    };
  }
);

export const listTags = server.tool(
  {
    name: "list-tags",
    title: "List note tags (no UI)",
    description:
      "Return all tags used across the authenticated user's notes along with total and pinned counts, without rendering a UI view.",
    outputSchema: z.object({
      totalNotes: z.number(),
      tags: z.array(
        z.object({
          tag: z.string(),
          count: z.number(),
          pinnedCount: z.number(),
        })
      ),
    }),
    annotations: { readOnlyHint: true },
  },
  async (_params, ctx) => {
    const supabase = createUserSupabaseClient(config, ctx.auth.accessToken);
    const { data, error } = await supabase
      .from("notes")
      .select("tag, pinned");

    if (error) {
      return {
        isError: true,
        content: [{ type: "text", text: `Failed to list tags: ${error.message}` }],
      };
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
      content: [{ type: "text", text }],
      structuredContent: { totalNotes, tags },
    };
  }
);

export const getUserInfo = server.tool(
  {
    name: "get-user-info",
    title: "Get user info",
    description:
      "Return the verified Supabase user identity and OAuth metadata for the caller.",
    outputSchema: getUserInfoOutputSchema,
    annotations: { readOnlyHint: true },
  },
  async (_params, ctx) => {
    const data = {
      id: ctx.auth.user.id,
      email: ctx.auth.user.email ?? null,
      name: ctx.auth.user.name ?? null,
      role: ctx.auth.user.role ?? null,
      aal: ctx.auth.user.aal ?? null,
      sessionId: ctx.auth.user.sessionId ?? null,
      scopes: ctx.auth.scopes,
      expiresAt: ctx.auth.expiresAt,
      resource: ctx.auth.resource?.href ?? null,
    };

    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  }
);

// Public OAuth consent & sign-in routes hosted directly on Supabase Compute
const authHandler = createAuthHandler({
  supabaseUrl: config.supabaseUrl,
  publishableKey: config.publishableKey,
  publicBasePath: config.publicBasePath,
});
server.all("/auth/*", (c) => authHandler(c.req.raw));
if (config.publicBasePath) {
  server.all(`${config.publicBasePath}/auth/*`, (c) => authHandler(c.req.raw));
}

export default server;
