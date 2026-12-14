/**
 * Pass-through kinds: delivered live, never stored.
 *
 * The relay stores only what its writers publish and is not an index.
 * Ephemeral kinds (20000-29999: NIP-46 signing, Nostr Wallet Connect, the
 * harness stream) already pass through. These regular kinds do too: an event
 * of one of them, from any pubkey with no AUTH, is shape-checked, handed to the
 * clients subscribed right now, and dropped. Nothing is written to D1, so a REQ
 * for them gets EOSE at once and only live events after that.
 *
 *   2003, 2004, 2005   torrents, torrent comments, swarm health (NIP-35)
 *   5000-5999          data vending machine job requests (NIP-90)
 *   6000-6999          data vending machine job results (NIP-90)
 *   7000               data vending machine job feedback (NIP-90)
 *   1063               file metadata (NIP-94)
 *   1311               live stream chat (NIP-53)
 *   9735               zap receipts (NIP-57)
 */

export const TORRENT_KIND = 2003;
export const TORRENT_COMMENT_KIND = 2004;
export const TORRENT_HEALTH_KIND = 2005;
export const FILE_METADATA_KIND = 1063;
export const LIVE_CHAT_KIND = 1311;
export const ZAP_RECEIPT_KIND = 9735;
export const DVM_FEEDBACK_KIND = 7000;

const TORRENT_KINDS: ReadonlySet<number> = new Set([TORRENT_KIND, TORRENT_COMMENT_KIND, TORRENT_HEALTH_KIND]);
const SMALL_KINDS: ReadonlySet<number> = new Set([FILE_METADATA_KIND, LIVE_CHAT_KIND, ZAP_RECEIPT_KIND]);

const isDvmRequest = (k: number) => k >= 5000 && k <= 5999;
const isDvmResult = (k: number) => k >= 6000 && k <= 6999;
const isDvmKind = (k: number) => isDvmRequest(k) || isDvmResult(k) || k === DVM_FEEDBACK_KIND;

/** Frame (bytes) and content (chars) limits per lane. */
export const TORRENT_MAX_MESSAGE = 262_144; // a listing carries a file tag per file
export const TORRENT_MAX_CONTENT = 32_768;
export const DVM_MAX_MESSAGE = 65_536; // job inputs and results can be long text
export const DVM_MAX_CONTENT = 49_152;
export const SMALL_MAX_MESSAGE = 16_384; // a zap receipt embeds its zap request and invoice
export const SMALL_MAX_CONTENT = 8_192;
/** The largest frame any pass-through kind may use. */
export const PASS_THROUGH_MAX_MESSAGE = TORRENT_MAX_MESSAGE;

/** Per connection per minute, on top of the per-pubkey event bucket (fresh keypairs are free). */
export const PASS_THROUGH_EVENTS_PER_CONN_PER_MIN = 30;

export function isPassThroughKind(kind: unknown): kind is number {
  return typeof kind === 'number' && Number.isInteger(kind)
    && (TORRENT_KINDS.has(kind) || SMALL_KINDS.has(kind) || isDvmKind(kind));
}

/** Frame and content limits for a pass-through kind, or null for any other kind. */
export function passThroughLimits(kind: unknown): { frame: number; content: number } | null {
  if (!isPassThroughKind(kind)) return null;
  if (TORRENT_KINDS.has(kind)) return { frame: TORRENT_MAX_MESSAGE, content: TORRENT_MAX_CONTENT };
  if (isDvmKind(kind)) return { frame: DVM_MAX_MESSAGE, content: DVM_MAX_CONTENT };
  return { frame: SMALL_MAX_MESSAGE, content: SMALL_MAX_CONTENT };
}

/** A REQ that only asks for pass-through kinds (or those plus ephemeral kinds) needs no AUTH and reads nothing stored. */
export function isPassThroughOnlyRequest(filters: Array<{ kinds?: number[] }>): boolean {
  return filters.length > 0 && filters.every(f =>
    Array.isArray(f.kinds) && f.kinds.length > 0 && f.kinds.every(k => isPassThroughKind(k) || (k >= 20000 && k < 30000)));
}

const V1_INFOHASH = /^[0-9a-f]{40}$/i;
const V2_INFOHASH = /^btmh:1220[0-9a-f]{64}$/i;
const HEX64 = /^[0-9a-f]{64}$/i;

const has = (tags: string[][], name: string, test: (v: string) => boolean = v => v.length > 0) =>
  tags.some(t => t[0] === name && typeof t[1] === 'string' && test(t[1]));

function httpsUrl(v: string): boolean {
  try {
    return new URL(v).protocol === 'https:' || new URL(v).protocol === 'http:';
  } catch {
    return false;
  }
}

/** Shape checks. Returns an OK-message reason (NIP-01 prefix) or null when the event is fine. */
export function passThroughEventError(event: { kind: number; tags: string[][] }): string | null {
  const { kind, tags } = event;
  if (kind === TORRENT_COMMENT_KIND) {
    return has(tags, 'e', v => HEX64.test(v)) ? null : 'invalid: kind 2004 must reference a torrent with an e tag';
  }
  if (kind === TORRENT_KIND || kind === TORRENT_HEALTH_KIND) {
    const named = has(tags, 'x', v => V1_INFOHASH.test(v)) || has(tags, 'i', v => V2_INFOHASH.test(v));
    return named ? null : `invalid: kind ${kind} needs an x tag (v1 infohash) or an i tag (btmh: v2 infohash)`;
  }
  if (kind === FILE_METADATA_KIND) {
    if (!has(tags, 'url', httpsUrl)) return 'invalid: kind 1063 needs a url tag with an http(s) URL';
    if (!has(tags, 'x', v => HEX64.test(v))) return 'invalid: kind 1063 needs an x tag (sha256)';
    return null;
  }
  if (kind === LIVE_CHAT_KIND) {
    return has(tags, 'a', v => v.startsWith('30311:')) ? null : 'invalid: kind 1311 must reference a live event with an a tag';
  }
  if (kind === ZAP_RECEIPT_KIND) {
    if (!has(tags, 'bolt11') || !has(tags, 'description')) return 'invalid: kind 9735 needs bolt11 and description tags';
    if (!has(tags, 'p', v => HEX64.test(v))) return 'invalid: kind 9735 needs a p tag';
    return null;
  }
  if (isDvmResult(kind) || kind === DVM_FEEDBACK_KIND) {
    return has(tags, 'e', v => HEX64.test(v)) ? null : `invalid: kind ${kind} must reference its job request with an e tag`;
  }
  return null; // DVM job requests: any shape NIP-90 allows
}
