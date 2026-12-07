export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export interface NostrFilter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  since?: number;
  until?: number;
  limit?: number;
  [key: `#${string}`]: string[] | undefined;
}

/** A filter with its arrays turned into Sets, for fast matching during broadcast. */
export interface ProcessedFilter {
  ids?: Set<string>;
  authors?: Set<string>;
  kinds?: Set<number>;
  since?: number;
  until?: number;
  limit?: number;
  tags: Map<string, Set<string>>;
}

export interface Subscription {
  id: string;
  filters: NostrFilter[];
  processedFilters: ProcessedFilter[];
}

/** NIP-42 state for one connection. */
export interface AuthState {
  challenge: string;
  pubkey: string | null;
  authedAt: number | null;
}
