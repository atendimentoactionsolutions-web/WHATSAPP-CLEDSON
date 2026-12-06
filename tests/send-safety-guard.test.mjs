import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SAFE_LIMITS,
  sanitizeSafetyConfig,
  computeNaturalDelaySec,
  computeNextBatchSize,
  computeBatchPauseSec,
  computeTypingPlan,
  applyWarmupDelay,
  isWithinHumanHours,
  pickHumanAd,
  GroupMetadataCache,
  SendRateTracker,
  classifySendError,
  classifyDisconnect,
  createCampaignCircuitBreaker,
} from '../send-safety-guard.mjs';

test('sanitizeSafetyConfig enforces minimum delay floor and valid bounds', () => {
  const cfg = sanitizeSafetyConfig({
    minDelaySec: 5,
    maxDelaySec: 10,
    batchSize: 15,
    batchPauseMinSec: 10,
    batchPauseMaxSec: 20,
    maxPerHour: 45,
    maxPerDay: 180,
    groupCooldownHours: 3,
  });
  assert.equal(cfg.minDelaySec, SAFE_LIMITS.MIN_DELAY_FLOOR_SEC);
  assert.ok(cfg.maxDelaySec >= cfg.minDelaySec);
  assert.equal(cfg.batchPauseMinSec, 30);
  assert.ok(cfg.batchPauseMaxSec >= cfg.batchPauseMinSec);
});

test('pacing helpers produce natural bounded delays, jittered batches, and varied typing plans', () => {
  for (let i = 0; i < 30; i++) {
    const d = computeNaturalDelaySec(20, 40);
    assert.ok(d >= 20, `expected >= 20, got ${d}`);
    assert.ok(d <= 55, `expected reasonable upper bound, got ${d}`);
  }
  assert.equal(computeNaturalDelaySec(3, 5), SAFE_LIMITS.MIN_DELAY_FLOOR_SEC);

  assert.equal(computeNextBatchSize(0), 0);
  const b = computeNextBatchSize(15, () => 0.5);
  assert.ok(b >= 12 && b <= 18);

  const pause = computeBatchPauseSec(180, 300, () => 0.5);
  assert.equal(pause, 240);

  assert.deepEqual(computeTypingPlan(false), { shouldType: false, durationSec: 0, postPauseMs: 0 });
  assert.equal(computeTypingPlan(true, 100, () => 0.9).shouldType, false);
  const typing = computeTypingPlan(true, 300, () => 0.3);
  assert.equal(typing.shouldType, true);
  assert.ok(typing.durationSec >= 4 && typing.durationSec <= 9);
  assert.ok(typing.postPauseMs >= 600 && typing.postPauseMs <= 1800);

  // Warm-up multiplier slows down first 5 sends
  assert.equal(applyWarmupDelay(20, 0), 27);
  assert.equal(applyWarmupDelay(20, 3), 23);
  assert.equal(applyWarmupDelay(20, 5), 20);

  // Human hours guard (Brasília UTC-3)
  assert.equal(isWithinHumanHours({ enabled: false }).allowed, true);
  assert.equal(isWithinHumanHours({ enabled: true, now: new Date('2026-12-06T15:00:00Z') }).allowed, true); // 12h BRT
  assert.equal(isWithinHumanHours({ enabled: true, now: new Date('2026-12-06T06:00:00Z') }).allowed, false); // 03h BRT

  // Non-repeating ad picker in random mode
  const ads = [{ id: 'a1' }, { id: 'a2' }];
  const picked = pickHumanAd(ads, { rotationMode: 'random', lastAdId: 'a1', rng: () => 0 });
  assert.equal(picked.ad.id, 'a2');
});

test('GroupMetadataCache seeds, updates announce in real time, expires on TTL, and invalidates', () => {
  const cache = new GroupMetadataCache({ ttlMs: 10000, maxSize: 10 });
  const t0 = 100000;
  const seeded = cache.seedFromParticipating(
    {
      '111@g.us': { id: '111@g.us', subject: 'Grupo A', announce: false, participants: [{ id: '1@s.whatsapp.net' }] },
    },
    t0
  );
  assert.equal(seeded, 1);
  assert.equal(cache.get('111@g.us', t0 + 1000).announce, false);

  // Real-time update marks group closed
  cache.applyGroupUpdate({ id: '111@g.us', announce: true }, t0 + 2000);
  assert.equal(cache.get('111@g.us', t0 + 3000).announce, true);

  // Expires after TTL
  assert.equal(cache.get('111@g.us', t0 + 20000), undefined);

  // Explicit invalidation
  cache.set('222@g.us', { id: '222@g.us', subject: 'Grupo B' }, t0);
  cache.invalidate('222@g.us');
  assert.equal(cache.get('222@g.us', t0), undefined);
});

