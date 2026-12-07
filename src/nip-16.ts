import type { NostrEvent } from './types.ts';

export type EventTreatment = 'regular' | 'replaceable' | 'ephemeral' | 'parameterized_replaceable';

const REPLACEABLE_KINDS = new Set([0, 3, 41]);

export function getEventTreatment(kind: number): EventTreatment {
  if (kind >= 20000 && kind < 30000) return 'ephemeral';
  if (kind >= 10000 && kind < 20000 || REPLACEABLE_KINDS.has(kind)) return 'replaceable';
  if (kind >= 30000 && kind < 40000) return 'parameterized_replaceable';
  return 'regular';
}

export function extractDTag(event: NostrEvent): string | null {
  if (getEventTreatment(event.kind) !== 'parameterized_replaceable') return null;
  const dTag = event.tags.find(t => t[0] === 'd');
  return dTag ? (dTag[1] ?? '') : '';
}
