// The model's working notes: what it found and decided that it will need again. Tool output gets cleared as a
// conversation grows; the notes stay in view (at the end of what the model reads) and last into later turns, so a
// file read once needn't be read again to remember what it offers.

import { fail, ok, type Tool } from "./types.ts";

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v.trim() ? [v] : []);

export const workingNotesTool: Tool = {
  name: "working_notes",
  description:
    "Your working notes for this conversation: what you found or decided that you will need again, such as what a file offers (its exports, the lines that matter), how the project does something, a decision and its reason, what is done and what is next. Tool output is cleared as the conversation grows; your notes stay in view at the end of the conversation and last into later turns. add: a note, or a list of notes, each short and on its own. drop: ids of notes that are done or no longer true (like n3). Both can go in one call.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      add: { type: "array", items: { type: "string" }, description: "Notes to keep, each short and on its own" },
      drop: { type: "array", items: { type: "string" }, description: "Ids of notes to drop, like n3" },
    },
  },
  async run(args, ctx) {
    if (!ctx.memory?.updateNotes) return fail("There are no working notes in this session.");
    const add = list(args.add);
    const drop = list(args.drop);
    if (!add.length && !drop.length) return fail("Give a note to add, or ids of notes to drop.");
    const r = ctx.memory.updateNotes({ add, drop });
    return r.ok ? ok(r.text) : fail(r.text);
  },
};
