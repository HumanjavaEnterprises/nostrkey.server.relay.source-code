/**
 * Storage.
 *
 * The relay only talks to the Store interface, so another backend (Postgres,
 * LMDB, an in-memory map for tests) can be dropped in by implementing it.
 * SqliteStore uses Node's built-in node:sqlite, so there is nothing to install.
 */
import { DatabaseSync } from 'node:sqlite';
import { buildFilterQueries, mergeRows } from './filters.ts';
import type { EventTreatment } from './nip-16.ts';
import type { NostrEvent, NostrFilter } from './types.ts';

export interface StoredEvent extends NostrEvent {
  d_tag: string | null;
  expires_at: number | null;
}

export interface SaveOptions {
  treatment: EventTreatment;
  dTag: string | null;
  expiresAt: number | null;
}

/** saved: written. duplicate: same id already stored. stale: a newer replaceable version is already stored. */
export type SaveResult = 'saved' | 'duplicate' | 'stale';

export interface Store {
  save(event: NostrEvent, opts: SaveOptions): SaveResult;
  /** Stored, unexpired events matching any of the filters, newest first. */
  query(filters: NostrFilter[]): StoredEvent[];
  /** Remove events whose NIP-40 expiration has passed. Returns how many were removed. */
  deleteExpired(now: number): number;
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  pubkey TEXT NOT NULL,
  kind INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  content TEXT NOT NULL,
  sig TEXT NOT NULL,
  tags TEXT NOT NULL,
  d_tag TEXT,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_events_pubkey_kind ON events (pubkey, kind);
CREATE INDEX IF NOT EXISTS idx_events_kind_created ON events (kind, created_at);
CREATE INDEX IF NOT EXISTS idx_events_created ON events (created_at);
CREATE INDEX IF NOT EXISTS idx_events_d_tag ON events (pubkey, kind, d_tag);
CREATE INDEX IF NOT EXISTS idx_events_expires ON events (expires_at) WHERE expires_at IS NOT NULL;
`;

interface Row {
  id: string;
  pubkey: string;
  kind: number;
  created_at: number;
  content: string;
  sig: string;
  tags: string;
  d_tag: string | null;
  expires_at: number | null;
}

export class SqliteStore implements Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
  }

  save(event: NostrEvent, opts: SaveOptions): SaveResult {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.saveInTransaction(event, opts);
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private saveInTransaction(event: NostrEvent, { treatment, dTag, expiresAt }: SaveOptions): SaveResult {
    if (this.db.prepare('SELECT 1 FROM events WHERE id = ?').get(event.id)) return 'duplicate';

    // NIP-16 / NIP-33: keep only the newest event per pubkey+kind (or pubkey+kind+d tag).
    // On a tie in created_at, the lowest id wins.
    if (treatment === 'replaceable' || treatment === 'parameterized_replaceable') {
      const existing = (treatment === 'replaceable'
        ? this.db.prepare('SELECT id, created_at FROM events WHERE pubkey = ? AND kind = ? LIMIT 1').get(event.pubkey, event.kind)
        : this.db
            .prepare('SELECT id, created_at FROM events WHERE pubkey = ? AND kind = ? AND d_tag = ? LIMIT 1')
            .get(event.pubkey, event.kind, dTag)) as { id: string; created_at: number } | undefined;

      if (existing) {
        if (existing.created_at > event.created_at) return 'stale';
        if (existing.created_at === event.created_at && existing.id < event.id) return 'stale';
        this.db.prepare('DELETE FROM events WHERE id = ?').run(existing.id);
      }
    }

    this.db
      .prepare(
        `INSERT INTO events (id, pubkey, kind, created_at, content, sig, tags, d_tag, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(event.id, event.pubkey, event.kind, event.created_at, event.content, event.sig, JSON.stringify(event.tags), dTag, expiresAt);
    return 'saved';
  }

  query(filters: NostrFilter[]): StoredEvent[] {
    const rows = mergeRows(buildFilterQueries(filters).map(q =>
      this.db.prepare(q.sql).all(...(q.params as Array<string | number>)) as unknown as Row[]));
    return rows.map(r => ({ ...r, tags: JSON.parse(r.tags) as string[][] }));
  }

  deleteExpired(now: number): number {
    const r = this.db.prepare('DELETE FROM events WHERE expires_at IS NOT NULL AND expires_at <= ?').run(now);
    return Number(r.changes);
  }

  close(): void {
    this.db.close();
  }
}
