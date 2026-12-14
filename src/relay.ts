/**
 * The relay: the Nostr protocol logic, independent of the network layer.
 *
 * server.ts owns sockets and HTTP. For every WebSocket it calls open(), then
 * message() for each frame, then close(). Everything a client can do
 * (EVENT, REQ, CLOSE, AUTH) is decided here.
 *
 * Access model, in order of how an EVENT is checked:
 *   1. ephemeral kinds (20000-29999, which includes NIP-46 kind 24133 and the
 *      kind 22600 lane): relayed to matching subscribers, never stored, no AUTH
 *   2. pass-through kinds (torrents, data vending machine jobs, file metadata,
 *      live chat, zap receipts; see pass-through.ts): shape-checked, relayed to
 *      matching subscribers, never stored, no AUTH
 *   3. public kinds (0 profile, 10002 relay list): any pubkey may store its own,
 *      no AUTH, after shape checks and a per-connection cap
 *   4. everything else: the connection must be authenticated (NIP-42) as a
 *      writer, and the event must be signed by a writer
 */
import { verifyEvent } from './crypto.ts';
import { getEventTreatment, extractDTag } from './nip-16.ts';
import { RateLimiter } from './rate-limiter.ts';
import { PUBLIC_KINDS, isPublicKind, isPublicOnlyRequest, publicEventError } from './public-kinds.ts';
import { generateChallenge, verifyAuthEvent, canReadStored, isEphemeralKind, isEphemeralOnlyFilter } from './auth.ts';
import {
  HARNESS_EVENTS_PER_MIN,
  frameWithinLimit,
  harnessDeliverableVia,
  harnessFilterError,
  isHarnessKind,
  maxContentForKind,
  maxFrameSize,
} from './harness.ts';
import { PASS_THROUGH_EVENTS_PER_CONN_PER_MIN, isPassThroughKind, isPassThroughOnlyRequest, passThroughEventError } from './pass-through.ts';
import { filterError, log } from './validation.ts';
import type { RelayConfig } from './config.ts';
import type { Store } from './store.ts';
import type { AuthState, NostrEvent, NostrFilter, ProcessedFilter, Subscription } from './types.ts';

/** What the relay needs from a connection: a way to send it text. */
export interface Connection {
  send(data: string): void;
}

interface ConnState {
  id: string;
  auth: AuthState;
  subs: Map<string, Subscription>;
  rateCount: number;
  rateWindow: number;
}

let nextConnId = 1;

/** Convert filter arrays to Sets for fast matching. */
export function processFilter(filter: NostrFilter): ProcessedFilter {
  const processed: ProcessedFilter = { since: filter.since, until: filter.until, limit: filter.limit, tags: new Map() };
  if (filter.ids) processed.ids = new Set(filter.ids);
  if (filter.authors) processed.authors = new Set(filter.authors);
  if (filter.kinds) processed.kinds = new Set(filter.kinds);
  for (const key of Object.keys(filter)) {
    if (!key.startsWith('#') || key.length !== 2) continue;
    const values = filter[key as `#${string}`];
    if (values && values.length > 0) processed.tags.set(key[1], new Set(values));
  }
  return processed;
}

export function matchesProcessedFilter(event: NostrEvent, filter: ProcessedFilter): boolean {
  if (filter.ids && !filter.ids.has(event.id)) return false;
  if (filter.authors && !filter.authors.has(event.pubkey)) return false;
  if (filter.kinds && !filter.kinds.has(event.kind)) return false;
  if (filter.since !== undefined && event.created_at < filter.since) return false;
  if (filter.until !== undefined && event.created_at > filter.until) return false;
  for (const [tagName, values] of filter.tags) {
    if (!event.tags.some(t => t[0] === tagName && values.has(t[1]))) return false;
  }
  return true;
}

export class Relay {
  private config: RelayConfig;
  private store: Store;
  private writers: Set<string>;
  private conns = new Map<Connection, ConnState>();

  private eventLimiter: RateLimiter;
  private harnessLimiter = new RateLimiter(HARNESS_EVENTS_PER_MIN);
  private harnessConnLimiter = new RateLimiter(HARNESS_EVENTS_PER_MIN);
  private passThroughConnLimiter = new RateLimiter(PASS_THROUGH_EVENTS_PER_CONN_PER_MIN);
  private reqLimiter: RateLimiter;
  private publicConnLimiter: RateLimiter;

