import "@/index.css";

import { useEffect, useState } from "react";
import {
  DataLLM,
  type CallToolResponse,
  useRegisterViewTool,
  useSendFollowUpMessage,
  useUser,
} from "skybridge/web";
import { z } from "zod";

import { useCallTool, useToolInfo } from "@/tool-hooks.js";

interface NoteItem {
  id: string;
  title: string;
  body: string;
  tag: string;
  pinned: boolean;
  created_at: string;
}

const TAG_OPTIONS = ["general", "work", "idea", "todo"] as const;

const sortNotes = (items: NoteItem[]) =>
  [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.created_at.localeCompare(a.created_at);
  });

// Tool errors come back as `isError` results, not rejections.
function toolErrorText(res: CallToolResponse): string | null {
  if (!res.isError) return null;
  const first = res.content[0];
  return first?.type === "text" ? first.text : "Tool call failed";
}

export default function ShowNotes() {
  const view = useToolInfo<"show_notes">();
  const { theme } = useUser();
  const sendFollowUp = useSendFollowUpMessage();

  const createNote = useCallTool("create-note");
  const togglePin = useCallTool("toggle-pin-note");
  const deleteNote = useCallTool("delete-note");
  const refreshNotes = useCallTool("search-notes");

  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [selectedTag, setSelectedTag] = useState<string>("all");
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [tag, setTag] = useState<string>("general");
  const [actionError, setActionError] = useState<string | null>(null);

  const output = view.isSuccess ? view.output : null;
  useEffect(() => {
    if (output) {
      setNotes(output.notes);
      if (output.filterTag) {
        setSelectedTag(output.filterTag);
      }
    }
  }, [output]);

  useRegisterViewTool(
    {
      name: "highlight-note",
      description: "Highlight a specific note card in the Notes Board view",
      inputSchema: { id: z.string() },
    },
    ({ id }) => {
      setHighlightedId(id);
      return { content: [{ type: "text", text: `Highlighted note ${id}` }] };
    }
  );

  const root =
    theme === "dark"
      ? "dark p-4 font-sans bg-neutral-950 text-neutral-100"
      : "p-4 font-sans bg-white text-neutral-900";

  if (!output) {
    return (
      <div className={root}>
        <p className="mb-3 text-sm text-neutral-500">
          Loading your RLS-protected notes from Supabase Postgres…
        </p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-24 animate-pulse rounded-lg bg-neutral-200 dark:bg-neutral-800"
            />
          ))}
        </div>
      </div>
    );
  }

  const user = output.user;
  const availableTags = Array.from(
    new Set([...TAG_OPTIONS, ...notes.map((n) => n.tag)])
  );
  const visibleNotes =
    selectedTag === "all"
      ? notes
      : notes.filter((n) => n.tag === selectedTag);

  async function runAction<T extends CallToolResponse>(
    fallback: string,
    action: () => Promise<T>,
    onSuccess: (res: T) => void
  ) {
    setActionError(null);
    try {
      const res = await action();
      const error = toolErrorText(res);
      if (error) {
        setActionError(error);
      } else {
        onSuccess(res);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : fallback);
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    await runAction(
      "Failed to create note",
      () =>
        createNote.callToolAsync({ title: title.trim(), body: body.trim(), tag }),
      (res) => {
        const created = res.structuredContent.note;
        setNotes((prev) => sortNotes([created, ...prev]));
        setTitle("");
        setBody("");
      }
    );
  }

  async function handleTogglePin(note: NoteItem) {
    await runAction(
      "Failed to update note",
      () => togglePin.callToolAsync({ id: note.id, pinned: !note.pinned }),
      (res) => {
        const updated = res.structuredContent.note;
        setNotes((prev) =>
          sortNotes(prev.map((n) => (n.id === updated.id ? updated : n)))
        );
      }
    );
  }

  async function handleDelete(id: string) {
    await runAction(
      "Failed to delete note",
      () => deleteNote.callToolAsync({ id }),
      () => setNotes((prev) => prev.filter((n) => n.id !== id))
    );
  }

  async function handleRefresh() {
    await runAction(
      "Failed to refresh",
      () => refreshNotes.callToolAsync({}),
      (res) => setNotes(res.structuredContent.notes)
    );
  }

  return (
    <div className={root}>
      <DataLLM
        content={`User ${user.label} is viewing ${visibleNotes.length} notes (filter: ${selectedTag}).`}
      />

      <header className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-neutral-200 pb-3 dark:border-neutral-800">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="m-0 text-base font-semibold">Supabase Notes Board</h2>
            <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
              RLS · Compute
            </span>
          </div>
          <p className="m-0 mt-0.5 text-xs text-neutral-500">
            Signed in as {user.label} · {notes.length} total note
            {notes.length === 1 ? "" : "s"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={refreshNotes.isPending}
            className="rounded-md border border-neutral-300 px-2.5 py-1 text-xs font-medium hover:bg-neutral-100 disabled:opacity-50 dark:border-neutral-700 dark:hover:bg-neutral-800"
          >
            {refreshNotes.isPending ? "Refreshing…" : "Refresh"}
          </button>
          <button
            type="button"
            onClick={() =>
              void sendFollowUp(
                "Summarize my pinned and recent notes and suggest next actions."
              )
            }
            className="rounded-md bg-emerald-500 px-2.5 py-1 text-xs font-semibold text-emerald-950 hover:bg-emerald-400"
          >
            Summarize with AI
          </button>
        </div>
      </header>

      <form
        onSubmit={(e) => void handleCreate(e)}
        className="mb-4 rounded-lg border border-neutral-200 bg-neutral-50 p-3 dark:border-neutral-800 dark:bg-neutral-900"
      >
        <div className="mb-2 flex flex-wrap gap-2">
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="New note title…"
            className="min-w-44 flex-1 rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-950"
            required
          />
          <select
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            aria-label="Tag"
            className="rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-950"
          >
            {TAG_OPTIONS.map((t) => (
              <option key={t} value={t}>
                #{t}
              </option>
            ))}
          </select>
          <button
            type="submit"
            disabled={createNote.isPending || !title.trim()}
            className="rounded-md bg-neutral-900 px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-900"
          >
            {createNote.isPending ? "Saving…" : "Add Note"}
          </button>
        </div>
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Optional details…"
          rows={2}
          className="w-full resize-none rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-950"
        />
      </form>

      <div className="mb-3 flex flex-wrap gap-1.5">
        {["all", ...availableTags].map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setSelectedTag(t)}
            className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
              selectedTag === t
                ? "bg-emerald-500 text-emerald-950"
                : "border border-neutral-300 text-neutral-600 hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
            }`}
          >
            {t === "all" ? "All" : `#${t}`}
          </button>
        ))}
      </div>

      {actionError && (
        <p className="mb-3 text-xs text-red-500" role="alert">
          {actionError}
        </p>
      )}

      {visibleNotes.length === 0 ? (
        <div className="rounded-lg border border-dashed border-neutral-300 p-6 text-center text-sm text-neutral-500 dark:border-neutral-700">
          No notes yet. Add one above — it writes directly to Supabase Postgres
          under your OAuth user’s RLS policy.
        </div>
      ) : (
        <ul className="m-0 grid list-none grid-cols-1 gap-2.5 p-0 sm:grid-cols-2">
          {visibleNotes.map((note) => (
            <li
              key={note.id}
              className={`flex flex-col justify-between gap-2 rounded-lg border p-3 ${
                highlightedId === note.id
                  ? "border-emerald-500 ring-2 ring-emerald-500/40"
                  : "border-neutral-200 dark:border-neutral-800"
              }`}
            >
              <div>
                <div className="mb-1 flex items-start justify-between gap-2">
                  <strong className="text-sm font-semibold">{note.title}</strong>
                  <span className="shrink-0 rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
                    #{note.tag}
                  </span>
                </div>
                {note.body && (
                  <p className="m-0 text-xs whitespace-pre-wrap text-neutral-600 dark:text-neutral-400">
                    {note.body}
                  </p>
                )}
              </div>
              <div className="flex items-center justify-between border-t border-neutral-100 pt-2 dark:border-neutral-800">
                <span className="text-[11px] text-neutral-400">
                  {note.pinned ? "Pinned" : "Note"}
                </span>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleTogglePin(note)}
                    className="rounded border border-neutral-300 px-2 py-0.5 text-[11px] hover:bg-neutral-100 dark:border-neutral-700 dark:hover:bg-neutral-800"
                  >
                    {note.pinned ? "Unpin" : "Pin"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(note.id)}
                    className="rounded border border-red-300 px-2 py-0.5 text-[11px] text-red-600 hover:bg-red-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950"
                  >
                    Delete
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
