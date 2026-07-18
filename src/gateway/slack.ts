/** Raw-enough inbound event: subtype/bot_id ride along so the shouldBridge policy can see them; ts is
 *  the message timestamp, used to react to it (acknowledgment). */
export interface InboundMsg { channelName: string; user: string; text: string; ts?: string; subtype?: string; bot_id?: string; }

export interface SlackPort {
  start(): Promise<void>;
  post(channelName: string, text: string): Promise<string>;
  update(channelName: string, ts: string, text: string): Promise<void>;
  deleteMessage(channelName: string, ts: string): Promise<void>; // remove a message the gateway posted
  react(channelName: string, ts: string, emoji: string): Promise<void>; // add an emoji reaction to a message
  unreact(channelName: string, ts: string, emoji: string): Promise<void>; // remove a reaction (for the ⏳→✅ swap)
  onMessage(cb: (m: InboundMsg) => void): void;
  ensureChannel(name: string): Promise<string>; // create-if-missing + self-join; returns channel id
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

/**
 * Bridge only plain, non-bot, non-edited messages with text from a real user. The allowlist gates
 * WHICH users: `["*"]` allows any human (bot/subtype still rejected — no echo loop), a list of ids
 * allows exactly those, and an empty list denies all.
 */
export function shouldBridge(
  ev: { subtype?: string; bot_id?: string; user?: string; text?: string }, allowUsers: string[],
): boolean {
  if (ev.bot_id || ev.subtype) return false;
  if (!ev.user) return false;
  if (typeof ev.text !== "string" || ev.text.length === 0) return false;
  return allowUsers.includes("*") || allowUsers.includes(ev.user);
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
        for (const cb of cbs) cb({ channelName: name, user: event.user ?? "", text: event.text ?? "", ts: event.ts, subtype: event.subtype, bot_id: event.bot_id });
      });
      await app.start();
      let cursor: string | undefined;
      do {
        const r = await app.client.conversations.list({ types: "public_channel,private_channel", limit: 200, cursor });
        for (const c of r.channels ?? []) if (c.is_member) { idByName.set(c.name, c.id); nameById.set(c.id, c.name); }
        cursor = r.response_metadata?.next_cursor || undefined;
      } while (cursor);
    },
    // Idempotent provisioning: create the public channel if missing (the bot auto-joins channels it
    // creates), else adopt the existing one. A pre-existing channel the bot isn't in needs a join —
    // which requires the channels:join scope; without it we surface a clear, actionable error rather
    // than a later opaque "not a member" on the first post.
    async ensureChannel(name) {
      const known = idByName.get(name);
      if (known) return known; // already resolved as a member at start()

      // Create the channel — the bot is automatically a member of channels it creates.
      try {
        const id = (await app.client.conversations.create({ name })).channel?.id as string | undefined;
        if (!id) throw new Error(`create #${name} returned no channel id`);
        idByName.set(name, id); nameById.set(id, name);
        return id;
      } catch (e: any) {
        if (e?.data?.error !== "name_taken") throw e;
      }

      // Already exists: find it and confirm membership BEFORE reporting success — a channel we can
      // see but aren't in must be joined, and a join failure (e.g. missing channels:join) is a real,
      // surfaced error, never a silently-cached bogus mapping.
      let found: { id: string; isMember: boolean } | undefined;
      let cursor: string | undefined;
      do {
        const r = await app.client.conversations.list({ types: "public_channel,private_channel", limit: 200, cursor });
        for (const c of r.channels ?? []) if (c.name === name) found = { id: c.id, isMember: !!c.is_member };
        cursor = found ? undefined : (r.response_metadata?.next_cursor || undefined);
      } while (cursor);
      if (!found) throw new Error(`could not ensure #${name}: it exists but isn't visible to the bot (private channel? /invite the bot)`);
      if (!found.isMember) {
        try { await app.client.conversations.join({ channel: found.id }); }
        catch (e: any) { throw new Error(`#${name} exists but the bot is not a member and could not join (${e?.data?.error ?? String(e)}) — grant channels:join or /invite the bot`); }
      }
      idByName.set(name, found.id); nameById.set(found.id, name);
      return found.id;
    },
    async post(channelName, text) {
      const r = await app.client.chat.postMessage({ channel: idOf(channelName), text });
      return r.ts as string;
    },
    async update(channelName, ts, text) {
      await app.client.chat.update({ channel: idOf(channelName), ts, text });
    },
    async deleteMessage(channelName, ts) {
      await app.client.chat.delete({ channel: idOf(channelName), ts });
    },
    async react(channelName, ts, emoji) {
      try { await app.client.reactions.add({ channel: idOf(channelName), timestamp: ts, name: emoji }); }
      catch (e: any) { if (e?.data?.error !== "already_reacted") throw e; } // idempotent
    },
    async unreact(channelName, ts, emoji) {
      try { await app.client.reactions.remove({ channel: idOf(channelName), timestamp: ts, name: emoji }); }
      catch (e: any) { if (e?.data?.error !== "no_reaction") throw e; } // idempotent — already gone is fine
    },
    onMessage(cb) { cbs.push(cb); },
  };
}