  constructor(config: RelayConfig, store: Store) {
    this.config = config;
    this.store = store;
    this.writers = new Set(config.writers);
    this.eventLimiter = new RateLimiter(config.limits.eventsPerMinute);
    this.reqLimiter = new RateLimiter(config.limits.reqsPerMinute);
    this.publicConnLimiter = new RateLimiter(config.limits.publicWritesPerConnPerMinute);
  }

  /** Largest frame the network layer should accept before handing it over. */
  get maxFrameSize(): number {
    return maxFrameSize(this.config.limits.maxMessageLength);
  }

  stats(): { connections: number; subscriptions: number; authenticated: number } {
    let subscriptions = 0;
    let authenticated = 0;
    for (const c of this.conns.values()) {
      subscriptions += c.subs.size;
      if (c.auth.pubkey) authenticated++;
    }
    return { connections: this.conns.size, subscriptions, authenticated };
  }

  /** A new connection: send the NIP-42 challenge straight away. */
  open(conn: Connection): void {
    const challenge = generateChallenge();
    this.conns.set(conn, {
      id: String(nextConnId++),
      auth: { challenge, pubkey: null, authedAt: null },
      subs: new Map(),
      rateCount: 0,
      rateWindow: 0,
    });
    this.send(conn, ['AUTH', challenge]);
  }

  close(conn: Connection): void {
    this.conns.delete(conn);
  }

  /** Periodic housekeeping: drop idle rate-limit buckets and expired events. */
  maintain(): void {
    for (const l of [this.eventLimiter, this.harnessLimiter, this.harnessConnLimiter, this.passThroughConnLimiter, this.reqLimiter, this.publicConnLimiter]) l.cleanup();
    const removed = this.store.deleteExpired(Math.floor(Date.now() / 1000));
    log('info', 'maintenance', { ...this.stats(), expiredRemoved: removed });
  }

  /** One incoming frame. byteLength is its size in bytes as received. */
  message(conn: Connection, raw: string, byteLength: number): void {
    const state = this.conns.get(conn);
    if (!state) return;
    const limits = this.config.limits;

    // Size check before JSON.parse, so a huge frame cannot cost a parse.
    if (byteLength > this.maxFrameSize) {
      this.send(conn, ['NOTICE', 'error: message too large']);
      return;
    }

    // Per-connection message rate, in one-second windows.
    const now = Math.floor(Date.now() / 1000);
    if (now !== state.rateWindow) {
      state.rateWindow = now;
      state.rateCount = 0;
    }
    if (++state.rateCount > limits.maxMessagesPerSecond) {
      this.send(conn, ['NOTICE', 'error: rate limited, slow down']);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.send(conn, ['NOTICE', 'error: invalid JSON']);
      return;
    }
    if (!Array.isArray(parsed) || parsed.length < 2) {
      this.send(conn, ['NOTICE', 'error: invalid message format']);
      return;
    }

    // Only a kind 22600 or pass-through EVENT may use a large frame lane.
    if (!frameWithinLimit(byteLength, parsed, limits.maxMessageLength)) {
      this.send(conn, ['NOTICE', 'error: message too large']);
      return;
    }

    switch (parsed[0]) {
      case 'EVENT':
        this.handleEvent(conn, state, parsed[1] as NostrEvent);
        break;
      case 'REQ':
        this.handleReq(conn, state, parsed[1] as string, parsed.slice(2) as NostrFilter[]);
        break;
      case 'CLOSE':
        state.subs.delete(parsed[1] as string);
        break;
      case 'AUTH':
        this.handleAuth(conn, state, parsed[1] as NostrEvent);
        break;
      default:
        // Never echo an attacker-controlled type back.
        this.send(conn, ['NOTICE', 'error: unknown message type']);
    }
  }

  // --- AUTH (NIP-42) ---

  private handleAuth(conn: Connection, state: ConnState, event: NostrEvent): void {
    const id = typeof event?.id === 'string' ? event.id : '';
    const result = verifyAuthEvent(event, state.auth.challenge, this.config.relayHosts);
    if (!result.ok) {
      log('warn', 'auth_failed', { reason: result.message });
      this.send(conn, ['OK', id, false, result.message]);
      return;
    }
    state.auth.challenge = ''; // consumed: the same AUTH event cannot be replayed
    state.auth.pubkey = result.pubkey;
    state.auth.authedAt = Math.floor(Date.now() / 1000);
    log('info', 'auth_success', { pubkey: result.pubkey, writer: this.writers.has(result.pubkey) });
    this.send(conn, ['OK', id, true, '']);
  }

