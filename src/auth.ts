/**
 * NIP-42 authentication and the read rule.
 *
 * On connect the relay sends ["AUTH", <challenge>]. The client answers with a signed
 * kind 22242 event carrying that challenge and the relay's URL. Once verified, the
 * connection is bound to that pubkey for the rest of its life.
 */
import { randomBytes } from 'node:crypto';
import { verifyEvent } from './crypto.ts';
import { getEventTreatment } from './nip-16.ts';
import type { NostrEvent } from './types.ts';

export function generateChallenge(): string {
  return randomBytes(32).toString('hex');
}

/** Host of a NIP-42 relay tag value ("wss://relay.example.org/path" becomes "relay.example.org"), or "" if unparsable. */
export function relayTagHost(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  try {
    const u = new URL(value.includes('://') ? value : `wss://${value}`);
    return u.hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function verifyAuthEvent(
  event: NostrEvent,
  challenge: string,
  relayHosts: string | readonly string[],
): { ok: boolean; pubkey: string; message: string } {
  if (!event || typeof event !== 'object' || event.kind !== 22242) {
    return { ok: false, pubkey: '', message: 'auth: event must be kind 22242' };
  }

  const check = verifyEvent(event);
  if (!check.ok) {
    return { ok: false, pubkey: '', message: check.message };
  }

  // An empty challenge means it was already used: one challenge, one AUTH.
  const challengeTag = event.tags.find(t => t[0] === 'challenge');
  if (!challenge || !challengeTag || challengeTag[1] !== challenge) {
    return { ok: false, pubkey: '', message: 'auth: challenge mismatch' };
  }

  // The relay tag must name one of our hostnames exactly, so an AUTH event
  // signed for some other relay cannot be replayed here.
  const relayTag = event.tags.find(t => t[0] === 'relay');
  if (!relayTag) {
    return { ok: false, pubkey: '', message: 'auth: missing relay tag' };
  }
  const allowed = typeof relayHosts === 'string' ? [relayHosts] : relayHosts;
  if (!allowed.includes(relayTagHost(relayTag[1]))) {
    return { ok: false, pubkey: '', message: 'auth: relay mismatch' };
  }

  // Within 10 minutes of now.
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(event.created_at - now) > 600) {
    return { ok: false, pubkey: '', message: 'auth: event timestamp too old or too far in future' };
  }

  return { ok: true, pubkey: event.pubkey, message: '' };
}

/**
 * May this connection see a stored event of this kind?
 * - public kinds (0, 10002): anyone, signed in or not
 * - everything else: only a connection authenticated as an allowed writer
 * Signing in with any other key gives no extra access: fresh keys are free.
 */
export function canReadStored(authedPubkey: string | null, writers: ReadonlySet<string>, kind: number, publicKinds: ReadonlySet<number>): boolean {
  if (publicKinds.has(kind)) return true;
  if (!authedPubkey) return false;
  return writers.has(authedPubkey);
}

/** Does a filter ask only for ephemeral kinds? */
export function isEphemeralOnlyFilter(kinds: number[] | undefined): boolean {
  if (!Array.isArray(kinds) || kinds.length === 0) return false;
  return kinds.every(k => k >= 20000 && k < 30000);
}

export function isEphemeralKind(kind: number): boolean {
  return getEventTreatment(kind) === 'ephemeral';
}
