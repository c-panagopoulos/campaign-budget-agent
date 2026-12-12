// Decision facts (ADR-018): deterministic facts behind "what would change the plan".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Dataset, readCsv, normaliseRequest, resolveDatasetDir } from '../src/repo/index.js';
import { decisionFacts } from '../src/evidence/index.js';

const codeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = resolveDatasetDir(codeRoot, []);
const ds = new Dataset(dir);
const reqs = readCsv(path.join(dir, 'sample_marketing_requests.csv')).map(normaliseRequest);
const byId = Object.fromEntries(reqs.map((r) => [r.case_id, r]));

test('case_01: status, ranking, headroom and pending report', () => {
  const f = decisionFacts(ds.view(byId.case_01));
  assert.match(f.limit_rule, /rises above 10%/);
  const p = (ad, sc) => f.pairs.find((x) => x.ad_variant_id === ad && x.scope_id === sc);
  assert.equal(p('ad_12', 'scope_110').status, 'passes the numeric checks');
  assert.match(p('ad_12', 'scope_110').headroom, /up to 1 more .*2\/25 = 8%.*fails at 2 more \(3\/25 = 12%\)/); // 1/25 → at most 2/25 under 10%
  assert.match(p('ad_13', 'scope_29').headroom, /up to 2 more .*3\/30 = 10%.*fails at 3 more \(4\/30 = 13.33%\)/); // 1/30 → at most 3/30
  assert.match(p('ad_13', 'scope_110').status, /does not meet/);
  assert.equal(f.pending_reports.length, 1);
  assert.equal(f.pending_reports[0].settles_before_deadline, false);
});

test('every sample: funded gold pairs qualify in decision facts', () => {
  const gold = readCsv(path.join(dir, 'sample_output.csv'));
  for (const g of gold) {
    const f = decisionFacts(ds.view(byId[g.case_id]));
    for (const a of JSON.parse(g.allocations_json).filter((x) => x.amount_usd > 0)) {
      const p = f.pairs.find((x) => x.ad_variant_id === a.ad_variant_id && x.scope_id === a.scope_id);
      assert.ok(p, `${g.case_id} ${a.ad_variant_id}/${a.scope_id} missing`);
      assert.equal(p.status, 'passes the numeric checks', `${g.case_id} ${a.ad_variant_id}/${a.scope_id}`);
    }
  }
});
