import { describe, it, expect } from 'vitest';
import { generateChallenge, verifyAuthEvent, relayTagHost, canReadStored, isEphemeralOnlyFilter, isEphemeralKind } from '../src/auth.ts';
import { PUBLIC_KINDS } from '../src/public-kinds.ts';
import { keyFromSeed, sign } from './helpers.ts';
import type { NostrEvent } from '../src/types.ts';

const HOST = 'relay.example.org';

function fakeAuthEvent(overrides: Partial<NostrEvent> = {}): NostrEvent {
  return {
    id: 'a'.repeat(64),
    pubkey: 'b'.repeat(64),
    created_at: Math.floor(Date.now() / 1000),
    kind: 22242,
    tags: [['challenge', 'test-challenge'], ['relay', `wss://${HOST}`]],
    content: '',
    sig: 'c'.repeat(128),
    ...overrides,
  };
}

describe('generateChallenge', () => {
  it('returns a 64-char hex string', () => {
    expect(generateChallenge()).toMatch(/^[0-9a-f]{64}$/);
  });
  it('generates unique challenges', () => {
    expect(generateChallenge()).not.toBe(generateChallenge());
  });
});

describe('verifyAuthEvent', () => {
  it('rejects non-22242 kind', () => {
    const r = verifyAuthEvent(fakeAuthEvent({ kind: 1 }), 'test-challenge', HOST);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('kind 22242');
  });
  it('rejects a forged signature before looking at tags', () => {
    expect(verifyAuthEvent(fakeAuthEvent(), 'test-challenge', HOST).ok).toBe(false);
  });
});

describe('NIP-42 with real signatures', () => {
  const { sk, pk } = keyFromSeed('auth-test');
  const auth = (tags: string[][], created_at?: number) =>
    sign(sk, { kind: 22242, tags, ...(created_at ? { created_at } : {}) });

  it('accepts the right challenge and relay host', () => {
    const r = verifyAuthEvent(auth([['relay', `wss://${HOST}`], ['challenge', 'ch']]), 'ch', [HOST]);
    expect(r).toEqual({ ok: true, pubkey: pk, message: '' });
  });
  it('rejects a wrong challenge, and an already consumed (empty) one', () => {
    expect(verifyAuthEvent(auth([['relay', `wss://${HOST}`], ['challenge', 'x']]), 'ch', [HOST]).message).toMatch(/challenge/);
    expect(verifyAuthEvent(auth([['relay', `wss://${HOST}`], ['challenge', '']]), '', [HOST]).message).toMatch(/challenge/);
  });
  it('rejects partial, empty, missing and foreign hosts', () => {
    for (const relay of ['key.com', '', 'wss://evil.example', `wss://${HOST}.evil.example`]) {
      expect(verifyAuthEvent(auth([['relay', relay], ['challenge', 'ch']]), 'ch', [HOST]).message).toBe('auth: relay mismatch');
    }
    expect(verifyAuthEvent(auth([['challenge', 'ch']]), 'ch', [HOST]).message).toBe('auth: missing relay tag');
  });
  it('rejects timestamps more than 10 minutes off', () => {
    const old = Math.floor(Date.now() / 1000) - 700;
    expect(verifyAuthEvent(auth([['relay', `wss://${HOST}`], ['challenge', 'ch']], old), 'ch', [HOST]).message).toMatch(/timestamp/);
  });
  it('relayTagHost normalises', () => {
    expect(relayTagHost('wss://Relay.Example.org/some/path')).toBe(HOST);
    expect(relayTagHost(HOST)).toBe(HOST);
    expect(relayTagHost('')).toBe('');
    expect(relayTagHost(42)).toBe('');
  });
});

describe('canReadStored (fail closed)', () => {
  const writers = new Set(['writer']);
  it('anyone reads public kinds', () => {
    expect(canReadStored(null, writers, 0, PUBLIC_KINDS)).toBe(true);
    expect(canReadStored(null, writers, 10002, PUBLIC_KINDS)).toBe(true);
  });
  it('unauthenticated reads nothing else', () => {
    expect(canReadStored(null, writers, 1, PUBLIC_KINDS)).toBe(false);
  });
  it('a signed-in stranger reads nothing else', () => {
    expect(canReadStored('stranger', writers, 1, PUBLIC_KINDS)).toBe(false);
    expect(canReadStored('stranger', writers, 30078, PUBLIC_KINDS)).toBe(false);
  });
  it('a writer reads everything', () => {
    expect(canReadStored('writer', writers, 1, PUBLIC_KINDS)).toBe(true);
    expect(canReadStored('writer', writers, 30078, PUBLIC_KINDS)).toBe(true);
  });
});

describe('ephemeral helpers', () => {
  it('isEphemeralOnlyFilter', () => {
    expect(isEphemeralOnlyFilter([24133])).toBe(true);
    expect(isEphemeralOnlyFilter([20000, 29999])).toBe(true);
    expect(isEphemeralOnlyFilter([24133, 1])).toBe(false);
    expect(isEphemeralOnlyFilter(undefined)).toBe(false);
    expect(isEphemeralOnlyFilter([])).toBe(false);
    expect(isEphemeralOnlyFilter([30000])).toBe(false);
  });
  it('isEphemeralKind', () => {
    expect(isEphemeralKind(24133)).toBe(true);
    expect(isEphemeralKind(22600)).toBe(true);
    expect(isEphemeralKind(30078)).toBe(false);
    expect(isEphemeralKind(0)).toBe(false);
    expect(isEphemeralKind(30000)).toBe(false);
  });
});