  // --- EVENT ---

  private handleEvent(conn: Connection, state: ConnState, event: NostrEvent): void {
    const check = verifyEvent(event);
    if (!check.ok) {
      this.send(conn, ['OK', typeof event?.id === 'string' ? event.id : '', false, check.message]);
      return;
    }
    const limits = this.config.limits;

    if (event.content.length > maxContentForKind(event.kind, limits.maxContentLength)) {
      this.send(conn, ['OK', event.id, false, 'invalid: content too long']);
      return;
    }
    if (event.tags.length > limits.maxEventTags) {
      this.send(conn, ['OK', event.id, false, 'invalid: too many tags']);
      return;
    }

    const treatment = getEventTreatment(event.kind);

    // 1. Ephemeral (NIP-46 and friends): relay it, never store it, no AUTH.
    if (treatment === 'ephemeral') {
      const harness = isHarnessKind(event.kind);
      const limiter = harness ? this.harnessLimiter : this.eventLimiter;
      const connOk = !harness || this.harnessConnLimiter.allow(state.id);
      if (!connOk || !limiter.allow(event.pubkey)) {
        this.send(conn, ['OK', event.id, false, 'rate-limited: slow down']);
        return;
      }
      this.broadcast(event);
      this.send(conn, ['OK', event.id, true, '']);
      return;
    }

    // 2. Pass-through kinds: shape-checked, relayed, never stored, no AUTH.
    if (isPassThroughKind(event.kind)) {
      const shapeErr = passThroughEventError(event);
      if (shapeErr) {
        this.send(conn, ['OK', event.id, false, shapeErr]);
        return;
      }
      if (!this.passThroughConnLimiter.allow(state.id) || !this.eventLimiter.allow(event.pubkey)) {
        this.send(conn, ['OK', event.id, false, 'rate-limited: slow down']);
        return;
      }
      this.broadcast(event);
      this.send(conn, ['OK', event.id, true, 'passed through: not stored']);
      return;
    }

    // 3. Public kinds: anyone stores their own, after shape checks and a per-connection cap.
    const isPublic = isPublicKind(event.kind);
    if (isPublic) {
      const shapeErr = publicEventError(event);
      if (shapeErr) {
        this.send(conn, ['OK', event.id, false, shapeErr]);
        return;
      }
      if (!this.publicConnLimiter.allow(state.id)) {
        this.send(conn, ['OK', event.id, false, 'rate-limited: slow down']);
        return;
      }
    } else {
      // 4. Everything else: authenticated writer, signing as a writer.
      if (!state.auth.pubkey) {
        this.send(conn, ['OK', event.id, false, 'auth-required: please authenticate (NIP-42)']);
        if (state.auth.challenge) this.send(conn, ['AUTH', state.auth.challenge]);
        return;
      }
      if (!this.writers.has(state.auth.pubkey) || !this.writers.has(event.pubkey)) {
        this.send(conn, ['OK', event.id, false, 'restricted: not authorized']);
        return;
      }
    }

    if (!this.eventLimiter.allow(event.pubkey)) {
      this.send(conn, ['OK', event.id, false, 'rate-limited: slow down']);
      return;
    }

    const now = Math.floor(Date.now() / 1000);
    if (event.created_at > now + 3600) {
      this.send(conn, ['OK', event.id, false, 'invalid: event is too far in the future']);
      return;
    }

    // NIP-40 expiration
    const expirationTag = event.tags.find(t => t[0] === 'expiration');
    const parsedExpiry = expirationTag ? parseInt(expirationTag[1], 10) : NaN;
    const expiresAt = Number.isFinite(parsedExpiry) ? parsedExpiry : null;
    if (expiresAt !== null && expiresAt <= now) {
      this.send(conn, ['OK', event.id, false, 'invalid: event has expired']);
      return;
    }

    let result;
    try {
      result = this.store.save(event, { treatment, dTag: extractDTag(event), expiresAt });
    } catch (e) {
      log('error', 'store_event_error', { eventId: event.id, error: e instanceof Error ? e.message : 'unknown' });
      this.send(conn, ['OK', event.id, false, 'error: could not store event']);
      return;
    }

    if (result === 'duplicate') {
      this.send(conn, ['OK', event.id, true, 'duplicate: already have this event']);
      return;
    }
    // A stale replaceable event is accepted (NIP-01 says so) but not stored or relayed.
    if (result === 'saved') this.broadcast(event);
    this.send(conn, ['OK', event.id, true, '']);
  }

