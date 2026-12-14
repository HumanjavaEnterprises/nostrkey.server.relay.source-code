import { describe, it, expect } from 'vitest';
import {
  HARNESS_STREAM_KIND,
  HARNESS_MAX_MESSAGE,
  HARNESS_MAX_CONTENT,
  HARNESS_EVENTS_PER_MIN,
  maxFrameSize,
  frameWithinLimit,
  isHarnessKind,
  maxContentForKind,
  eventsPerMinForKind,
  harnessFilterError,
  harnessDeliverableVia,
} from '../src/harness.ts';
import { DEFAULT_LIMITS, resolveConfig } from '../src/config.ts';
import { PASS_THROUGH_MAX_MESSAGE } from '../src/pass-through.ts';
import { relayInfo } from '../src/server.ts';
import { processFilter } from '../src/relay.ts';
import { getEventTreatment } from '../src/nip-16.ts';
import { isEphemeralOnlyFilter } from '../src/auth.ts';

const ev = (kind: number) => ['EVENT', { kind }];
const MAX = DEFAULT_LIMITS.maxMessageLength;

describe('large ephemeral lane (kind 22600)', () => {
  it('22600 is ephemeral and an ephemeral-only filter (no AUTH needed)', () => {
    expect(getEventTreatment(HARNESS_STREAM_KIND)).toBe('ephemeral');
    expect(isEphemeralOnlyFilter([HARNESS_STREAM_KIND])).toBe(true);
    expect(isHarnessKind(HARNESS_STREAM_KIND)).toBe(true);
    expect(isHarnessKind(24133)).toBe(false);
    expect(isHarnessKind('22600')).toBe(false);
  });

  it('pre-parse ceiling is the largest lane (harness or pass-through)', () => {
    expect(maxFrameSize()).toBe(Math.max(HARNESS_MAX_MESSAGE, PASS_THROUGH_MAX_MESSAGE));
  });

  it('small frames pass for anything', () => {
    expect(frameWithinLimit(MAX, ['REQ', 'x', {}])).toBe(true);
    expect(frameWithinLimit(100, ev(1))).toBe(true);
  });

  it('only a 22600 EVENT may use the large lane', () => {
    expect(frameWithinLimit(MAX + 1, ev(HARNESS_STREAM_KIND))).toBe(true);
    expect(frameWithinLimit(HARNESS_MAX_MESSAGE, ev(HARNESS_STREAM_KIND))).toBe(true);
    expect(frameWithinLimit(MAX + 1, ev(24133))).toBe(false);
    expect(frameWithinLimit(MAX + 1, ev(1))).toBe(false);
    expect(frameWithinLimit(MAX + 1, ['REQ', 'x', { kinds: [22600] }])).toBe(false);
    expect(frameWithinLimit(MAX + 1, ['AUTH', { kind: 22600 }])).toBe(false);
    expect(frameWithinLimit(MAX + 1, ['EVENT', null])).toBe(false);
  });

  it('nothing passes above the lane ceiling', () => {
    expect(frameWithinLimit(HARNESS_MAX_MESSAGE + 1, ev(HARNESS_STREAM_KIND))).toBe(false);
  });

  it('content limit is per kind', () => {
    expect(maxContentForKind(HARNESS_STREAM_KIND)).toBe(HARNESS_MAX_CONTENT);
    expect(maxContentForKind(24133)).toBe(DEFAULT_LIMITS.maxContentLength);
    expect(maxContentForKind(1)).toBe(4096);
  });

  it('a full NIP-44 chunk fits: 65535 B plaintext -> base64 payload under the content cap', () => {
    const payloadBytes = 1 + 32 + 2 + 65536 + 32;
    expect(Math.ceil(payloadBytes / 3) * 4).toBeLessThanOrEqual(HARNESS_MAX_CONTENT);
  });

  it('NIP-11 advertises the lane maxima', () => {
    const info = relayInfo(resolveConfig()) as { limitation: Record<string, number> };
    expect(info.limitation.max_message_length).toBe(HARNESS_MAX_MESSAGE);
    expect(info.limitation.max_content_length).toBe(HARNESS_MAX_CONTENT);
  });

  it('22600 gets its own budget, other ephemeral kinds keep the default', () => {
    expect(eventsPerMinForKind(HARNESS_STREAM_KIND)).toBe(HARNESS_EVENTS_PER_MIN);
    expect(HARNESS_EVENTS_PER_MIN).toBe(600);
    expect(eventsPerMinForKind(24133)).toBe(DEFAULT_LIMITS.eventsPerMinute);
    expect(DEFAULT_LIMITS.eventsPerMinute).toBe(60);
  });

  it('22600 subscriptions must name 1..4 recipients with #p', () => {
    const p = 'a'.repeat(64);
    expect(harnessFilterError([{ kinds: [22600] }])).toMatch(/#p/);
    expect(harnessFilterError([{ kinds: [22600], '#p': [] }])).toMatch(/#p/);
    expect(harnessFilterError([{ kinds: [22600], '#p': [p, p, p, p, p] }])).toMatch(/at most 4/);
    expect(harnessFilterError([{ kinds: [22600], '#p': [p] }])).toBeNull();
    expect(harnessFilterError([{ kinds: [24133] }])).toBeNull(); // NIP-46 unchanged
    expect(harnessFilterError([{ kinds: [24133] }, { kinds: [22600, 24133] }])).toMatch(/#p/);
  });
});

describe('22600 delivery-time gate', () => {
  const p = 'a'.repeat(64);
  it('a filter with no kinds and no #p (authed `{}`) never carries a 22600 frame', () => {
    expect(harnessFilterError([{}])).toBeNull();
    expect(harnessDeliverableVia(processFilter({}))).toBe(false);
    expect(harnessDeliverableVia(processFilter({ authors: [p] }))).toBe(false);
  });
  it('delivers through a filter naming 1..4 recipients', () => {
    expect(harnessDeliverableVia(processFilter({ '#p': [p] }))).toBe(true);
    expect(harnessDeliverableVia(processFilter({ kinds: [22600], '#p': [p, 'b'.repeat(64)] }))).toBe(true);
    expect(harnessDeliverableVia(processFilter({ '#p': ['1', '2', '3', '4', '5'] }))).toBe(false);
  });
});
