/** Raw-enough inbound event: subtype/bot_id ride along so the shouldBridge policy can see them; ts is
 *  the message timestamp, used to react to it (acknowledgment). */
export interface InboundMsg { channelName: string; user: string; text: string; ts?: string; subtype?: string; bot_id?: string; }

/** A message the user sent in the bot's Assistant (Agents & AI Apps) DM thread. `imChannel` is the
 *  DM channel id, `threadTs` the assistant thread. `contextChannelName` is the channel the user was
 *  viewing when they used the assistant (Slack thread-context, resolved id→name), for hybrid routing. */
export interface AssistantInbound { imChannel: string; threadTs: string; user: string; text: string; contextChannelName?: string; }
/** Fired when the user opens a new assistant thread — the cue to offer per-project suggested prompts. */
export interface AssistantThreadStarted { imChannel: string; threadTs: string; contextChannelName?: string; }

export interface SlackPort {
  start(): Promise<void>;
  post(channelName: string, text: string): Promise<string>;
  update(channelName: string, ts: string, text: string): Promise<void>;
  deleteMessage(channelName: string, ts: string): Promise<void>; // remove a message the gateway posted
  react(channelName: string, ts: string, emoji: string): Promise<void>; // add an emoji reaction to a message
  unreact(channelName: string, ts: string, emoji: string): Promise<void>; // remove a reaction (for the ⏳→✅ swap)
  onMessage(cb: (m: InboundMsg) => void): void;
  ensureChannel(name: string): Promise<string>; // create-if-missing + self-join; returns channel id
  // --- Assistant DM surface ---
  postThread(imChannel: string, threadTs: string, text: string): Promise<string>; // reply in an assistant thread
  updateThread(imChannel: string, ts: string, text: string): Promise<void>; // edit a thread reply (streaming tool msg)
  setAssistantStatus(imChannel: string, threadTs: string, status: string): Promise<void>; // "" clears the indicator
  setSuggestedPrompts(imChannel: string, threadTs: string, prompts: string[], title?: string): Promise<void>;
  setAssistantTitle(imChannel: string, threadTs: string, title: string): Promise<void>;
  onAssistantThreadStarted(cb: (m: AssistantThreadStarted) => void): void;
  onAssistantMessage(cb: (m: AssistantInbound) => void): void;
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
  const asstMsgCbs: Array<(m: AssistantInbound) => void> = [];
  const asstStartCbs: Array<(m: AssistantThreadStarted) => void> = [];
  const idOf = (name: string): string => {
    const id = idByName.get(name);
    if (!id) throw new Error(`gateway not a member of #${name} (invite the bot and restart)`);
    return id;
  };
  return {
    async start() {
      const { App, Assistant } = await import("@slack/bolt");
      app = new App({ token: botToken, appToken, socketMode: true });
      app.event("message", async ({ event }: { event: any }) => {
        // Assistant-thread DMs also arrive as `message` (channel_type "im"); those are handled by the
        // Assistant middleware below, so skip them here to avoid double-dispatch.
        if (event.channel_type === "im") return;
        const name = nameById.get(event.channel);
        if (!name) return;
        for (const cb of cbs) cb({ channelName: name, user: event.user ?? "", text: event.text ?? "", ts: event.ts, subtype: event.subtype, bot_id: event.bot_id });
      });
      // Agents & AI Apps: the DM assistant surface. Registering the handlers is harmless when the
      // feature/scopes aren't enabled yet — the events simply never fire. Guard it so an incompatible
      // bolt or a registration hiccup can never take down the (independent) channel surface.
      try {
        const assistant = new Assistant({
          threadStarted: async ({ event, saveThreadContext }: any) => {
            try { await saveThreadContext(); } catch { /* context store is best-effort */ }
            const t = event?.assistant_thread ?? {};
            for (const cb of asstStartCbs) cb({ imChannel: t.channel_id, threadTs: t.thread_ts, contextChannelName: nameById.get(t.context?.channel_id) });
          },
          threadContextChanged: async ({ saveThreadContext }: any) => { try { await saveThreadContext(); } catch { /* best-effort */ } },
          userMessage: async ({ message, getThreadContext }: any) => {
            let ctx: any = {};
            try { ctx = (await getThreadContext()) ?? {}; } catch { /* no context */ }
            for (const cb of asstMsgCbs) cb({
              imChannel: message.channel, threadTs: message.thread_ts ?? message.ts,
              user: message.user ?? "", text: message.text ?? "", contextChannelName: ctx.channel_id ? nameById.get(ctx.channel_id) : undefined,
            });
          },
        });
        app.assistant(assistant);
      } catch (e) { console.error("slack-gateway: assistant surface not registered:", (e as Error)?.message); }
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
    async postThread(imChannel, threadTs, text) {
      const r = await app.client.chat.postMessage({ channel: imChannel, thread_ts: threadTs, text });
      return r.ts as string;
    },
    async updateThread(imChannel, ts, text) {
      await app.client.chat.update({ channel: imChannel, ts, text });
    },
    async setAssistantStatus(imChannel, threadTs, status) {
      await app.client.assistant.threads.setStatus({ channel_id: imChannel, thread_ts: threadTs, status });
    },
    async setSuggestedPrompts(imChannel, threadTs, prompts, title) {
      await app.client.assistant.threads.setSuggestedPrompts({
        channel_id: imChannel, thread_ts: threadTs,
        prompts: prompts.map((p) => ({ title: p, message: p })), ...(title ? { title } : {}),
      });
    },
    async setAssistantTitle(imChannel, threadTs, title) {
      await app.client.assistant.threads.setTitle({ channel_id: imChannel, thread_ts: threadTs, title });
    },
    onAssistantThreadStarted(cb) { asstStartCbs.push(cb); },
    onAssistantMessage(cb) { asstMsgCbs.push(cb); },
    onMessage(cb) { cbs.push(cb); },
  };
}
