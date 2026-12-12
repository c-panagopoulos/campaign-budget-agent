// Sanity check: every worked sample plan must pass the verifier (otherwise the verifier would reject correct answers).
// Usage: node scripts/check-verifier.js
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Dataset, readCsv, normaliseRequest, resolveDatasetDir } from '../src/repo/index.js';
import { verifyPlan } from '../src/verify/index.js';
import { toolDefinitions, buildTools } from '../src/agent/tools.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const D = resolveDatasetDir(root);
const ds = new Dataset(D);
const reqs = new Map(readCsv(path.join(D, 'sample_marketing_requests.csv')).map((r) => [r.case_id, normaliseRequest(r)]));
let failed = 0;
for (const g of readCsv(path.join(D, 'sample_output.csv'))) {
  const view = ds.view(reqs.get(g.case_id));
  const plan = {
    allocations: JSON.parse(g.allocations_json).map((a) => ({ ad_variant_id: a.ad_variant_id, scope_id: a.scope.scope_id, allocation_usd: a.allocation_usd })),
    decision_metric_pairs: JSON.parse(g.decision_metrics_json).filter((m) => m.scope).map((m) => ({ ad_variant_id: m.ad_variant_id, scope_id: m.scope.scope_id })),
    creative_recommendations: JSON.parse(g.creative_recommendations_json).map((c) => ({ ...c, source_id: c.source_id ?? null })),
    comparisons: JSON.parse(g.comparisons_json),
    evidence_refs: JSON.parse(g.evidence_refs_json),
    rationale: g.rationale,
  };
  const v = verifyPlan(view, plan);
  if (v.errors.length) { failed += 1; console.log('✗', g.case_id, v.errors); }
  else if (v.underAllocation) console.log('~', g.case_id, 'gold leaves', v.underAllocation.left, 'with room:', v.underAllocation.room.join('; '));
}
const defs = toolDefinitions(buildTools(ds.view([...reqs.values()][0]), { creativeCacheDir: path.join(root, 'cache/creatives') }).tools);
console.log(`tools: ${defs.length}, submit_plan schema bytes: ${JSON.stringify(defs.at(-1).input_schema).length}`);
console.log(failed ? `${failed} gold plans rejected` : 'all gold plans pass the verifier');
process.exitCode = failed ? 1 : 0;
