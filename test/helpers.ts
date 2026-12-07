import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { NostrEvent } from '../src/types.ts';

export function keyFromSeed(seed: string): { sk: Uint8Array; pk: string } {
  const sk = sha256(new TextEncoder().encode(seed));
  return { sk, pk: bytesToHex(schnorr.getPublicKey(sk)) };
}

export function sign(sk: Uint8Array, fields: Partial<Omit<NostrEvent, 'id' | 'sig' | 'pubkey'>> = {}): NostrEvent {
  const pubkey = bytesToHex(schnorr.getPublicKey(sk));
  const base = { pubkey, created_at: Math.floor(Date.now() / 1000), kind: 1, tags: [] as string[][], content: '', ...fields };
  const hash = sha256(new TextEncoder().encode(JSON.stringify([0, base.pubkey, base.created_at, base.kind, base.tags, base.content])));
  return { ...base, id: bytesToHex(hash), sig: bytesToHex(schnorr.sign(hash, sk)) };
}
