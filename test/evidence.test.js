import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Dataset, readCsv, normaliseRequest, resolveDatasetDir } from '../src/repo/index.js';
import {
  round2, meetsLimit, estimateTest, casePairs, spendCap, abComparison, videoSegments, msToClock,
} from '../src/evidence/index.js';

const DATASET = resolveDatasetDir(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const ds = new Dataset(DATASET);
const samples = new Map(readCsv(path.join(DATASET, 'sample_marketing_requests.csv')).map((r) => [r.case_id, normaliseRequest(r)]));
const pair = (pairs, ad, scope) => pairs.find((p) => p.ad_variant_id === ad && p.scope_id === scope);

test('round2 is half-to-even like the worked samples', () => {
  assert.equal(round2(9.125), 9.12);
  assert.equal(round2(8.125), 8.12);
  assert.equal(round2(3.335), 3.33); // binary 3.3349999 → 3.33
  assert.equal(round2(4.775), 4.78);
  assert.equal(round2(null), null);
});

test('meetsLimit handles both operators and unknown values', () => {
  assert.equal(meetsLimit(10, '<=', 10), true);
  assert.equal(meetsLimit(10.01, '<=', 10), false);
  assert.equal(meetsLimit(80, '>=', 80), true);
  assert.equal(meetsLimit(79.9, '>=', 80), false);
  assert.equal(meetsLimit(null, '<=', 10), null);
});

test('cutoff: a secondary report revised after as_of is not visible (case_01, Seattle text)', () => {
  const view = ds.view(samples.get('case_01'));
  const p = pair(casePairs(view), 'ad_12', 'scope_29');
  assert.equal(p.secondary.status, 'pending');
  assert.equal(p.secondary.value, null);
  assert.equal(p.secondary.meets_limit, null);
  assert.ok(!p.sources.includes('secondary-report_05'), 'secondary-report_05 (reported 06-08) must not leak');
  assert.deepEqual(p.pending.map((x) => x.settles_on), ['2026-06-08']);
});

test('cutoff: the same report becomes visible when as_of moves past it', () => {
  const later = { ...samples.get('case_01'), as_of: '2026-06-08' };
  const p = pair(casePairs(ds.view(later)), 'ad_12', 'scope_29');
  assert.equal(p.secondary.status, 'confirmed');
  assert.equal(p.secondary.value, 0);
});

test('caps: ad limit tighter than the scope cap wins (case_01 Boston text: $70 scope, $55 limit)', () => {
  const cap = spendCap(ds.view(samples.get('case_01')), 'ad_12', 'scope_110');
  assert.equal(cap.scope_cap_usd, 70);
  assert.equal(cap.ad_limit.limit_id, 'ad-limit_01');
  assert.equal(cap.effective_cap_usd, 55);
});

test('caps: an ad limit effective after as_of is ignored', () => {
  const req = { ...samples.get('case_01'), as_of: '2026-06-04' };
  const cap = spendCap(ds.view(req), 'ad_12', 'scope_110');
  assert.equal(cap.ad_limit, null);
  assert.equal(cap.effective_cap_usd, 70);
});

test('poka-yoke: a case cannot read another case\'s scope', () => {
  const view = ds.view(samples.get('case_01'));
  assert.equal(view.scope('scope_40'), null); // IKEA scope from case_02
  assert.deepEqual(view.deliveries('scope_40'), []);
});

test('metrics: cost per outcome and secondary rate (case_01 Boston video)', () => {
  const p = pair(casePairs(ds.view(samples.get('case_01'))), 'ad_13', 'scope_110');
  assert.equal(p.spend_usd, 72);
  assert.equal(p.qualifying_outcomes, 12);
  assert.equal(p.primary.value, 6);
  assert.equal(p.secondary.value, 12);
  assert.equal(p.secondary.meets_limit, false);
});

test('metrics: net value = outcomes x unit value - spend (case_12, ad_51 Midwest)', () => {
  const p = pair(casePairs(ds.view(samples.get('case_12'))), 'ad_51', 'scope_46');
  assert.equal(p.primary.name, 'net_value');
  assert.equal(p.primary.value, 436); // 19 x 26 - 58
});

test('metrics: net value with a unit value supplied by the agent overrides the empty CSV field', () => {
  const req = { ...samples.get('case_12'), outcome_value_usd: null };
  const without = pair(casePairs(ds.view(req)), 'ad_51', 'scope_46');
  assert.equal(without.primary.status, 'unavailable');
  const withValue = pair(casePairs(ds.view(req), { ad_51: { unitValueUsd: 26 } }), 'ad_51', 'scope_46');
  assert.equal(withValue.primary.value, 436);
});

test('A/B: completed comparison arms are pooled with their metrics (ab-test_01)', () => {
  const ab = abComparison(ds.view(samples.get('case_01')), 'ab-test_01');
  assert.deepEqual(ab.arms.map((a) => [a.arm_id, a.primary.value, a.secondary.value]), [['arm_01', 6, 12], ['arm_02', 9, 4]]);
});

test('video segments carry clock windows (00:03–00:04)', () => {
  const v = videoSegments(ds.view(samples.get('case_01')), 'delivery_03');
  assert.equal(v.segments[1].window, '00:03–00:04');
  assert.equal(v.segments[1].segment_report_id, 'video-segment_02');
  assert.equal(msToClock(7800), '00:07.8');
});

test('test feasibility matches the worked samples (case_636 fits, case_637 short by $20)', () => {
  assert.deepEqual(
    estimateTest({ budgetUsd: 150, rolloutUsd: 90, perArmUsd: 25 }),
    { estimated_cost_usd: 50, available_for_test_usd: 60, fits_budget: true, shortfall_usd: 0, max_per_arm_usd_affordable: 30 },
  );
  const short = estimateTest({ budgetUsd: 150, rolloutUsd: 120, perArmUsd: 25 });
  assert.equal(short.fits_budget, false);
  assert.equal(short.shortfall_usd, 20);
  assert.equal(short.max_per_arm_usd_affordable, 15);
});

test('test feasibility checks the deadline when dates are given', () => {
  const r = estimateTest({ budgetUsd: 100, rolloutUsd: 40, perArmUsd: 20, startDate: '2026-06-05',
    deliveryDays: 2, reportingDays: 3, resultNeededBy: '2026-06-09' });
  assert.equal(r.result_ready_on, '2026-06-10');
  assert.equal(r.fits_deadline, false);
});
