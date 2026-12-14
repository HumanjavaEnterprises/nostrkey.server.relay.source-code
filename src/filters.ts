import type { NostrEvent, NostrFilter } from './types.ts';

// --- In-memory filter matching (for subscription delivery) ---

export function matchFilter(event: NostrEvent, filter: NostrFilter): boolean {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.since && event.created_at < filter.since) return false;
  if (filter.until && event.created_at > filter.until) return false;

  // Tag filters (#e, #p, #d, etc.)
  for (const key of Object.keys(filter)) {
    if (!key.startsWith('#') || key.length !== 2) continue;
    const tagName = key[1];
    const values = filter[key as `#${string}`];
    if (!values || values.length === 0) continue;

    const eventTagValues = event.tags
      .filter(t => t[0] === tagName)
      .map(t => t[1]);

    if (!values.some(v => eventTagValues.includes(v))) return false;
  }

  return true;
}

export function matchFilters(event: NostrEvent, filters: NostrFilter[]): boolean {
  return filters.some(f => matchFilter(event, f));
}

// --- SQL query builder (SQLite dialect) ---
//
// Some SQLite hosts allow as few as 100 bound parameters in one statement
// (Cloudflare D1 is one). A REQ may carry up to
// 10 filters with up to 256 values per list, so each filter is its own statement
// and each list is passed as ONE JSON parameter read back with json_each. A filter
// then binds at most 3 lists + since + until + one per tag letter (62) + the expiry
// check, well under the limit, whatever the list sizes.

export interface QueryParts {
  sql: string;
  params: unknown[];
}

/** Row cap for one filter, whatever the client asked for. */
export const MAX_ROWS_PER_FILTER = 500;

const TAG_LETTER = /^[A-Za-z0-9]$/;

function listCondition(column: string, values: unknown[], params: unknown[]): string {
  params.push(JSON.stringify(values));
  return `${column} IN (SELECT value FROM json_each(?))`;
}

/** One statement per filter. Run them all, then merge with mergeRows. */
export function buildFilterQueries(filters: NostrFilter[], now = Math.floor(Date.now() / 1000)): QueryParts[] {
  return filters.map((filter) => {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.ids && filter.ids.length > 0) conditions.push(listCondition('id', filter.ids, params));
    if (filter.authors && filter.authors.length > 0) conditions.push(listCondition('pubkey', filter.authors, params));
    if (filter.kinds && filter.kinds.length > 0) conditions.push(listCondition('kind', filter.kinds, params));

    if (filter.since !== undefined) {
      conditions.push('created_at >= ?');
      params.push(filter.since);
    }
    if (filter.until !== undefined) {
      conditions.push('created_at <= ?');
      params.push(filter.until);
    }

    for (const key of Object.keys(filter)) {
      if (!key.startsWith('#') || key.length !== 2) continue;
      const values = filter[key as `#${string}`];
      if (!values || values.length === 0) continue;
      const letter = key[1];
      // Tag letters are a single letter or digit. Anything else matches nothing.
      if (!TAG_LETTER.test(letter)) {
        conditions.push('0');
        continue;
      }
      params.push(JSON.stringify(values));
      conditions.push(`EXISTS (
        SELECT 1 FROM json_each(tags) AS te
        WHERE json_extract(te.value, '$[0]') = '${letter}'
        AND json_extract(te.value, '$[1]') IN (SELECT value FROM json_each(?))
      )`);
    }

    // Exclude expired events
    conditions.push('(expires_at IS NULL OR expires_at > ?)');
    params.push(now);

    // H4 fix: cap limit to prevent excessive row fetches
    const asked = Number(filter.limit);
    const limit = Number.isFinite(asked) && asked >= 0 ? Math.min(Math.floor(asked), MAX_ROWS_PER_FILTER) : MAX_ROWS_PER_FILTER;

    return { sql: `SELECT * FROM events WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ${limit}`, params };
  });
}

/** The rows of every filter as one list: each event once, newest first. */
export function mergeRows<T extends { id: string; created_at: number }>(perFilter: T[][]): T[] {
  const seen = new Map<string, T>();
  for (const rows of perFilter) for (const row of rows) if (!seen.has(row.id)) seen.set(row.id, row);
  return [...seen.values()].sort((a, b) => b.created_at - a.created_at);
}
