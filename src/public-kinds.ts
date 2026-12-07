/**
 * Public kinds: profiles (kind 0) and relay lists (kind 10002).
 *
 * The relay is private by default (PRIVATE-BY-DEFAULT.md). These two kinds are the deliberate exception: they are
 * public by nature (every Nostr client reads them to show who a key is and where to find it), so any pubkey may
 * write its OWN (the signature proves authorship) and anyone may read them, with no NIP-42 AUTH. Both are
 * replaceable (NIP-16), so storage holds at most one of each per pubkey.
 */
export const PROFILE_KIND = 0;
export const RELAY_LIST_KIND = 10002;
export const PUBLIC_KINDS: Set<number> = new Set([PROFILE_KIND, RELAY_LIST_KIND]);

/** Writes of public kinds per WebSocket connection per minute (fresh keys are free, so the pubkey bucket alone is not enough). */
export const PUBLIC_WRITES_PER_CONN_PER_MIN = 10;
/** Kind 10002: at most this many relay tags. */
export const RELAY_LIST_MAX_TAGS = 30;
/** Kind 0 fields that, when present, must be http(s) URLs (NIP-01 / NIP-24). */
const URL_FIELDS = ['picture', 'banner', 'website'];
const MAX_URL = 1024;

export function isPublicKind(kind: number): boolean {
  return PUBLIC_KINDS.has(kind);
}

/** A REQ that only asks for public kinds can be served without AUTH. Every filter must name kinds, all public. */
export function isPublicOnlyRequest(filters: Array<{ kinds?: number[] }>): boolean {
  return filters.length > 0 && filters.every(f => Array.isArray(f.kinds) && f.kinds.length > 0 && f.kinds.every(isPublicKind));
}

function httpUrl(v: unknown): boolean {
  if (typeof v !== 'string' || v.length > MAX_URL) return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Shape checks for public kinds. Returns an OK-message reason (NIP-01 prefix) or null when the event is fine. */
export function publicEventError(event: { kind: number; content: string; tags: string[][] }): string | null {
  if (event.kind === PROFILE_KIND) {
    let meta: unknown;
    try {
      meta = JSON.parse(event.content);
    } catch {
      return 'invalid: kind 0 content must be a JSON object';
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return 'invalid: kind 0 content must be a JSON object';
    const m = meta as Record<string, unknown>;
    for (const k of URL_FIELDS) {
      if (m[k] !== undefined && m[k] !== '' && !httpUrl(m[k])) return `invalid: kind 0 ${k} must be an http(s) URL`;
    }
    return null;
  }
  if (event.kind === RELAY_LIST_KIND) {
    const r = event.tags.filter(t => t[0] === 'r');
    if (r.length !== event.tags.length) return 'invalid: kind 10002 takes only r tags';
    if (r.length > RELAY_LIST_MAX_TAGS) return `invalid: kind 10002 allows at most ${RELAY_LIST_MAX_TAGS} relays`;
    for (const t of r) {
      let u: URL;
      try {
        u = new URL(t[1] ?? '');
      } catch {
        return 'invalid: kind 10002 r tag must be a ws(s) URL';
      }
      if (u.protocol !== 'wss:' && u.protocol !== 'ws:') return 'invalid: kind 10002 r tag must be a ws(s) URL';
      if (t[2] !== undefined && t[2] !== 'read' && t[2] !== 'write') return 'invalid: kind 10002 marker must be read or write';
    }
    return null;
  }
  return null;
}
