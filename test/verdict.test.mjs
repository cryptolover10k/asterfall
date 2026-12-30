import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentFee, decideVerdict } from '../lib/verdict.js';

const fixedFee = (pct) => currentFee(
  { cliffFeeNumerator: BigInt(Math.round(pct * 10_000_000)), firstFactor: 0, secondFactor: 0n, thirdFactor: 0n, baseFeeMode: 0 }, 9999);
const base = {
  migrated: false, progressPct: 30, fee: fixedFee(0.25),
  top10Pct: 25, largestPct: 5, creatorHoldingPct: 2,
  devSells: 0, ageMinutes: 60, buysH1: 50, sellsH1: 40,
};

// --- fee scheduler maths (values from real configs seen 2026-12-30) ---
test('fixed 0.25% fee stays 0.25% and is not decaying', () => {
  const f = fixedFee(0.25);
  assert.equal(f.feeNowPct, 0.25);
  assert.equal(f.decaying, false);
});
test('linear 90% cliff, 10 periods x 1s, 8.8pp/period: start/mid/floor', () => {
  const cfg = { cliffFeeNumerator: 900_000_000n, firstFactor: 10, secondFactor: 1n, thirdFactor: 88_000_000n, baseFeeMode: 0 };
  assert.equal(currentFee(cfg, 0).feeNowPct, 90);
  assert.ok(Math.abs(currentFee(cfg, 5).feeNowPct - 46) < 0.01);
  const done = currentFee(cfg, 60);
  assert.ok(Math.abs(done.feeNowPct - 2) < 0.01);
  assert.equal(done.decaying, false);
  assert.equal(currentFee(cfg, 3).decaying, true);
  assert.equal(currentFee(cfg, 3).pointsToFloor, 7);
});
test('exponential scheduler decays toward floor, never below', () => {
  const cfg = { cliffFeeNumerator: 500_000_000n, firstFactor: 600, secondFactor: 1n, thirdFactor: 64n, baseFeeMode: 1 };
  const f = currentFee(cfg, 600);
  assert.ok(f.feeNowPct > 0.9 && f.feeNowPct < 1.2, `got ${f.feeNowPct}`);
  assert.equal(currentFee(cfg, 0).feeNowPct, 50);
});
test('rate limiter mode reports cliff fee, not decaying', () => {
  const f = currentFee({ cliffFeeNumerator: 10_000_000n, firstFactor: 0, secondFactor: 0n, thirdFactor: 0n, baseFeeMode: 2 }, 100);
  assert.equal(f.feeNowPct, 1);
  assert.equal(f.decaying, false);
});
test('elapsed before activation does not go negative-period', () => {
  const cfg = { cliffFeeNumerator: 900_000_000n, firstFactor: 10, secondFactor: 1n, thirdFactor: 88_000_000n, baseFeeMode: 0 };
  assert.equal(currentFee(cfg, -5).feeNowPct, 90);
});

// --- verdict states ---
test('migrated pool reads already graduated', () => {
  assert.equal(decideVerdict({ ...base, migrated: true, progressPct: 100 }).state, 'graduation');
});
test('98% progress, fixed fee, spread holders -> graduation track', () => {
  assert.equal(decideVerdict({ ...base, progressPct: 98.7 }).state, 'graduation');
});
test('85% progress with clean flags -> graduation track', () => {
  assert.equal(decideVerdict({ ...base, progressPct: 85.6 }).state, 'graduation');
});
test('young curve, nothing wrong -> wait, not proven', () => {
  const v = decideVerdict({ ...base, progressPct: 13.2 });
  assert.equal(v.state, 'wait');
  assert.match(v.title, /not proven/);
});
test('decaying 46% fee -> wait, fee decaying (never assumed for fixed fees)', () => {
  const fee = currentFee({ cliffFeeNumerator: 900_000_000n, firstFactor: 10, secondFactor: 1n, thirdFactor: 88_000_000n, baseFeeMode: 0 }, 5);
  const v = decideVerdict({ ...base, progressPct: 60, fee });
  assert.equal(v.state, 'wait');
  assert.match(v.title, /fee is still decaying/);
});
test('fixed 2% fee at 60% progress is not a fee trap', () => {
  const v = decideVerdict({ ...base, progressPct: 60, fee: fixedFee(2) });
  assert.equal(v.state, 'graduation');
});
test('top10 at 74% -> burnout', () => {
  assert.equal(decideVerdict({ ...base, top10Pct: 74, largestPct: 40 }).state, 'burnout');
});
test('single wallet 36% -> burnout even with low top10 rest', () => {
  assert.equal(decideVerdict({ ...base, top10Pct: 55, largestPct: 36 }).state, 'burnout');
});
test('creator sold out before halfway -> burnout', () => {
  assert.equal(decideVerdict({ ...base, progressPct: 30, devSells: 3, creatorHoldingPct: 0 }).state, 'burnout');
});
test('creator sold after 80% progress -> warn flag, not burnout', () => {
  const v = decideVerdict({ ...base, progressPct: 80, devSells: 2, creatorHoldingPct: 0 });
  assert.notEqual(v.state, 'burnout');
  assert.ok(v.flags.some((f) => f.level === 'warn' && /creator/i.test(f.text)));
});
test('stalled curve: 8% after 9 hours -> burnout', () => {
  assert.equal(decideVerdict({ ...base, progressPct: 8, ageMinutes: 540 }).state, 'burnout');
});
test('young low-progress curve is not called stalled', () => {
  assert.equal(decideVerdict({ ...base, progressPct: 8, ageMinutes: 20 }).state, 'wait');
});
test('unknown holders degrade honestly, verdict still issued', () => {
  const v = decideVerdict({ ...base, progressPct: 90, top10Pct: null, largestPct: null });
  assert.equal(v.state, 'graduation');
  assert.ok(v.flags.some((f) => f.level === 'unknown'));
});
test('unknown creator holding is labelled, not invented', () => {
  const v = decideVerdict({ ...base, creatorHoldingPct: null, devSells: null });
  assert.ok(v.flags.some((f) => f.level === 'unknown' && /creator/i.test(f.text)));
});
test('sellers winning the hour adds a warn flag', () => {
  const v = decideVerdict({ ...base, buysH1: 20, sellsH1: 60 });
  assert.ok(v.flags.some((f) => f.level === 'warn' && /sellers/i.test(f.text)));
});
test('past halfway with a warn flag waits instead of graduating', () => {
  const v = decideVerdict({ ...base, progressPct: 60, top10Pct: 45 });
  assert.equal(v.state, 'wait');
});
test('every verdict carries at least one flag with a level', () => {
  for (const p of [5, 40, 80]) {
    const v = decideVerdict({ ...base, progressPct: p });
    assert.ok(v.flags.length >= 2 && v.flags.every((f) => f.level && f.text));
  }
});