  // --- REQ ---

  private handleReq(conn: Connection, state: ConnState, subId: string, filters: NostrFilter[]): void {
    const limits = this.config.limits;
    if (typeof subId !== 'string' || subId.length === 0 || subId.length > limits.maxSubIdLength) {
      this.send(conn, ['CLOSED', typeof subId === 'string' ? subId : '', 'error: invalid subscription id']);
      return;
    }

    // Anonymous connections get one bucket each, so one noisy client cannot
    // exhaust a shared "anonymous" bucket for everyone using NIP-46.
    const rateKey = state.auth.pubkey ?? `anon:${state.id}`;
    if (!this.reqLimiter.allow(rateKey)) {
      this.send(conn, ['CLOSED', subId, 'error: too many REQ messages']);
      return;
    }
    if (state.subs.size >= limits.maxSubscriptions && !state.subs.has(subId)) {
      this.send(conn, ['CLOSED', subId, `error: too many subscriptions (max ${limits.maxSubscriptions})`]);
      return;
    }
    if (filters.length > limits.maxFilters) {
      this.send(conn, ['CLOSED', subId, `error: too many filters (max ${limits.maxFilters})`]);
      return;
    }
    for (const f of filters) {
      const err = filterError(f, limits.maxFilterArrayItems);
      if (err) {
        this.send(conn, ['CLOSED', subId, `error: ${err}`]);
        return;
      }
    }
    const harnessErr = harnessFilterError(filters as unknown as Array<{ kinds?: number[] }>);
    if (harnessErr) {
      this.send(conn, ['CLOSED', subId, harnessErr]);
      return;
    }

    // Ephemeral and pass-through subscriptions: no AUTH, nothing stored to send back.
    if (
      (filters.length > 0 && filters.every(f => isEphemeralOnlyFilter(f.kinds)))
      || isPassThroughOnlyRequest(filters as unknown as Array<{ kinds?: number[] }>)
    ) {
      state.subs.set(subId, { id: subId, filters, processedFilters: filters.map(processFilter) });
      this.send(conn, ['EOSE', subId]);
      return;
    }

    // Anything else needs AUTH, unless it asks only for public kinds.
    if (!state.auth.pubkey && !isPublicOnlyRequest(filters as unknown as Array<{ kinds?: number[] }>)) {
      this.send(conn, ['CLOSED', subId, 'auth-required: please authenticate (NIP-42)']);
      if (state.auth.challenge) this.send(conn, ['AUTH', state.auth.challenge]);
      return;
    }

    state.subs.set(subId, { id: subId, filters, processedFilters: filters.map(processFilter) });

    try {
      for (const row of this.store.query(filters)) {
        if (!canReadStored(state.auth.pubkey, this.writers, row.kind, PUBLIC_KINDS)) continue;
        const event: NostrEvent = {
          id: row.id,
          pubkey: row.pubkey,
          created_at: row.created_at,
          kind: row.kind,
          tags: row.tags,
          content: row.content,
          sig: row.sig,
        };
        this.send(conn, ['EVENT', subId, event]);
      }
    } catch (e) {
      log('error', 'req_query_error', { error: e instanceof Error ? e.message : 'query error' });
      this.send(conn, ['NOTICE', 'error: query failed']);
    }
    this.send(conn, ['EOSE', subId]);
  }

  // --- Delivery to live subscriptions ---

  private broadcast(event: NostrEvent): void {
    const harness = isHarnessKind(event.kind);
    const ephemeral = isEphemeralKind(event.kind) || isPassThroughKind(event.kind);
    for (const [conn, state] of this.conns) {
      // Stored kinds go only to connections allowed to read them; relayed-only kinds go to anyone subscribed.
      if (!ephemeral && !canReadStored(state.auth.pubkey, this.writers, event.kind, PUBLIC_KINDS)) continue;
      for (const [subId, sub] of state.subs) {
        const matched = sub.processedFilters.some(
          f => (!harness || harnessDeliverableVia(f)) && matchesProcessedFilter(event, f),
        );
        if (matched) this.send(conn, ['EVENT', subId, event]);
      }
    }
  }

  private send(conn: Connection, message: unknown[]): void {
    try {
      conn.send(JSON.stringify(message));
    } catch {
      this.conns.delete(conn);
    }
  }
}
