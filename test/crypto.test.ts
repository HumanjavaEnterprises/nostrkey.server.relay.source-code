import { describe, it, expect } from 'vitest';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { verifyEvent, calculateEventId } from '../src/crypto.ts';
import type { NostrEvent } from '../src/types.ts';

// Helper: create a properly signed test event
function createSignedEvent(privkey: Uint8Array, overrides: Partial<NostrEvent> = {}): NostrEvent {
  const pubkey = bytesToHex(schnorr.getPublicKey(privkey));
  const event: Omit<NostrEvent, 'id' | 'sig'> = {
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: 1,
    tags: [],
    content: 'Hello, Nostr!',
    ...overrides,
  };

  const serialized = JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]);
  const hash = sha256(new TextEncoder().encode(serialized));
  const id = bytesToHex(hash);
  const sig = bytesToHex(schnorr.sign(hash, privkey));

  return { ...event, id, sig } as NostrEvent;
}

// Generate a deterministic test private key
const TEST_PRIVKEY = sha256(new TextEncoder().encode('relay-test-key-do-not-use'));

describe('verifyEvent', () => {
  it('accepts a valid signed event', () => {
    const event = createSignedEvent(TEST_PRIVKEY);
    const result = verifyEvent(event);
    expect(result.ok).toBe(true);
    expect(result.message).toBe('');
  });

  it('rejects event with tampered content', () => {
    const event = createSignedEvent(TEST_PRIVKEY);
    event.content = 'tampered';
    const result = verifyEvent(event);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('id does not match');
  });

  it('rejects event with bad id', () => {
    const event = createSignedEvent(TEST_PRIVKEY);
    event.id = '0'.repeat(64);
    const result = verifyEvent(event);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('id does not match');
  });

  it('rejects event with bad signature', () => {
    const event = createSignedEvent(TEST_PRIVKEY);
    event.sig = '0'.repeat(128);
    const result = verifyEvent(event);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('bad signature');
  });

  it('rejects event with wrong pubkey format', () => {
    const event = createSignedEvent(TEST_PRIVKEY);
    event.pubkey = 'not-hex';
    const result = verifyEvent(event);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('bad pubkey format');
  });

  it('rejects event with missing fields', () => {
    const result = verifyEvent(null as unknown as NostrEvent);
    expect(result.ok).toBe(false);
  });

  it('rejects event with non-integer kind', () => {
    const event = createSignedEvent(TEST_PRIVKEY);
    (event as unknown as Record<string, unknown>).kind = 1.5;
    const result = verifyEvent(event);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('bad kind');
  });

  it('rejects event with negative kind', () => {
    const event = createSignedEvent(TEST_PRIVKEY);
    (event as unknown as Record<string, unknown>).kind = -1;
    const result = verifyEvent(event);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('bad kind');
  });

  it('rejects event with malformed tags', () => {
    const event = createSignedEvent(TEST_PRIVKEY);
    (event as unknown as Record<string, unknown>).tags = 'not-array';
    const result = verifyEvent(event);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('tags must be array');
  });

  it('rejects event with empty tag', () => {
    const event = createSignedEvent(TEST_PRIVKEY);
    event.tags = [[]];
    // Recalculate ID, but it will mismatch sig since tags changed
    const result = verifyEvent(event);
    expect(result.ok).toBe(false);
  });

  it('accepts event with valid tags', () => {
    const event = createSignedEvent(TEST_PRIVKEY, {
      tags: [['e', '0'.repeat(64)], ['p', '1'.repeat(64)]],
    });
    const result = verifyEvent(event);
    expect(result.ok).toBe(true);
  });
});

describe('calculateEventId', () => {
  it('produces a 64-char hex string', () => {
    const event = createSignedEvent(TEST_PRIVKEY);
    const id = calculateEventId(event);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic', () => {
    const event = createSignedEvent(TEST_PRIVKEY);
    expect(calculateEventId(event)).toBe(calculateEventId(event));
  });

  it('changes when content changes', () => {
    const event1 = createSignedEvent(TEST_PRIVKEY, { content: 'a' });
    const event2 = createSignedEvent(TEST_PRIVKEY, { content: 'b' });
    expect(calculateEventId(event1)).not.toBe(calculateEventId(event2));
  });
});
