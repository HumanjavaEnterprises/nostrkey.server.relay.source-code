/** Input checks for REQ filters, plus a tiny structured logger. */

/** Returns an error string for a malformed filter, or null when it is fine. */
export function filterError(filter: unknown, maxArrayItems: number): string | null {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return 'filter must be an object';
  for (const [key, value] of Object.entries(filter as Record<string, unknown>)) {
    if (Array.isArray(value) && value.length > maxArrayItems) {
      return `filter field "${key}" exceeds maximum of ${maxArrayItems} items`;
    }
    if (key === 'ids' || key === 'authors' || (key.startsWith('#') && key.length === 2)) {
      if (!Array.isArray(value) || !value.every(v => typeof v === 'string')) return `filter field "${key}" must be an array of strings`;
    } else if (key === 'kinds') {
      if (!Array.isArray(value) || !value.every(v => Number.isInteger(v))) return 'filter field "kinds" must be an array of integers';
    } else if (key === 'since' || key === 'until' || key === 'limit') {
      if (typeof value !== 'number' || !Number.isFinite(value)) return `filter field "${key}" must be a number`;
    }
  }
  return null;
}

type LogLevel = 'info' | 'warn' | 'error';

let quiet = false;
/** Silence logging (used by tests). */
export function setQuiet(value: boolean): void {
  quiet = value;
}

export function log(level: LogLevel, event: string, data?: Record<string, unknown>): void {
  if (quiet) return;
  const json = JSON.stringify({ ts: new Date().toISOString(), level, event, ...(data && { data }) });
  if (level === 'error') console.error(json);
  else if (level === 'warn') console.warn(json);
  else console.log(json);
}
