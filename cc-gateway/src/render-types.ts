// Trimmed from src/gateway/types.ts — the only symbol the vendored render.ts needs.
/** One renderable unit extracted from a transcript line. */
export type RenderAction =
  | { type: "text"; text: string }   // assistant prose — posted in full
  | { type: "tool"; line: string };  // one-liner, batched into a per-turn message
