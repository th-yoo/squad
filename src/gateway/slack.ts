/** Raw-enough inbound event: subtype/bot_id ride along so the shouldBridge policy can see them. */
export interface InboundMsg { channelName: string; user: string; text: string; subtype?: string; bot_id?: string; }

export interface SlackPort {
  start(): Promise<void>;
  post(channelName: string, text: string): Promise<string>;
  update(channelName: string, ts: string, text: string): Promise<void>;
  onMessage(cb: (m: InboundMsg) => void): void;
}

/** Split for Slack's message limit, preferring the last newline within each window. */
export function chunkText(text: string, max = 3900): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const nl = window.lastIndexOf("\n");
    const cutAt = nl > 0 ? nl : max;
    out.push(rest.slice(0, cutAt));
    rest = rest.slice(nl > 0 ? cutAt + 1 : cutAt);
  }
  out.push(rest);
  return out;
}

/** Bridge only plain, non-bot, non-edited messages from allowlisted users. Empty allowlist = deny all. */
export function shouldBridge(
  ev: { subtype?: string; bot_id?: string; user?: string; text?: string }, allowUsers: string[],
): boolean {
  if (ev.bot_id || ev.subtype) return false;
  if (!ev.user || !allowUsers.includes(ev.user)) return false;
  return typeof ev.text === "string" && ev.text.length > 0;
}

/**
 * Thin bolt wrapper (untested; validated by manual smoke). Socket Mode = outbound WSS only — the
 * Mac needs no public IP. Channel name↔id resolved once at start from conversations the bot is in.
 */
export function makeBoltSlack(botToken: string, appToken: string): SlackPort {
  // Lazy import keeps @slack/bolt out of every non-gateway code path.
  let app: any;
  const idByName = new Map<string, string>();
  const nameById = new Map<string, string>();
  const cbs: Array<(m: InboundMsg) => void> = [];
  const idOf = (name: string): string => {
    const id = idByName.get(name);
    if (!id) throw new Error(`gateway not a member of #${name} (invite the bot and restart)`);
    return id;
  };
  return {
    async start() {
      const { App } = await import("@slack/bolt");
      app = new App({ token: botToken, appToken, socketMode: true });
      app.event("message", async ({ event }: { event: any }) => {
        const name = nameById.get(event.channel);
        if (!name) return;
        for (const cb of cbs) cb({ channelName: name, user: event.user ?? "", text: event.text ?? "", subtype: event.subtype, bot_id: event.bot_id });
      });
      await app.start();
      let cursor: string | undefined;
      do {
        const r = await app.client.conversations.list({ types: "public_channel,private_channel", limit: 200, cursor });
        for (const c of r.channels ?? []) if (c.is_member) { idByName.set(c.name, c.id); nameById.set(c.id, c.name); }
        cursor = r.response_metadata?.next_cursor || undefined;
      } while (cursor);
    },
    async post(channelName, text) {
      const r = await app.client.chat.postMessage({ channel: idOf(channelName), text });
      return r.ts as string;
    },
    async update(channelName, ts, text) {
      await app.client.chat.update({ channel: idOf(channelName), ts, text });
    },
    onMessage(cb) { cbs.push(cb); },
  };
}
