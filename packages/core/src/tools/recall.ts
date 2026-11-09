import { fail, ok, type Tool } from "./types.ts";

export const recallTool: Tool = {
  name: "recall",
  description:
    "Look up earlier parts of this conversation that were summarized or cleared to save space. Give a query to search (words that must all appear), or an id to open: m12 for a message, s3 for a summary. Only searches this conversation.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Words to search for" },
      id: { type: "string", description: "A message id like m12 or a summary id like s3" },
    },
  },
  async run(args, ctx) {
    if (!ctx.memory) return fail("There is no conversation memory in this session.");
    if (!args.query && !args.id) return fail("Give a query or an id.");
    return ok(ctx.memory.recall({ query: args.query as string | undefined, id: args.id as string | undefined }));
  },
};
