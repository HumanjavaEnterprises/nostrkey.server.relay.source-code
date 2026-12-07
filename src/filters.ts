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

interface QueryParts {
  sql: string;
  params: unknown[];
}

export function buildFilterQuery(filters: NostrFilter[]): QueryParts {
  if (filters.length === 0) {
    return { sql: 'SELECT * FROM events WHERE 0', params: [] };
  }

  const unionParts: string[] = [];
  const allParams: unknown[] = [];

  for (const filter of filters) {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.ids && filter.ids.length > 0) {
      conditions.push(`id IN (${filter.ids.map(() => '?').join(',')})`);
      params.push(...filter.ids);
    }

    if (filter.authors && filter.authors.length > 0) {
      conditions.push(`pubkey IN (${filter.authors.map(() => '?').join(',')})`);
      params.push(...filter.authors);
    }

    if (filter.kinds && filter.kinds.length > 0) {
      conditions.push(`kind IN (${filter.kinds.map(() => '?').join(',')})`);
      params.push(...filter.kinds);
    }

    if (filter.since !== undefined) {
      conditions.push('created_at >= ?');
      params.push(filter.since);
    }

    if (filter.until !== undefined) {
      conditions.push('created_at <= ?');
      params.push(filter.until);
    }

    // Tag filters using json_each
    for (const key of Object.keys(filter)) {
      if (!key.startsWith('#') || key.length !== 2) continue;
      const tagName = key[1];
      const values = filter[key as `#${string}`];
      if (!values || values.length === 0) continue;

      const tagCondition = `EXISTS (
        SELECT 1 FROM json_each(tags) AS te
        WHERE json_extract(te.value, '$[0]') = ?
        AND json_extract(te.value, '$[1]') IN (${values.map(() => '?').join(',')})
      )`;
      conditions.push(tagCondition);
      params.push(tagName, ...values);
    }

    // Exclude expired events
    conditions.push('(expires_at IS NULL OR expires_at > ?)');
    params.push(Math.floor(Date.now() / 1000));

    const where = conditions.length > 0 ? conditions.join(' AND ') : '1';
    // Cap the limit to prevent excessive row fetches
    const requested = Number(filter.limit ?? 500);
    const limit = Number.isFinite(requested) && requested >= 0 ? Math.min(Math.floor(requested), 500) : 500;

    unionParts.push(`SELECT * FROM events WHERE ${where} ORDER BY created_at DESC LIMIT ${limit}`);
    allParams.push(...params);
  }

  // If multiple filters, UNION them and apply overall ordering
  if (unionParts.length === 1) {
    return { sql: unionParts[0], params: allParams };
  }

  // SQLite does not accept parenthesised members in a compound SELECT, so each
  // member (which has its own ORDER BY and LIMIT) is wrapped as a subquery.
  const sql = unionParts.map(p => `SELECT * FROM (${p})`).join(' UNION ') + ' ORDER BY created_at DESC';
  return { sql, params: allParams };
}
