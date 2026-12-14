/**
 * The large ephemeral lane: kind 22600.
 *
 * NostrKey's browser harness streams requests and responses between an agent and
 * the browser extension as ephemeral kind 22600 events (NIP-44 encrypted, never
 * stored). They need bigger frames than the 4 KB default: NIP-44 v2 caps a
 * plaintext at 65535 bytes, so a full chunk is about 87 KB of base64 ciphertext.
 * Only this kind gets the larger limits. Every other kind keeps the defaults.
 */
import { DEFAULT_LIMITS } from './config.ts';
import { PASS_THROUGH_MAX_MESSAGE, passThroughLimits } from './pass-through.ts';
import type { ProcessedFilter } from './types.ts';

export const HARNESS_STREAM_KIND = 22600;
export const HARNESS_MAX_MESSAGE = 131_072; // whole frame, bytes
export const HARNESS_MAX_CONTENT = 98_304; // event.content, chars
export const HARNESS_EVENTS_PER_MIN = 600; // per pubkey AND per connection (fresh keypairs are free)
export const HARNESS_MAX_P_PER_FILTER = 4;

/** Largest frame the socket may accept before parsing. */
export function maxFrameSize(maxMessage: number = DEFAULT_LIMITS.maxMessageLength): number {
  return Math.max(maxMessage, HARNESS_MAX_MESSAGE, PASS_THROUGH_MAX_MESSAGE);
}

export function isHarnessKind(kind: unknown): boolean {
  return kind === HARNESS_STREAM_KIND;
}

/**
 * After parsing: is this frame within the limit for what it carries?
 * Only an EVENT of kind 22600 or a pass-through kind may use a large lane.
 */
export function frameWithinLimit(
  rawLength: number,
  parsed: unknown[],
  maxMessage: number = DEFAULT_LIMITS.maxMessageLength,
): boolean {
  if (rawLength <= maxMessage) return true;
  if (parsed[0] !== 'EVENT') return false;
  const ev = parsed[1] as { kind?: unknown } | null;
  if (!ev || typeof ev !== 'object') return false;
  if (isHarnessKind(ev.kind)) return rawLength <= HARNESS_MAX_MESSAGE;
  const lane = passThroughLimits(ev.kind);
  return !!lane && rawLength <= lane.frame;
}

/** Per-minute event budget for an ephemeral kind. */
export function eventsPerMinForKind(kind: number, defaultPerMin: number = DEFAULT_LIMITS.eventsPerMinute): number {
  return isHarnessKind(kind) ? HARNESS_EVENTS_PER_MIN : defaultPerMin;
}

/**
 * A subscription that can receive 22600 must name its recipients with #p
 * (1 to 4 values). This stops an anonymous "subscribe to all 22600" socket from
 * pulling every 128 KB frame through the relay.
 * Returns an error string, or null when the filters are fine.
 */
export function harnessFilterError(filters: Array<{ kinds?: number[]; [k: string]: unknown }>): string | null {
  for (const f of filters) {
    const kinds = f.kinds;
    if (!Array.isArray(kinds) || !kinds.includes(HARNESS_STREAM_KIND)) continue;
    const p = f['#p'];
    if (!Array.isArray(p) || p.length === 0) return 'restricted: kind 22600 subscriptions must filter by #p';
    if (p.length > HARNESS_MAX_P_PER_FILTER) return `restricted: kind 22600 subscriptions allow at most ${HARNESS_MAX_P_PER_FILTER} #p values`;
  }
  return null;
}

/**
 * Delivery-time gate: a 22600 frame is only delivered through a filter that names
 * recipients with #p (1 to 4 values). harnessFilterError catches this at REQ time when
 * the filter lists kinds. This also covers filters with no kinds (for example an
 * authenticated `{}`), which would otherwise match every frame.
 */
export function harnessDeliverableVia(filter: Pick<ProcessedFilter, 'tags'>): boolean {
  const p = filter.tags.get('p');
  return !!p && p.size >= 1 && p.size <= HARNESS_MAX_P_PER_FILTER;
}

export function maxContentForKind(kind: number, defaultMax: number = DEFAULT_LIMITS.maxContentLength): number {
  if (isHarnessKind(kind)) return HARNESS_MAX_CONTENT;
  const lane = passThroughLimits(kind);
  return lane ? lane.content : defaultMax;
}
