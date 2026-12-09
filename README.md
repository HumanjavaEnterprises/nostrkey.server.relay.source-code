# nostrkey-relay

A small, self-hostable Nostr relay for Node.js, written to be read.

It is derived from the relay that carries NostrKey's remote signing traffic (NIP-46). The protocol rules are the same; the hosting specifics are gone. The whole relay is about 1,400 lines of TypeScript with no build step, so you can run it and read it in an afternoon.

It is a reference implementation, not a high-traffic public relay. It runs as a single process with one SQLite file.

## The private-by-default model

Most relays are public: anything written to them can be read by anyone. This one turns that around.

- **Stored events are private.** To store an event, or to read stored events, a client must authenticate with NIP-42 as one of the pubkeys in `writers`. Signing in with any other key gives no extra access, since new keys cost nothing to make.
- **Ephemeral events pass through.** Kinds 20000 to 29999 are relayed live to matching subscribers and never written to disk. No AUTH is needed. This is what makes NIP-46 remote signing (kind 24133) work for anyone.
- **Profiles and relay lists are public.** Kind 0 (profile) and kind 10002 (relay list) exist so other people can find you, and clients read them without signing in. Any pubkey may publish its own (the signature proves authorship) and anyone may read them. Both are replaceable, so the relay keeps at most one of each per pubkey. They are shape-checked and capped per connection.

**What an empty `writers` list means:** nobody can store private events and nobody can read them. The relay still carries ephemeral traffic (so it works as a NIP-46 signing relay) and still stores and serves kinds 0 and 10002. Add your own hex pubkey to `writers` to use it as private storage too.

## Quick start

Requires Node.js 24 or newer. Node runs the `.ts` files directly, so there is nothing to compile.

```sh
npm install
cp config.example.json config.json   # optional; edit it, then:
npm start
```

The relay listens on `ws://localhost:7777`. Check it:

```sh
curl -H 'Accept: application/nostr+json' http://localhost:7777
```

Run the checks:

```sh
npm run typecheck
npm test
```

## How it works

A WebSocket frame goes through these steps, all in `src/relay.ts`:

1. Size check on the raw bytes, before parsing.
2. Per-connection message rate check.
3. JSON parse and a second size check that depends on what the frame carries (only a kind 22600 EVENT may be large).
4. Dispatch on the message type: `EVENT`, `REQ`, `CLOSE` or `AUTH`.

An `EVENT` is checked for a valid id and signature, content and tag limits, then sorted into one of the three lanes above (ephemeral, public, private). Private events need an authenticated writer. Accepted events are stored, with replaceable kinds replacing older versions, and then delivered to every live subscription that matches and is allowed to see them.

A `REQ` is validated (sub id, filter count and shape), then: ephemeral-only subscriptions are registered with no AUTH and get an immediate `EOSE`; subscriptions for only public kinds are served without AUTH; anything else needs AUTH. Stored results are filtered once more by the read rule before they are sent.

### Files

| File | Responsibility |
| --- | --- |
| `src/index.ts` | Entry point: loads config, starts the server, handles shutdown signals |
| `src/config.ts` | Defaults, JSON file and environment variables, validation |
| `src/server.ts` | HTTP server, NIP-11 document, `/health`, WebSocket wiring, ping heartbeat, periodic maintenance |
| `src/relay.ts` | The protocol: EVENT, REQ, CLOSE, AUTH, the three lanes, live delivery |
| `src/auth.ts` | NIP-42 challenge and verification, the read rule |
| `src/crypto.ts` | Event id (SHA-256 of the serialized event) and Schnorr signature verification |
| `src/nip-16.ts` | Which kinds are regular, replaceable, parameterized replaceable or ephemeral |
| `src/public-kinds.ts` | The kind 0 and 10002 exception and their shape checks |
| `src/harness.ts` | The kind 22600 large ephemeral lane |
| `src/filters.ts` | Filter matching in memory and the SQL query builder |
| `src/store.ts` | The `Store` interface and its SQLite implementation (`node:sqlite`) |
| `src/rate-limiter.ts` | Token-bucket rate limiter |
| `src/validation.ts` | Filter shape checks and a small JSON logger |
| `src/types.ts` | Shared types |

To use a different database, implement the `Store` interface in `src/store.ts` and pass it to `startServer(config, store)`.

### The kind 22600 lane

NostrKey's browser harness streams messages between an agent and the browser extension as ephemeral kind 22600 events, NIP-44 encrypted. A full NIP-44 chunk is about 87 KB of base64, far over the 4 KB default. So kind 22600 alone gets a 128 KB frame and 96 KB content limit and its own rate budget (600 per minute per pubkey and per connection). To stop one socket from pulling every large frame, a subscription that can receive kind 22600 must name its recipients with 1 to 4 `#p` values. If you have no use for it, it costs nothing; it is a worked example of giving one kind different limits.

## Configuration

Settings come from built-in defaults, then a JSON file (the path in `RELAY_CONFIG`, or `./config.json` if present), then environment variables. Later sources win.

