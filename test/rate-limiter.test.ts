import { describe, it, expect, vi, afterEach } from 'vitest';
import { RateLimiter } from '../src/rate-limiter.ts';

afterEach(() => vi.useRealTimers());

describe('RateLimiter (token bucket)', () => {
  it('allows up to the per-minute budget, then refuses', () => {
    const rl = new RateLimiter(3);
    expect([rl.allow('k'), rl.allow('k'), rl.allow('k'), rl.allow('k')]).toEqual([true, true, true, false]);
  });
  it('keys are independent', () => {
    const rl = new RateLimiter(1);
    expect(rl.allow('a')).toBe(true);
    expect(rl.allow('a')).toBe(false);
    expect(rl.allow('b')).toBe(true);
  });
  it('refills over time', () => {
    vi.useFakeTimers();
    const rl = new RateLimiter(60); // one per second
    for (let i = 0; i < 60; i++) rl.allow('k');
    expect(rl.allow('k')).toBe(false);
    vi.advanceTimersByTime(1100);
    expect(rl.allow('k')).toBe(true);
  });
  it('cleanup drops idle buckets', () => {
    vi.useFakeTimers();
    const rl = new RateLimiter(1);
    rl.allow('k');
    expect(rl.allow('k')).toBe(false);
    vi.advanceTimersByTime(301_000);
    rl.cleanup();
    expect(rl.allow('k')).toBe(true);
  });
});
