// Checks the evidence engine against the worked samples, without any LLM call.
//
//  1. Every decision_metrics row in sample_output.csv: spend, outcomes, primary value/status,
//     secondary value/status/meets_limit must equal what the engine computes.
//  2. Every gold allocation must fit the engine's effective cap and be on an eligible scope.
//
// Usage: node scripts/check-evidence.js [--dataset ../dataset] [--verbose]

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Dataset, readCsv, normaliseRequest } from '../src/repo/index.js';
import { casePairs } from '../src/evidence/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const datasetDir = args.includes('--dataset') ? args[args.indexOf('--dataset') + 1] : path.join(here, '../../dataset');
const verbose = args.includes('--verbose');

const ds = new Dataset(datasetDir);
const requests = new Map(readCsv(path.join(datasetDir, 'sample_marketing_requests.csv')).map((r) => [r.case_id, normaliseRequest(r)]));
const gold = readCsv(path.join(datasetDir, 'sample_output.csv'));

const tally = { rows: 0, fieldsChecked: 0, fieldMismatches: 0, missingPairs: 0, allocations: 0, allocationViolations: 0 };
const problems = [];
const eq = (a, b) => (a === null || a === undefined ? b === null || b === undefined : b !== null && b !== undefined && Math.abs(Number(a) - Number(b)) < 0.01);

for (const g of gold) {
  const req = requests.get(g.case_id);
  const view = ds.view(req);
  const pairs = new Map(casePairs(view).map((p) => [`${p.ad_variant_id}|${p.scope_id}`, p]));

  for (const m of JSON.parse(g.decision_metrics_json)) {
    tally.rows += 1;
    const key = `${m.ad_variant_id}|${m.scope?.scope_id}`;
    const p = pairs.get(key);
    if (!p) { tally.missingPairs += 1; problems.push(`${g.case_id} ${key}: pair not found by engine`); continue; }
    const checks = [
      ['spend_usd', m.spend_usd, p.spend_usd],
      ['qualifying_outcomes', m.qualifying_outcomes, p.qualifying_outcomes],
      ['primary.value', m.primary?.value, p.primary.value],
      ['primary.status', m.primary?.status, p.primary.status],
      ['secondary.value', m.secondary?.value, p.secondary.value],
      ['secondary.status', m.secondary?.status, p.secondary.status],
      ['secondary.meets_limit', m.secondary?.meets_limit, p.secondary.meets_limit],
    ];
    for (const [field, want, got] of checks) {
      if (want === undefined) continue; // the gold row does not report this field
      tally.fieldsChecked += 1;
      const ok = typeof want === 'string' || typeof want === 'boolean' ? want === got : eq(want, got);
      if (!ok) { tally.fieldMismatches += 1; problems.push(`${g.case_id} ${key} ${field}: gold=${JSON.stringify(want)} engine=${JSON.stringify(got)}`); }
    }
  }

  for (const a of JSON.parse(g.allocations_json)) {
    tally.allocations += 1;
    const key = `${a.ad_variant_id}|${a.scope.scope_id}`;
    const p = pairs.get(key);
    const cap = p?.cap;
    const bad = !cap || !cap.scope_eligible || (cap.effective_cap_usd !== null && a.allocation_usd > cap.effective_cap_usd + 1e-9);
    if (bad) { tally.allocationViolations += 1; problems.push(`${g.case_id} allocation ${key} $${a.allocation_usd} vs cap ${JSON.stringify(cap)}`); }
  }
  if (verbose) console.log(g.case_id, 'ok');
}

console.log(JSON.stringify(tally, null, 2));
for (const p of problems) console.log('  ✗', p);
ds.close();
process.exitCode = problems.length ? 1 : 0;
