import { describe, it, expect } from 'vitest';
import {
  DVM_MAX_MESSAGE,
  SMALL_MAX_MESSAGE,
  TORRENT_MAX_CONTENT,
  TORRENT_MAX_MESSAGE,
  isPassThroughKind,
  isPassThroughOnlyRequest,
  passThroughEventError,
} from '../src/pass-through.ts';
import { frameWithinLimit, maxContentForKind, maxFrameSize } from '../src/harness.ts';
import { DEFAULT_LIMITS } from '../src/config.ts';

const MAX_MESSAGE_SIZE = DEFAULT_LIMITS.maxMessageLength;

const V1 = 'a'.repeat(40);
const V2 = `btmh:1220${'b'.repeat(64)}`;
const H = 'c'.repeat(64);
const ev = (kind: number) => ['EVENT', { kind }];
const err = (kind: number, tags: string[][]) => passThroughEventError({ kind, tags });

describe('pass-through kinds', () => {
  it('are torrents, data vending machines, file metadata, live chat and zap receipts', () => {
    for (const k of [2003, 2004, 2005, 5000, 5300, 5999, 6000, 6999, 7000, 1063, 1311, 9735]) expect(isPassThroughKind(k)).toBe(true);
  });

  it('and nothing else', () => {
    for (const k of [0, 1, 3, 4, 7, 2002, 2006, 4999, 7001, 1062, 1310, 9734, 10002, 22600, 30311, '2003', 2003.5]) {
      expect(isPassThroughKind(k)).toBe(false);
    }
  });
});

describe('shape checks', () => {
  it('a torrent or health report names its torrent by v1 or v2 infohash', () => {
    for (const kind of [2003, 2005]) {
      expect(err(kind, [['x', V1]])).toBeNull();
      expect(err(kind, [['i', V2]])).toBeNull();
      expect(err(kind, [['title', 'x']])).toMatch(/^invalid:/);
      expect(err(kind, [['x', 'nope']])).toMatch(/^invalid:/);
    }
  });

  it('a comment, a job result and job feedback reference an event', () => {
    for (const kind of [2004, 6100, 7000]) {
      expect(err(kind, [['e', H]])).toBeNull();
      expect(err(kind, [['p', H]])).toMatch(/^invalid:/);
    }
  });

  it('a job request may take any shape', () => {
    expect(err(5100, [])).toBeNull();
  });

  it('file metadata has a URL and a sha256', () => {
    expect(err(1063, [['url', 'https://x.example/a.bin'], ['x', H]])).toBeNull();
    expect(err(1063, [['url', 'javascript:alert(1)'], ['x', H]])).toMatch(/^invalid:/);
    expect(err(1063, [['url', 'https://x.example/a.bin']])).toMatch(/^invalid:/);
  });

  it('live chat points at a live event', () => {
    expect(err(1311, [['a', `30311:${H}:stream`]])).toBeNull();
    expect(err(1311, [['a', `30023:${H}:post`]])).toMatch(/^invalid:/);
  });

  it('a zap receipt carries its invoice, request and recipient', () => {
    expect(err(9735, [['bolt11', 'lnbc1'], ['description', '{}'], ['p', H]])).toBeNull();
    expect(err(9735, [['bolt11', 'lnbc1'], ['p', H]])).toMatch(/^invalid:/);
    expect(err(9735, [['bolt11', 'lnbc1'], ['description', '{}']])).toMatch(/^invalid:/);
  });
});

describe('a REQ served without AUTH and without storage', () => {
  it('asks only for pass-through kinds, or those and ephemeral kinds', () => {
    expect(isPassThroughOnlyRequest([{ kinds: [2003] }])).toBe(true);
    expect(isPassThroughOnlyRequest([{ kinds: [5100, 6100, 7000] }, { kinds: [24133] }])).toBe(true);
    expect(isPassThroughOnlyRequest([{ kinds: [1311, 9735, 1063] }])).toBe(true);
  });

  it('anything else still needs AUTH', () => {
    expect(isPassThroughOnlyRequest([])).toBe(false);
    expect(isPassThroughOnlyRequest([{}])).toBe(false);
    expect(isPassThroughOnlyRequest([{ kinds: [2003, 1] }])).toBe(false);
    expect(isPassThroughOnlyRequest([{ kinds: [2003] }, { authors: ['a'] } as { kinds?: number[] }])).toBe(false);
  });
});

describe('frame lanes', () => {
  it('each pass-through kind gets its own limit', () => {
    expect(maxFrameSize()).toBeGreaterThanOrEqual(TORRENT_MAX_MESSAGE);
    expect(frameWithinLimit(TORRENT_MAX_MESSAGE, ev(2003))).toBe(true);
    expect(frameWithinLimit(TORRENT_MAX_MESSAGE + 1, ev(2003))).toBe(false);
    expect(frameWithinLimit(DVM_MAX_MESSAGE, ev(5100))).toBe(true);
    expect(frameWithinLimit(DVM_MAX_MESSAGE + 1, ev(6100))).toBe(false);
    expect(frameWithinLimit(SMALL_MAX_MESSAGE, ev(9735))).toBe(true);
    expect(frameWithinLimit(SMALL_MAX_MESSAGE + 1, ev(1311))).toBe(false);
    expect(maxContentForKind(2003)).toBe(TORRENT_MAX_CONTENT);
  });

  it('other kinds and other messages keep their limits', () => {
    expect(frameWithinLimit(MAX_MESSAGE_SIZE + 1, ev(1))).toBe(false);
    expect(frameWithinLimit(MAX_MESSAGE_SIZE + 1, ['REQ', 'sub', { kinds: [2003] }])).toBe(false);
    expect(frameWithinLimit(131_073, ev(22600))).toBe(false);
    expect(frameWithinLimit(131_072, ev(22600))).toBe(true);
  });
});
