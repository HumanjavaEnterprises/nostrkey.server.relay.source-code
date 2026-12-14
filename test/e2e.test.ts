/**
 * End to end: a real server on a random port, real `ws` clients, a real SQLite file.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { resolveConfig } from '../src/config.ts';
import { startServer, type RunningRelay } from '../src/server.ts';
import { setQuiet } from '../src/validation.ts';
import { keyFromSeed, sign } from './helpers.ts';
import type { NostrEvent } from '../src/types.ts';

const writer = keyFromSeed('e2e-writer');
const stranger = keyFromSeed('e2e-stranger');
const HOST = 'localhost';

let dir: string;
let running: RunningRelay;
let url: string;

/** A small client: queues every message so tests can wait for the one they need. */
class Client {
  ws: WebSocket;
  messages: unknown[][] = [];
  private waiters: Array<() => void> = [];
  challenge = '';

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', d => {
      const m = JSON.parse(d.toString()) as unknown[];
      if (m[0] === 'AUTH') this.challenge = m[1] as string;
      this.messages.push(m);
      for (const w of this.waiters.splice(0)) w();
    });
  }

  static async connect(): Promise<Client> {
    const ws = new WebSocket(url);
    const c = new Client(ws);
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    await c.next(m => m[0] === 'AUTH');
    return c;
  }

  send(m: unknown[]): void {
    this.ws.send(JSON.stringify(m));
  }

  /** Wait for (and consume) the first queued message matching pred. */
  async next(pred: (m: unknown[]) => boolean, timeoutMs = 2000): Promise<unknown[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const i = this.messages.findIndex(pred);
      if (i >= 0) return this.messages.splice(i, 1)[0];
      if (Date.now() > deadline) throw new Error('timeout waiting for message');
      await new Promise<void>(res => {
        this.waiters.push(res);
        setTimeout(res, 50);
      });
    }
  }

  async publish(ev: NostrEvent): Promise<unknown[]> {
    this.send(['EVENT', ev]);
    return this.next(m => m[0] === 'OK' && m[1] === ev.id);
  }

  async auth(sk: Uint8Array): Promise<unknown[]> {
    return this.publishAuth(sign(sk, { kind: 22242, tags: [['relay', `ws://${HOST}`], ['challenge', this.challenge]] }));
  }

  private async publishAuth(ev: NostrEvent): Promise<unknown[]> {
    this.send(['AUTH', ev]);
    return this.next(m => m[0] === 'OK' && m[1] === ev.id);
  }

  /** REQ and collect events until EOSE (or CLOSED). */
  async req(subId: string, ...filters: object[]): Promise<{ events: NostrEvent[]; end: unknown[] }> {
    this.send(['REQ', subId, ...filters]);
    const events: NostrEvent[] = [];
    for (;;) {
      const m = await this.next(x => x[1] === subId && ['EVENT', 'EOSE', 'CLOSED'].includes(x[0] as string));
      if (m[0] === 'EVENT') events.push(m[2] as NostrEvent);
      else return { events, end: m };
    }
  }

  close(): void {
    this.ws.close();
  }
}

beforeAll(async () => {
  setQuiet(true);
  dir = mkdtempSync(join(tmpdir(), 'relay-e2e-'));
  const config = resolveConfig({
    port: 0,
    host: '127.0.0.1',
    databasePath: join(dir, 'test.sqlite'),
    relayHosts: [HOST],
    writers: [writer.pk],
  });
  running = await startServer(config);
  url = `ws://127.0.0.1:${running.port}`;
});

