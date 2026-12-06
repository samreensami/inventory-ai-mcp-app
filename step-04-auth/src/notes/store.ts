import { env } from "cloudflare:workers";
import type { Note, NoteSummary } from "./schema";

// All reads and writes of notes go through this file, so the tools never
// touch KV directly and the storage layout lives in one place.
//
// Layout in the NOTES namespace:
//   note:<sortKey>:<id>  ->  the full note as JSON, with a small summary in metadata
//   id:<id>              ->  <sortKey>, so get_note and delete_note can find the note
//
// KV lists keys in alphabetical order. The sortKey counts DOWN as time goes on,
// so the newest note sorts first and list_notes shows newest first.

const PREVIEW_LENGTH = 100;
// Larger than any Date.now() for centuries, so the subtraction never goes negative.
const MAX_TIME = 9_999_999_999_999;

type SummaryMetadata = Omit<NoteSummary, "id">;

function sortKeyFor(createdAtMs: number): string {
  return String(MAX_TIME - createdAtMs).padStart(13, "0");
}

function preview(text: string): string {
  return text.length <= PREVIEW_LENGTH ? text : `${text.slice(0, PREVIEW_LENGTH - 1)}…`;
}

export async function createNote(input: Pick<Note, "account" | "kind" | "text">): Promise<Note> {
  const now = Date.now();
  const note: Note = {
    id: `note_${crypto.randomUUID()}`,
    ...input,
    createdAt: new Date(now).toISOString(),
  };
  const sortKey = sortKeyFor(now);
  const metadata: SummaryMetadata = {
    account: note.account,
    kind: note.kind,
    createdAt: note.createdAt,
    preview: preview(note.text),
  };

  await env.NOTES.put(`note:${sortKey}:${note.id}`, JSON.stringify(note), { metadata });
  await env.NOTES.put(`id:${note.id}`, sortKey);
  return note;
}

export async function getNote(id: string): Promise<Note | null> {
  const sortKey = await env.NOTES.get(`id:${id}`);
  if (sortKey === null) return null;
  return env.NOTES.get<Note>(`note:${sortKey}:${id}`, "json");
}

/** Returns true if the note existed and is now deleted. */
export async function deleteNote(id: string): Promise<boolean> {
  const sortKey = await env.NOTES.get(`id:${id}`);
  if (sortKey === null) return false;
  await env.NOTES.delete(`note:${sortKey}:${id}`);
  await env.NOTES.delete(`id:${id}`);
  return true;
}

export async function listNotes(
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  // The summary is in each key's metadata, so one list call is enough:
  // we never read every note just to show a page.
  const page = await env.NOTES.list<SummaryMetadata>({ prefix: "note:", limit, cursor });
  const notes: NoteSummary[] = [];
  for (const key of page.keys) {
    if (!key.metadata) continue;
    const id = key.name.slice(key.name.lastIndexOf(":") + 1);
    notes.push({ id, ...key.metadata });
  }
  return page.list_complete ? { notes } : { notes, nextCursor: page.cursor };
}
