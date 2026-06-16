/**
 * v2 trust model (spec §5): single trusted host, localhost-only, no tokens.
 * Identity is self-asserted via the X-A2A-Agent header and trusted as-is.
 */
export function resolveAgent(headers: Headers): string | null {
  const v = headers.get("x-a2a-agent");
  const id = v?.trim();
  return id ? id : null;
}
