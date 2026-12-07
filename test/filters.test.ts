import { describe, it, expect } from 'vitest';
import { matchFilter, matchFilters, buildFilterQuery } from '../src/filters.ts';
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

describe('buildFilterQuery', () => {
  it('returns no-match query for empty filters', () => {
    const { sql } = buildFilterQuery([]);
    expect(sql).toContain('WHERE 0');
  });

  it('builds query with ids filter', () => {
    const { sql, params } = buildFilterQuery([{ ids: ['a'.repeat(64)] }]);
    expect(sql).toContain('id IN (?)');
    expect(params).toContain('a'.repeat(64));
  });

  it('builds query with authors filter', () => {
    const { sql, params } = buildFilterQuery([{ authors: ['b'.repeat(64)] }]);
    expect(sql).toContain('pubkey IN (?)');
    expect(params).toContain('b'.repeat(64));
  });

  it('builds query with kinds filter', () => {
    const { sql, params } = buildFilterQuery([{ kinds: [1, 2] }]);
    expect(sql).toContain('kind IN (?,?)');
    expect(params).toContain(1);
    expect(params).toContain(2);
  });

  it('builds query with since/until', () => {
    const { sql, params } = buildFilterQuery([{ since: 100, until: 200 }]);
    expect(sql).toContain('created_at >= ?');
    expect(sql).toContain('created_at <= ?');
    expect(params).toContain(100);
    expect(params).toContain(200);
  });

  it('builds query with tag filter using json_each', () => {
    const { sql, params } = buildFilterQuery([{ '#e': ['x'.repeat(64)] }]);
    expect(sql).toContain('json_each');
    expect(sql).toContain('json_extract');
    expect(params).toContain('e');
    expect(params).toContain('x'.repeat(64));
  });

  it('includes expiry check', () => {
    const { sql } = buildFilterQuery([{ kinds: [1] }]);
    expect(sql).toContain('expires_at');
  });

  it('applies default limit', () => {
    const { sql } = buildFilterQuery([{ kinds: [1] }]);
    expect(sql).toContain('LIMIT 500');
  });

  it('respects custom limit', () => {
    const { sql } = buildFilterQuery([{ kinds: [1], limit: 10 }]);
    expect(sql).toContain('LIMIT 10');
  });

  it('unions multiple filters', () => {
    const { sql } = buildFilterQuery([{ kinds: [1] }, { kinds: [2] }]);
    expect(sql).toContain('UNION');
  });
});
