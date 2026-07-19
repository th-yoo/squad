// src/gateway/tail.ts
import { open } from "node:fs/promises";

export interface TailResult { lines: unknown[]; offset: number; }

/**
 * Read newline-terminated JSONL lines from byte `offset`. Offsets are BYTES and the line split is
 * done on the raw Buffer (0x0A), so multibyte JSON never gets torn by string indexing. A partial
 * trailing line stays unconsumed. size < offset (rotated/replaced file) → restart from 0.
 */
export async function readNew(path: string, offset: number): Promise<TailResult> {
  const fh = await open(path, "r");
  try {
    const size = (await fh.stat()).size;
    let from = offset;
    if (size < from) from = 0;
    if (size === from) return { lines: [], offset: from };
    const buf = Buffer.alloc(size - from);
    // honor the actual bytesRead — a single read() is not guaranteed to fill the buffer
    const { bytesRead } = await fh.read(buf, 0, buf.length, from);
    const data = buf.subarray(0, bytesRead);
    const lastNl = data.lastIndexOf(0x0a);
    if (lastNl === -1) return { lines: [], offset: from };
    const lines: unknown[] = [];
    for (const l of data.subarray(0, lastNl).toString("utf8").split("\n")) {
      const t = l.trim();
      if (!t) continue;
      try { lines.push(JSON.parse(t)); } catch { /* torn or non-JSON line — skip */ }
    }
    return { lines, offset: from + lastNl + 1 };
  } finally { await fh.close(); }
}