test('SendRateTracker enforces hourly/daily quotas, per-group cooldown, and persists across restarts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cledson-rate-'));
  const file = path.join(dir, 'send_rate_state.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const tracker = new SendRateTracker(file);
  tracker.recordSend('g1@g.us', 'camp_1', now - 10_000);
  tracker.recordSend('g2@g.us', 'camp_1', now - 5_000);

  // Per-group cooldown active for g1 (3 hours)
  const cooldown = tracker.getGroupCooldownRemainingSec('g1@g.us', 3, now);
  assert.ok(cooldown > 10700 && cooldown <= 10800);
  assert.equal(tracker.getGroupCooldownRemainingSec('g3@g.us', 3, now), 0);

  // Hourly limit reached when maxPerHour = 2
  const hourly = tracker.checkQuota({ maxPerHour: 2, maxPerDay: 10 }, now);
  assert.equal(hourly.allowed, false);
  assert.equal(hourly.code, 'HOURLY_LIMIT');
  assert.ok(hourly.waitSec > 0);

  // Daily limit reached when maxPerDay = 2
  const daily = tracker.checkQuota({ maxPerHour: 50, maxPerDay: 2 }, now);
  assert.equal(daily.allowed, false);
  assert.equal(daily.code, 'DAILY_LIMIT');

  // Reload from disk preserves counts & cooldowns
  const reloaded = new SendRateTracker(file);
  assert.equal(reloaded.getStats(now).lastHourCount, 2);
  assert.ok(reloaded.getGroupCooldownRemainingSec('g1@g.us', 3, now) > 0);
});

test('classifySendError and classifyDisconnect handle rate-limits, bans, conflicts, and backoff', () => {
  assert.equal(classifySendError({ data: 429, message: 'rate-overlimit' }), 'RATE_LIMIT');
  assert.equal(classifySendError({ status: 406, message: 'not acceptable' }), 'BAN_OR_RESTRICTED');
  assert.equal(classifySendError(new Error('Account temporarily banned')), 'BAN_OR_RESTRICTED');
  assert.equal(classifySendError({ data: 403, message: 'forbidden' }), 'GROUP_DENIED');
  assert.equal(classifySendError(new Error('Connection Closed')), 'CONNECTION');

  const d403 = classifyDisconnect(403);
  assert.equal(d403.shouldReconnect, false);
  assert.equal(d403.isDanger, true);

  const d401 = classifyDisconnect(401);
  assert.equal(d401.shouldReconnect, false);
  assert.equal(d401.resetSession, true);

  const d440 = classifyDisconnect(440, null, 1, () => 0.5);
  assert.equal(d440.shouldReconnect, true);
  assert.ok(d440.backoffMs >= 12000);

  const d500a1 = classifyDisconnect(500, null, 1, () => 0.5);
  const d500a3 = classifyDisconnect(500, null, 3, () => 0.5);
  assert.ok(d500a3.backoffMs > d500a1.backoffMs);
});

test('campaign circuit breaker pauses on 429, consecutive failures, uncertain streak, and server rejection', () => {
  const cb = createCampaignCircuitBreaker({ maxConsecutiveFailures: 3, maxConsecutiveUncertain: 2 });

  // 2 normal failures don't trip yet; success resets streak
  assert.equal(cb.recordFailure(new Error('random')).trip, false);
  assert.equal(cb.recordFailure(new Error('random')).trip, false);
  cb.recordSuccess();
  assert.equal(cb.recordFailure(new Error('random')).trip, false);
  assert.equal(cb.recordFailure(new Error('random')).trip, false);
  const third = cb.recordFailure(new Error('random'));
  assert.equal(third.trip, true);
  assert.equal(third.severity, 'PAUSE');

  // 429 pauses immediately
  cb.resetStreaks();
  const rl = cb.recordFailure({ data: 429, message: 'rate-overlimit' });
  assert.equal(rl.trip, true);
  assert.equal(rl.severity, 'PAUSE');
  assert.equal(rl.kind, 'RATE_LIMIT');

  // Ban stops immediately
  const ban = cb.recordFailure(new Error('temporarily banned'));
  assert.equal(ban.trip, true);
  assert.equal(ban.severity, 'STOP');

  // Server rejection pauses after 3 rejections (single closed group does not pause whole campaign)
  assert.equal(cb.recordServerRejection('123@g.us').trip, false);
  assert.equal(cb.recordServerRejection('124@g.us').trip, false);
  const rej = cb.recordServerRejection('125@g.us');
  assert.equal(rej.trip, true);
  assert.equal(rej.severity, 'PAUSE');
});