afterAll(async () => {
  await running.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('end to end', () => {
  it('serves the NIP-11 document over HTTP on the same port', async () => {
    const res = await fetch(`http://127.0.0.1:${running.port}/`, { headers: { Accept: 'application/nostr+json' } });
    expect(res.headers.get('content-type')).toBe('application/nostr+json');
    const info = (await res.json()) as { supported_nips: number[]; limitation: { auth_required: boolean } };
    expect(info.supported_nips).toContain(42);
    expect(info.limitation.auth_required).toBe(false);
  });

  it('publish and fetch with AUTH, and nothing without it', async () => {
    const c = await Client.connect();
    const note = sign(writer.sk, { kind: 1, content: 'hello' });

    expect(await c.publish(note)).toEqual(['OK', note.id, false, 'auth-required: please authenticate (NIP-42)']);
    const anon = await c.req('anon', { kinds: [1] });
    expect(anon.end[0]).toBe('CLOSED');

    expect((await c.auth(writer.sk))[2]).toBe(true);
    expect((await c.publish(note))[2]).toBe(true);
    const { events, end } = await c.req('mine', { authors: [writer.pk], kinds: [1] });
    expect(end[0]).toBe('EOSE');
    expect(events.map(e => e.id)).toContain(note.id);
    c.close();
  });

  it('rejects a write from a key that is not on the allowlist, even after AUTH', async () => {
    const c = await Client.connect();
    expect((await c.auth(stranger.sk))[2]).toBe(true);
    const note = sign(stranger.sk, { kind: 1, content: 'let me in' });
    expect(await c.publish(note)).toEqual(['OK', note.id, false, 'restricted: not authorized']);
    // A signed-in stranger still reads nothing private.
    const { events } = await c.req('peek', { kinds: [1] });
    expect(events).toHaveLength(0);
    c.close();
  });

  it('accepts and serves public kind 0 without AUTH', async () => {
    const c = await Client.connect();
    const profile = sign(stranger.sk, { kind: 0, content: JSON.stringify({ name: 'Stranger' }) });
    expect((await c.publish(profile))[2]).toBe(true);
    const bad = sign(stranger.sk, { kind: 0, content: 'not json' });
    expect((await c.publish(bad))[2]).toBe(false);

    const reader = await Client.connect();
    const { events, end } = await reader.req('p', { kinds: [0], authors: [stranger.pk] });
    expect(end[0]).toBe('EOSE');
    expect(events.map(e => e.id)).toEqual([profile.id]);
    c.close();
    reader.close();
  });

  it('relays ephemeral events live but never stores them', async () => {
    const listener = await Client.connect();
    const sender = await Client.connect();
    listener.send(['REQ', 'bunker', { kinds: [24133], '#p': [writer.pk] }]);
    await listener.next(m => m[0] === 'EOSE' && m[1] === 'bunker');

    const msg = sign(stranger.sk, { kind: 24133, content: 'encrypted request', tags: [['p', writer.pk]] });
    expect((await sender.publish(msg))[2]).toBe(true);
    const live = await listener.next(m => m[0] === 'EVENT' && m[1] === 'bunker');
    expect((live[2] as NostrEvent).id).toBe(msg.id);

    // Not stored: even an allowed writer finds nothing afterwards.
    const w = await Client.connect();
    await w.auth(writer.sk);
    const { events } = await w.req('later', { ids: [msg.id] });
    expect(events).toHaveLength(0);
    listener.close();
    sender.close();
    w.close();
  });

  it('passes a large torrent listing through live from any key, and never stores it', async () => {
    const listener = await Client.connect();
    const sender = await Client.connect();
    const { end } = await listener.req('torrents', { kinds: [2003, 2004, 2005], '#t': ['ai'] });
    expect(end[0]).toBe('EOSE');

    const files = Array.from({ length: 300 }, (_, i) => ['file', `model-${i}.safetensors`, String(1e9 + i)]);
    const listing = sign(stranger.sk, { kind: 2003, content: 'a model', tags: [['title', 'm'], ['x', 'a'.repeat(40)], ['t', 'ai'], ...files] });
    expect(JSON.stringify(['EVENT', listing]).length).toBeGreaterThan(4096);
    expect(await sender.publish(listing)).toEqual(['OK', listing.id, true, 'passed through: not stored']);
    const live = await listener.next(m => m[0] === 'EVENT' && m[1] === 'torrents');
    expect((live[2] as NostrEvent).id).toBe(listing.id);

    const w = await Client.connect();
    await w.auth(writer.sk);
    expect((await w.req('later', { ids: [listing.id] })).events).toHaveLength(0);
    listener.close();
    sender.close();
    w.close();
  });

  it('passes data vending machine jobs and zap receipts through, and refuses malformed ones', async () => {
    const c = await Client.connect();
    const job = sign(stranger.sk, { kind: 5050, tags: [['i', 'summarize this', 'text']] });
    expect((await c.publish(job))[2]).toBe(true);
    expect((await c.publish(sign(stranger.sk, { kind: 6050, content: 'x'.repeat(20000), tags: [['e', job.id]] })))[2]).toBe(true);
    expect((await c.publish(sign(stranger.sk, { kind: 6050, content: 'orphan' })))[3]).toMatch(/^invalid:/);
    expect((await c.publish(sign(stranger.sk, { kind: 9735, tags: [['bolt11', 'lnbc1'], ['description', '{}'], ['p', writer.pk]] })))[2]).toBe(true);
    expect((await c.publish(sign(stranger.sk, { kind: 2003, tags: [['title', 'no hash']] })))[3]).toMatch(/^invalid:/);
    c.close();
  });

  it('keeps only the newest replaceable event', async () => {
    const c = await Client.connect();
    const now = Math.floor(Date.now() / 1000);
    const older = sign(stranger.sk, { kind: 10002, created_at: now - 10, tags: [['r', 'wss://old.example']] });
    const newer = sign(stranger.sk, { kind: 10002, created_at: now, tags: [['r', 'wss://new.example']] });
    expect((await c.publish(older))[2]).toBe(true);
    expect((await c.publish(newer))[2]).toBe(true);
    // Arriving late, the older one is accepted but does not replace the newer.
    const oldest = sign(stranger.sk, { kind: 10002, created_at: now - 20, tags: [['r', 'wss://oldest.example']] });
    expect((await c.publish(oldest))[2]).toBe(true);

    const { events } = await c.req('rl', { kinds: [10002], authors: [stranger.pk] });
    expect(events.map(e => e.id)).toEqual([newer.id]);
    c.close();
  });

  it('rejects a bad signature', async () => {
    const c = await Client.connect();
    await c.auth(writer.sk);
    const ev = sign(writer.sk, { kind: 1, content: 'original' });
    const forged = { ...ev, sig: ev.sig.slice(0, -2) + (ev.sig.endsWith('00') ? '11' : '00') };
    expect(await c.publish(forged)).toEqual(['OK', ev.id, false, 'invalid: bad signature']);
    const tampered = { ...ev, content: 'changed' };
    expect(await c.publish(tampered)).toEqual(['OK', ev.id, false, 'invalid: event id does not match']);
    c.close();
  });

  it('answers a REQ with several filters (SQLite compound query)', async () => {
    const c = await Client.connect();
    await c.auth(writer.sk);
    const a = sign(writer.sk, { kind: 1, content: 'a' });
    const b = sign(writer.sk, { kind: 7, content: '+' });
    await c.publish(a);
    await c.publish(b);
    const { events, end } = await c.req('multi', { kinds: [1], authors: [writer.pk] }, { kinds: [7] });
    expect(end[0]).toBe('EOSE');
    expect(events.map(e => e.id)).toEqual(expect.arrayContaining([a.id, b.id]));
    c.close();
  });
});
