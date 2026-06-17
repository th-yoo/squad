/**
 * v2 trust model (spec §5): single trusted host, localhost-only, no tokens.
 * Identity is self-asserted via the X-Squad-Agent header and trusted as-is.
 */
export function resolveAgent(headers: Headers): string | null {
  const v = headers.get("x-squad-agent");
  const id = v?.trim();
  return id ? id : null;
}
