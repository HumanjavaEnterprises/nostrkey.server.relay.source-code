import { describe, it, expect } from 'vitest';
import { matchFilter, matchFilters, buildFilterQueries, mergeRows } from '../src/filters.ts';
import type { NostrEvent, NostrFilter } from '../src/types.ts';

function makeEvent(overrides: Partial<NostrEvent> = {}): NostrEvent {
  return {
    id: 'a'.repeat(64),
    pubkey: 'b'.repeat(64),
    created_at: 1700000000,
    kind: 1,
    tags: [],
    content: 'test',
    sig: 'c'.repeat(128),
    ...overrides,
  };
}

describe('matchFilter', () => {
  it('matches with empty filter (matches all)', () => {
    expect(matchFilter(makeEvent(), {})).toBe(true);
  });

  it('matches by ids', () => {
    const event = makeEvent({ id: 'a'.repeat(64) });
    expect(matchFilter(event, { ids: ['a'.repeat(64)] })).toBe(true);
    expect(matchFilter(event, { ids: ['b'.repeat(64)] })).toBe(false);
  });

  it('matches by authors', () => {
    const event = makeEvent({ pubkey: 'b'.repeat(64) });
    expect(matchFilter(event, { authors: ['b'.repeat(64)] })).toBe(true);
    expect(matchFilter(event, { authors: ['c'.repeat(64)] })).toBe(false);
  });

  it('matches by kinds', () => {
    const event = makeEvent({ kind: 1 });
    expect(matchFilter(event, { kinds: [1, 2] })).toBe(true);
    expect(matchFilter(event, { kinds: [2, 3] })).toBe(false);
  });

  it('matches by since', () => {
    const event = makeEvent({ created_at: 1700000000 });
    expect(matchFilter(event, { since: 1699999999 })).toBe(true);
    expect(matchFilter(event, { since: 1700000001 })).toBe(false);
  });

  it('matches by until', () => {
    const event = makeEvent({ created_at: 1700000000 });
    expect(matchFilter(event, { until: 1700000001 })).toBe(true);
    expect(matchFilter(event, { until: 1699999999 })).toBe(false);
  });

  it('matches by since AND until', () => {
    const event = makeEvent({ created_at: 1700000000 });
    expect(matchFilter(event, { since: 1699999999, until: 1700000001 })).toBe(true);
    expect(matchFilter(event, { since: 1700000001, until: 1700000002 })).toBe(false);
  });

  it('matches by tag filter #e', () => {
    const event = makeEvent({ tags: [['e', 'x'.repeat(64)]] });
    expect(matchFilter(event, { '#e': ['x'.repeat(64)] })).toBe(true);
    expect(matchFilter(event, { '#e': ['y'.repeat(64)] })).toBe(false);
  });

  it('matches by tag filter #p', () => {
    const event = makeEvent({ tags: [['p', 'a'.repeat(64)], ['p', 'b'.repeat(64)]] });
    expect(matchFilter(event, { '#p': ['b'.repeat(64)] })).toBe(true);
  });

  it('rejects when tag filter has no match', () => {
    const event = makeEvent({ tags: [['e', 'x'.repeat(64)]] });
    expect(matchFilter(event, { '#p': ['x'.repeat(64)] })).toBe(false);
  });

  it('handles combined filters', () => {
    const event = makeEvent({
      kind: 1,
      pubkey: 'b'.repeat(64),
      tags: [['p', 'a'.repeat(64)]],
    });
    expect(matchFilter(event, {
      kinds: [1],
      authors: ['b'.repeat(64)],
      '#p': ['a'.repeat(64)],
    })).toBe(true);
  });
});

describe('matchFilters', () => {
  it('returns true if any filter matches', () => {
    const event = makeEvent({ kind: 1 });
    expect(matchFilters(event, [{ kinds: [2] }, { kinds: [1] }])).toBe(true);
  });

  it('returns false if no filter matches', () => {
    const event = makeEvent({ kind: 1 });
    expect(matchFilters(event, [{ kinds: [2] }, { kinds: [3] }])).toBe(false);
  });

  it('returns false for empty filters array', () => {
    expect(matchFilters(makeEvent(), [])).toBe(false);
  });
});

// One filter, one statement.
const one = (f: NostrFilter) => buildFilterQueries([f])[0];

describe('buildFilterQueries', () => {
  it('returns no statement for no filters', () => {
    expect(buildFilterQueries([])).toEqual([]);
  });

  it('passes each list as one JSON parameter', () => {
    const ids = ['a'.repeat(64), 'b'.repeat(64)];
    const { sql, params } = one({ ids, authors: ['c'.repeat(64)], kinds: [1, 2] });
    expect(sql).toContain('id IN (SELECT value FROM json_each(?))');
    expect(sql).toContain('pubkey IN (SELECT value FROM json_each(?))');
    expect(sql).toContain('kind IN (SELECT value FROM json_each(?))');
    expect(params.slice(0, 3)).toEqual([JSON.stringify(ids), JSON.stringify(['c'.repeat(64)]), '[1,2]']);
  });

  it('builds since/until', () => {
    const { sql, params } = one({ since: 100, until: 200 });
    expect(sql).toContain('created_at >= ?');
    expect(sql).toContain('created_at <= ?');
    expect(params.slice(0, 2)).toEqual([100, 200]);
  });

  it('caps the limit', () => {
    expect(one({ kinds: [1] }).sql).toContain('LIMIT 500');
    expect(one({ kinds: [1], limit: 10 }).sql).toContain('LIMIT 10');
    expect(one({ kinds: [1], limit: 10_000 }).sql).toContain('LIMIT 500');
  });

  it('a tag key that is not one letter or digit matches nothing', () => {
    expect(one({ ["#'"]: ['x'] } as NostrFilter).sql).toContain(' 0 AND');
  });

  it('stays under the 100 parameters D1 allows, whatever the request holds', () => {
    const many = (n: number, c: string) => Array.from({ length: n }, (_, i) => c.repeat(63) + (i % 10));
    const filter: NostrFilter = { ids: many(256, 'a'), authors: many(256, 'b'), kinds: Array.from({ length: 256 }, (_, i) => i), since: 1, until: 2 };
    for (const c of 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') (filter as Record<string, unknown>)[`#${c}`] = many(256, 'e');
    const queries = buildFilterQueries(Array.from({ length: 10 }, () => filter));
    expect(queries).toHaveLength(10);
    for (const q of queries) expect(q.params.length).toBeLessThanOrEqual(100);
  });
});

describe('mergeRows', () => {
  it('keeps each event once, newest first', () => {
    const row = (id: string, created_at: number) => ({ id, created_at });
    expect(mergeRows([[row('a', 1), row('b', 3)], [row('b', 3), row('c', 2)]]).map(r => r.id)).toEqual(['b', 'c', 'a']);
  });
});

