/**
 * Configuration.
 *
 * Values are resolved in this order, later ones winning:
 *   1. built-in defaults (below)
 *   2. a JSON file: the path in RELAY_CONFIG, or ./config.json if it exists
 *   3. environment variables (RELAY_PORT, RELAY_HOST, ...)
 *
 * See config.example.json and the README for every option.
 */
import { existsSync, readFileSync } from 'node:fs';

export interface Limits {
  /** Largest frame for everything except a kind 22600 EVENT, in bytes. */
  maxMessageLength: number;
  /** Largest event.content for everything except kind 22600, in characters. */
  maxContentLength: number;
  maxSubscriptions: number;
  maxFilters: number;
  maxFilterArrayItems: number;
  maxEventTags: number;
  maxSubIdLength: number;
  /** Messages of any type per connection per second. */
  maxMessagesPerSecond: number;
  /** Events per pubkey per minute. */
  eventsPerMinute: number;
  /** REQs per pubkey (or per anonymous connection) per minute. */
  reqsPerMinute: number;
  /** Writes of public kinds (0, 10002) per connection per minute. */
  publicWritesPerConnPerMinute: number;
}

export interface RelayConfig {
  port: number;
  host: string;
  databasePath: string;
  info: {
    name: string;
    description: string;
    /** Hex pubkey of the operator, shown in NIP-11. Optional. */
    pubkey: string;
    contact: string;
  };
  /**
   * Hostnames a NIP-42 AUTH event's relay tag may name, for example "relay.example.org".
   * Must match what clients put in the relay tag, which is the URL they connected to.
   */
  relayHosts: string[];
  /**
   * Hex pubkeys allowed to store events and read stored events.
   * Empty means nobody can: the relay then only carries ephemeral traffic
   * and the public kinds 0 and 10002.
   */
  writers: string[];
  limits: Limits;
}

export const DEFAULT_LIMITS: Limits = {
  maxMessageLength: 4096,
  maxContentLength: 4096,
  maxSubscriptions: 20,
  maxFilters: 10,
  maxFilterArrayItems: 256,
  maxEventTags: 2000,
  maxSubIdLength: 64,
  maxMessagesPerSecond: 30,
  eventsPerMinute: 60,
  reqsPerMinute: 30,
  publicWritesPerConnPerMinute: 10,
};

export const DEFAULT_CONFIG: RelayConfig = {
  port: 7777,
  host: '0.0.0.0',
  databasePath: './relay.sqlite',
  info: {
    name: 'Private relay',
    description:
      'Private by default: stored events need NIP-42 AUTH from an allowed pubkey. Ephemeral events (including NIP-46 remote signing) pass through without being stored. Profiles (kind 0) and relay lists (kind 10002) are public.',
    pubkey: '',
    contact: '',
  },
  relayHosts: ['localhost'],
  writers: [],
  limits: DEFAULT_LIMITS,
};

const HEX_64 = /^[0-9a-f]{64}$/;

function list(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value.split(',').map(s => s.trim()).filter(Boolean);
}

function int(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(`config: ${name} must be an integer`);
  return n;
}

/** Build the config from defaults, an optional JSON file and the environment. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, file?: string): RelayConfig {
  const path = file ?? env.RELAY_CONFIG ?? (existsSync('./config.json') ? './config.json' : undefined);
  let fromFile: Partial<RelayConfig> = {};
  if (path) fromFile = JSON.parse(readFileSync(path, 'utf8')) as Partial<RelayConfig>;
  return resolveConfig(fromFile, env);
}

/** Merge a partial config (from a file or a test) and the environment over the defaults, then validate. */
export function resolveConfig(partial: Partial<RelayConfig> = {}, env: NodeJS.ProcessEnv = {}): RelayConfig {
  const cfg: RelayConfig = {
    port: partial.port ?? DEFAULT_CONFIG.port,
    host: partial.host ?? DEFAULT_CONFIG.host,
    databasePath: partial.databasePath ?? DEFAULT_CONFIG.databasePath,
    info: { ...DEFAULT_CONFIG.info, ...partial.info },
    relayHosts: partial.relayHosts ?? DEFAULT_CONFIG.relayHosts,
    writers: partial.writers ?? DEFAULT_CONFIG.writers,
    limits: { ...DEFAULT_LIMITS, ...partial.limits },
  };

  cfg.port = int(env.RELAY_PORT, 'RELAY_PORT') ?? cfg.port;
  cfg.host = env.RELAY_HOST ?? cfg.host;
  cfg.databasePath = env.RELAY_DB_PATH ?? cfg.databasePath;
  cfg.info.name = env.RELAY_NAME ?? cfg.info.name;
  cfg.info.description = env.RELAY_DESCRIPTION ?? cfg.info.description;
  cfg.info.contact = env.RELAY_CONTACT ?? cfg.info.contact;
  cfg.info.pubkey = env.RELAY_PUBKEY ?? cfg.info.pubkey;
  cfg.relayHosts = list(env.RELAY_HOSTS) ?? cfg.relayHosts;
  cfg.writers = list(env.RELAY_WRITERS) ?? cfg.writers;

  cfg.relayHosts = cfg.relayHosts.map(h => h.toLowerCase());
  cfg.writers = cfg.writers.map(w => w.toLowerCase());
  for (const w of cfg.writers) {
    if (!HEX_64.test(w)) throw new Error(`config: writer "${w}" is not a 64-character hex pubkey (npub is not accepted here)`);
  }
  if (cfg.info.pubkey && !HEX_64.test(cfg.info.pubkey)) throw new Error('config: info.pubkey must be a 64-character hex pubkey');
  if (cfg.relayHosts.length === 0) throw new Error('config: relayHosts must name at least one hostname');
  return cfg;
}
