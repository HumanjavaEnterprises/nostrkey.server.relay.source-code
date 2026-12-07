import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { NostrEvent } from './types.ts';

const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_128 = /^[0-9a-f]{128}$/;

function serializeEvent(event: NostrEvent): string {
  return JSON.stringify([
    0,
    event.pubkey,
    event.created_at,
    event.kind,
    event.tags,
    event.content,
  ]);
}

export function calculateEventId(event: NostrEvent): string {
  const serialized = serializeEvent(event);
  const hash = sha256(new TextEncoder().encode(serialized));
  return bytesToHex(hash);
}

export function verifyEvent(event: NostrEvent): { ok: boolean; message: string } {
  // Structure checks
  if (!event || typeof event !== 'object') {
    return { ok: false, message: 'invalid: not an object' };
  }
  if (typeof event.kind !== 'number' || event.kind < 0 || !Number.isInteger(event.kind)) {
    return { ok: false, message: 'invalid: bad kind' };
  }
  if (typeof event.created_at !== 'number' || !Number.isInteger(event.created_at)) {
    return { ok: false, message: 'invalid: bad created_at' };
  }
  if (typeof event.content !== 'string') {
    return { ok: false, message: 'invalid: content must be string' };
  }
  if (!Array.isArray(event.tags)) {
    return { ok: false, message: 'invalid: tags must be array' };
  }
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag.length === 0 || typeof tag[0] !== 'string') {
      return { ok: false, message: 'invalid: malformed tag' };
    }
  }

  // Pubkey format
  if (typeof event.pubkey !== 'string' || !HEX_64.test(event.pubkey)) {
    return { ok: false, message: 'invalid: bad pubkey format' };
  }

  // ID format
  if (typeof event.id !== 'string' || !HEX_64.test(event.id)) {
    return { ok: false, message: 'invalid: bad id format' };
  }

  // Sig format
  if (typeof event.sig !== 'string' || !HEX_128.test(event.sig)) {
    return { ok: false, message: 'invalid: bad sig format' };
  }

  // Verify ID = SHA-256 of serialized event
  const expectedId = calculateEventId(event);
  if (event.id !== expectedId) {
    return { ok: false, message: 'invalid: event id does not match' };
  }

  // Verify Schnorr signature
  try {
    const valid = schnorr.verify(
      hexToBytes(event.sig),
      hexToBytes(event.id),
      hexToBytes(event.pubkey),
    );
    if (!valid) {
      return { ok: false, message: 'invalid: bad signature' };
    }
  } catch {
    return { ok: false, message: 'invalid: signature verification failed' };
  }

  return { ok: true, message: '' };
}