| JSON key | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `port` | `RELAY_PORT` | `7777` | Port for HTTP and WebSocket |
| `host` | `RELAY_HOST` | `0.0.0.0` | Address to bind. Use `127.0.0.1` behind a reverse proxy |
| `databasePath` | `RELAY_DB_PATH` | `./relay.sqlite` | SQLite file |
| `info.name` | `RELAY_NAME` | `Private relay` | NIP-11 name |
| `info.description` | `RELAY_DESCRIPTION` | (short description) | NIP-11 description |
| `info.pubkey` | `RELAY_PUBKEY` | empty | Operator hex pubkey for NIP-11 |
| `info.contact` | `RELAY_CONTACT` | empty | Operator contact for NIP-11 |
| `relayHosts` | `RELAY_HOSTS` (comma separated) | `["localhost"]` | Hostnames a NIP-42 AUTH event's `relay` tag may name. Set this to your public hostname, for example `relay.example.org` |
| `writers` | `RELAY_WRITERS` (comma separated) | `[]` | Hex pubkeys that may store and read private events. Empty means nobody (see above). npub is not accepted |
| `limits.maxMessageLength` | | `4096` | Largest frame in bytes (kind 22600 excepted) |
| `limits.maxContentLength` | | `4096` | Largest `content` in characters (kind 22600 excepted) |
| `limits.maxSubscriptions` | | `20` | Open subscriptions per connection |
| `limits.maxFilters` | | `10` | Filters per REQ |
| `limits.maxFilterArrayItems` | | `256` | Items in any one filter array |
| `limits.maxEventTags` | | `2000` | Tags per event |
| `limits.maxSubIdLength` | | `64` | Subscription id length |
| `limits.maxMessagesPerSecond` | | `30` | Messages of any type per connection per second |
| `limits.eventsPerMinute` | | `60` | Events per pubkey per minute |
| `limits.reqsPerMinute` | | `30` | REQs per pubkey (or per anonymous connection) per minute |
| `limits.publicWritesPerConnPerMinute` | | `10` | Kind 0 and 10002 writes per connection per minute |

Example:

```sh
RELAY_HOSTS=relay.example.org RELAY_WRITERS=<your hex pubkey> npm start
```

## Supported NIPs

- **NIP-01** basic protocol: `EVENT`, `REQ`, `CLOSE`, `EOSE`, `OK`, `NOTICE`, `CLOSED`
- **NIP-11** relay information document over HTTP on the same port
- **NIP-16 / NIP-33** replaceable, parameterized replaceable and ephemeral events
- **NIP-20** `OK` command results with machine-readable prefixes (`invalid:`, `restricted:`, `auth-required:`, `rate-limited:`, `duplicate:`)
- **NIP-40** expiration: expired events are refused, hidden from queries and deleted every five minutes
- **NIP-42** authentication
- **NIP-46** remote signing traffic (kind 24133) passes through as ephemeral
- **NIP-65** relay lists (kind 10002) are public

## Running behind a reverse proxy with TLS

Clients expect `wss://`. Let a reverse proxy terminate TLS and forward to the relay on localhost. Bind the relay to `127.0.0.1` and set `relayHosts` to the public hostname, because that is what clients put in their AUTH `relay` tag.

Caddy (gets a certificate automatically):

```
relay.example.org {
    reverse_proxy 127.0.0.1:7777
}
```

nginx:

```nginx
server {
    listen 443 ssl;
    server_name relay.example.org;
    ssl_certificate     /etc/letsencrypt/live/relay.example.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/relay.example.org/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:7777;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 1h;
    }
}
```

The relay pings each connection every 30 seconds, which keeps idle connections open through most proxies and drops dead ones.

## What was intentionally left out

The relay this is derived from runs on a hosted serverless platform and is part of a larger product. These parts were removed or changed:

- **Platform specifics.** Connection hibernation, per-object storage of subscriptions and the hosted SQL database are replaced by a plain Node process holding connections in memory and a local SQLite file. Subscriptions do not survive a restart; clients reconnect and resubscribe, as they do with any relay.
- **Hosted accounts.** Per-user relays, account management, storage quotas and the admin API are gone. This relay has one set of writers, set in config.
- **Scoped access tokens.** The original can grant another pubkey read or write access to selected kinds through tokens created by its admin API. With no admin API there is no way to create them, so they were removed. The read rule is now simply: public kinds for everyone, everything else for writers.
- **App-specific open kinds.** A handful of application data kinds that the original stores for any pubkey were removed. Add your own in `src/relay.ts` if you need them.
- **CORS allowlist.** The original only allowed its own web origins. Here the NIP-11 document allows any origin, as NIP-11 recommends.
- **Encryption at rest.** The original does not encrypt stored events either. Event content is stored as received, which for private Nostr data is usually already NIP-44 encrypted by the client.

## License

MIT. See `LICENSE`.


---

## Support

☕ If this project saved you time or taught you something, you can [buy me a coffee](https://buymeacoffee.com/vveerrgg). Built and shared freely by [@vveerrgg](https://github.com/vveerrgg).
