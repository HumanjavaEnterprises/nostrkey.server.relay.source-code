import { describe, it, expect } from 'vitest';
import { PUBLIC_KINDS, isPublicKind, isPublicOnlyRequest, publicEventError, RELAY_LIST_MAX_TAGS } from '../src/public-kinds.ts';
import { canReadStored } from '../src/auth.ts';
import { getEventTreatment } from '../src/nip-16.ts';

const ev = (kind: number, content = '', tags: string[][] = []) => ({ kind, content, tags });

describe('public kinds (profiles, relay lists)', () => {
  it('are kind 0 and 10002, both replaceable (one per pubkey)', () => {
    expect([...PUBLIC_KINDS].sort((a, b) => a - b)).toEqual([0, 10002]);
    for (const k of PUBLIC_KINDS) expect(getEventTreatment(k)).toBe('replaceable');
    expect(isPublicKind(1)).toBe(false);
    expect(isPublicKind(30078)).toBe(false);
  });

  it('a REQ is public-only when every filter names only public kinds', () => {
    expect(isPublicOnlyRequest([{ kinds: [0] }])).toBe(true);
    expect(isPublicOnlyRequest([{ kinds: [0, 10002] }, { kinds: [10002] }])).toBe(true);
    expect(isPublicOnlyRequest([{ kinds: [0, 1] }])).toBe(false);
    expect(isPublicOnlyRequest([{ kinds: [0] }, {}])).toBe(false); // a kindless filter matches everything
    expect(isPublicOnlyRequest([{ kinds: [] }])).toBe(false);
    expect(isPublicOnlyRequest([])).toBe(false);
  });

  it('anyone reads public kinds, even unauthenticated; nothing else changes', () => {
    expect(canReadStored(null, new Set(), 0, PUBLIC_KINDS)).toBe(true);
    expect(canReadStored(null, new Set(), 10002, PUBLIC_KINDS)).toBe(true);
    expect(canReadStored(null, new Set(), 1, PUBLIC_KINDS)).toBe(false);
  });

  it('kind 0: content must be a JSON object; picture/banner/website must be http(s) URLs', () => {
    expect(publicEventError(ev(0, JSON.stringify({ name: 'Alice', picture: 'https://example.com/a.png', banner: '', website: 'https://example.org' })))).toBeNull();
    expect(publicEventError(ev(0, '{}'))).toBeNull();
    expect(publicEventError(ev(0, 'not json'))).toMatch(/^invalid: kind 0 content/);
    expect(publicEventError(ev(0, '[1]'))).toMatch(/^invalid: kind 0 content/);
    expect(publicEventError(ev(0, 'null'))).toMatch(/^invalid: kind 0 content/);
    expect(publicEventError(ev(0, JSON.stringify({ picture: 'javascript:alert(1)' })))).toMatch(/picture must be an http\(s\) URL/);
    expect(publicEventError(ev(0, JSON.stringify({ banner: 'data:image/png;base64,AAAA' })))).toMatch(/banner/);
    expect(publicEventError(ev(0, JSON.stringify({ website: 42 })))).toMatch(/website/);
    expect(publicEventError(ev(0, JSON.stringify({ picture: 'https://x.co/' + 'a'.repeat(1100) })))).toMatch(/picture/);
  });

  it('kind 10002: only r tags with ws(s) URLs and an optional read/write marker, capped', () => {
    expect(publicEventError(ev(10002, '', [['r', 'wss://relay.example.org'], ['r', 'wss://relay2.example.org', 'read']]))).toBeNull();
    expect(publicEventError(ev(10002, '', [['p', 'abc']]))).toMatch(/only r tags/);
    expect(publicEventError(ev(10002, '', [['r', 'https://example.com']]))).toMatch(/ws\(s\) URL/);
    expect(publicEventError(ev(10002, '', [['r', 'nope']]))).toMatch(/ws\(s\) URL/);
    expect(publicEventError(ev(10002, '', [['r', 'wss://a.b', 'both']]))).toMatch(/marker/);
    const many = Array.from({ length: RELAY_LIST_MAX_TAGS + 1 }, (_, i) => ['r', `wss://r${i}.example`]);
    expect(publicEventError(ev(10002, '', many))).toMatch(/at most/);
  });
});
