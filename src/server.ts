/**
 * The network layer: one HTTP server on one port.
 *   - WebSocket upgrade on any path: the Nostr relay (relay.ts)
 *   - GET with "Accept: application/nostr+json": the NIP-11 info document
 *   - GET /health: connection counts as JSON
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { Relay } from './relay.ts';
import { SqliteStore, type Store } from './store.ts';
import { HARNESS_MAX_CONTENT, HARNESS_MAX_MESSAGE } from './harness.ts';
import { log } from './validation.ts';
import type { RelayConfig } from './config.ts';

const VERSION = '0.1.0';

export function relayInfo(config: RelayConfig): Record<string, unknown> {
  const l = config.limits;
  return {
    name: config.info.name,
    description: config.info.description,
    pubkey: config.info.pubkey || undefined,
    contact: config.info.contact || undefined,
    supported_nips: [1, 11, 16, 20, 33, 40, 42, 46, 65],
    software: 'nostrkey-relay',
    version: VERSION,
    limitation: {
      // NIP-11 means "AUTH before any action". Public kinds and ephemeral events need none here;
      // storing anything else does, which restricted_writes says.
      auth_required: false,
      payment_required: false,
      restricted_writes: true,
      // The defaults apply to every kind except ephemeral 22600, which may use the larger lane.
      max_message_length: Math.max(l.maxMessageLength, HARNESS_MAX_MESSAGE),
      max_content_length: Math.max(l.maxContentLength, HARNESS_MAX_CONTENT),
      max_subscriptions: l.maxSubscriptions,
      max_filters: l.maxFilters,
      max_event_tags: l.maxEventTags,
      max_subid_length: l.maxSubIdLength,
    },
  };
}

export interface RunningRelay {
  server: Server;
  relay: Relay;
  /** The port actually bound (useful when config.port is 0). */
  port: number;
  stop(): Promise<void>;
}

export async function startServer(config: RelayConfig, store: Store = new SqliteStore(config.databasePath)): Promise<RunningRelay> {
  const relay = new Relay(config, store);
  const info = JSON.stringify(relayInfo(config));

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // NIP-11 asks relays to allow cross-origin reads of the info document.
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Accept',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors).end();
      return;
    }
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'ok', ...relay.stats() }));
      return;
    }
    if ((req.headers.accept ?? '').includes('application/nostr+json')) {
      res.writeHead(200, { 'Content-Type': 'application/nostr+json', ...cors }).end(info);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end(`${config.info.name}\nConnect with a Nostr client over WebSocket.\n`);
  });

  // maxPayload makes ws drop oversized frames before they reach us; relay.ts
  // still checks sizes itself because the limit depends on the message.
  const wss = new WebSocketServer({ server, maxPayload: relay.maxFrameSize });
  const alive = new WeakMap<WebSocket, boolean>();

  wss.on('connection', (ws: WebSocket) => {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
    relay.open(ws);
    ws.on('message', (data, isBinary) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      if (isBinary) {
        ws.send(JSON.stringify(['NOTICE', 'error: binary frames are not supported']));
        return;
      }
      relay.message(ws, buf.toString('utf8'), buf.byteLength);
    });
    ws.on('close', () => relay.close(ws));
    ws.on('error', () => relay.close(ws));
  });

  // Drop connections that stop answering pings (half-open TCP).
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, 30_000);
  const maintenance = setInterval(() => relay.maintain(), 5 * 60_000);
  heartbeat.unref();
  maintenance.unref();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  log('info', 'listening', { host: config.host, port, writers: config.writers.length, relayHosts: config.relayHosts });

  return {
    server,
    relay,
    port,
    async stop() {
      clearInterval(heartbeat);
      clearInterval(maintenance);
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    },
  };
}
