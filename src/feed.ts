import type { Message } from "./types.ts";

// Shared feed formatting, used by both the tmux delivery path (deliver.ts) and the goose-acp path
// (acp.ts). Kept here so neither imports the other (acyclic graph: deliver→feed, acp→feed).

export const FEED_CAP = 20; // max messages per delivery — bounds a backlog flood; the rest go next tick

/** Render a batch of room messages into one delivered block, with a reply hint. `me` is the recipient. */
export function fmt(room: string, feed: Message[], me: string): string {
  const flat = (s: unknown) => String(s).replace(/\s*\n\s*/g, " ").trim();
  const line = (m: Message) => {
    const who = m.to?.length ? `${m.senderId}→${m.to.join(",")}` : m.senderId; // mark a scoped (--to) message
    return `${who}: ${flat((m.content as any)?.text ?? JSON.stringify(m.content))}`;
  };
  // Smart reply-hint: if the latest message was scoped (--to), suggest replying back to the same
  // thread (sender + other recipients, minus me) so a directed exchange stays directed — instead of
  // the agent broadcasting its reply to the whole room. Broadcast messages keep a broadcast hint.
  const last = feed[feed.length - 1]!;
  const audience = last.to?.length ? [...new Set([last.senderId, ...last.to])].filter((id) => id !== me) : [];
  const hint = audience.length
    ? `**Specify recipients with --to** or it broadcasts to the whole room: squad msg send ${room} "…" --to ${audience.join(",")}`
    : `(reply: squad msg send ${room} "…")`;
  return feed.length === 1
    ? `[squad #${room}] ${line(feed[0]!)}  ${hint}`
    : `[squad #${room}] ${feed.length} new — ${feed.map(line).join(" ¶ ")}  ${hint}`;
}
