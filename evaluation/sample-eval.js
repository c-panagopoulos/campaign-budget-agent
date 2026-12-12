// Field-level evaluation of a run on the worked samples (ADR-014). No LLM calls.
//
//   node evaluation/sample-eval.js evaluation/runs/<run_id>/sample_output.csv [--split dev|holdout|all]
//
// Scores every case on the whole plan, not only the decision: allocations (exact and pairs), unallocated amount,
// decision-metric coverage and meets_limit agreement, comparisons (analyzed IDs, proposed tests, feasibility
// fields), creative recommendations, evidence-ref recall. Cases are tagged by failure surface, derived from the
// gold plan and the evidence (never from hand labels), and split dev/held-out with a fixed hash.

import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Dataset, readCsv, normaliseRequest, resolveDatasetDir } from '../src/repo/index.js';
import { casePairs } from '../src/evidence/index.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const D = resolveDatasetDir(root);
const args = process.argv.slice(2);
const runCsv = args.find((a) => a.endsWith('.csv'));
const split = args.includes('--split') ? args[args.indexOf('--split') + 1] : 'all';
if (!runCsv) { console.error('usage: sample-eval.js <sample_output.csv> [--split dev|holdout|all]'); process.exit(2); }

/** Fixed held-out split: the 10 cases with the smallest sha1(case_id). */
export function holdoutSet(caseIds) {
  return new Set([...caseIds].sort((a, b) => createHash('sha1').update(a).digest('hex').localeCompare(createHash('sha1').update(b).digest('hex'))).slice(0, 10));
}

const ds = new Dataset(D);
const reqs = new Map(readCsv(path.join(D, 'sample_marketing_requests.csv')).map((r) => [r.case_id, normaliseRequest(r)]));
const gold = new Map(readCsv(path.join(D, 'sample_output.csv')).map((r) => [r.case_id, r]));
const ours = new Map(readCsv(runCsv).map((r) => [r.case_id, r]));
const holdout = holdoutSet(gold.keys());

const J = (s) => { try { return JSON.parse(s); } catch { return null; } };
const allocKey = (a) => `${a.ad_variant_id}|${a.scope.scope_id}|${Number(a.allocation_usd).toFixed(2)}`;
const pairKey = (a) => `${a.ad_variant_id}|${a.scope?.scope_id}`;
const setEq = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
const near = (a, b) => (a === null || a === undefined) ? (b === null || b === undefined) : Math.abs(Number(a) - Number(b)) < 0.011;

function tagsFor(view, g) {
  const tags = [];
  const req = view.request;
  const pairs = casePairs(view);
  const gm = J(g.decision_metrics_json);
  if (pairs.some((p) => p.secondary.status === 'pending')) tags.push('pending_secondary');
  if (pairs.some((p) => p.cap?.ad_limit)) tags.push('ad_limit');
  if (view.scopes().some((s) => s.eligible === 0)) tags.push('ineligible_scope');
  if (pairs.some((p) => p.secondary.meets_limit === false && gm.some((m) => pairKey(m) === `${p.ad_variant_id}|${p.scope_id}`))) tags.push('limit_failure');
  if (Number(g.unallocated_budget_usd) > 0) tags.push('unallocated');
  const comps = J(g.comparisons_json);
  if (comps.some((c) => c.status === 'analyzed')) tags.push('ab_analyzed');
  if (comps.some((c) => c.status === 'proposed')) tags.push('test_proposed');
  if (comps.some((c) => 'estimated_cost_usd' in c)) tags.push('test_cost');
  if (J(g.creative_recommendations_json).length) tags.push('creative');
  if (req.objective !== 'cost_per_outcome') tags.push(`objective_${req.objective}`);
  return tags;
}

const results = [];
for (const [caseId, g] of gold) {
  const isHoldout = holdout.has(caseId);
  if (split === 'dev' && isHoldout) continue;
  if (split === 'holdout' && !isHoldout) continue;
  const view = ds.view(reqs.get(caseId));
  const o = ours.get(caseId);
  const r = { case_id: caseId, split: isHoldout ? 'holdout' : 'dev', tags: tagsFor(view, g), present: !!o, checks: {} };
  if (!o) { results.push(r); continue; }
  const c = r.checks;

  const ga = J(g.allocations_json); const oa = J(o.allocations_json) ?? [];
  c.alloc_exact = setEq(new Set(ga.map(allocKey)), new Set(oa.map(allocKey)));
  c.alloc_pairs = setEq(new Set(ga.map(pairKey)), new Set(oa.map(pairKey)));
  c.unallocated = near(Number(g.unallocated_budget_usd), Number(o.unallocated_budget_usd));

  const gm = J(g.decision_metrics_json).filter((m) => m.scope); const om = new Map((J(o.decision_metrics_json) ?? []).map((m) => [pairKey(m), m]));
  const covered = gm.filter((m) => om.has(pairKey(m)));
  c.metric_recall = gm.length ? covered.length / gm.length : 1;
  c.meets_limit_agree = covered.every((m) => om.get(pairKey(m)).secondary?.meets_limit === m.secondary?.meets_limit
    && om.get(pairKey(m)).secondary?.status === m.secondary?.status);

  const gc = J(g.comparisons_json); const oc = J(o.comparisons_json) ?? [];
  const gAnalyzed = new Set(gc.filter((x) => x.status === 'analyzed').map((x) => x.comparison_id));
  const oAnalyzed = new Set(oc.filter((x) => x.status === 'analyzed').map((x) => x.comparison_id));
  c.analyzed_ids = setEq(gAnalyzed, oAnalyzed);
  const gProp = gc.filter((x) => x.status === 'proposed'); const oProp = oc.filter((x) => x.status === 'proposed');
  c.proposed_present = gProp.length === 0 ? oProp.length === 0 || 'extra' : oProp.length > 0;
  if (gProp.some((x) => 'estimated_cost_usd' in x)) {
    const gp = gProp.find((x) => 'estimated_cost_usd' in x);
    const op = oProp.find((x) => 'estimated_cost_usd' in x);
    c.test_feasibility = !!op && near(gp.estimated_cost_usd, op.estimated_cost_usd) && near(gp.available_for_test_usd, op.available_for_test_usd)
      && gp.fits_budget === op.fits_budget && (!('fits_deadline' in gp) || gp.fits_deadline === op.fits_deadline);
  }
  const gCr = J(g.creative_recommendations_json); const oCr = J(o.creative_recommendations_json) ?? [];
  c.creative_present = gCr.length === 0 ? (oCr.length === 0 || 'extra') : oCr.length > 0;
  if (gCr.length) {
    const refs = new Set(gCr.map((x) => (x.reference ?? '').replace(/\s/g, '')));
    c.creative_reference_match = oCr.some((x) => refs.has((x.reference ?? '').replace(/\s/g, '')));
  }

  const gRefs = new Set(J(g.evidence_refs_json).map((x) => x.source_id)); const oRefs = new Set((J(o.evidence_refs_json) ?? []).map((x) => x.source_id));
  c.evidence_recall = gRefs.size ? [...gRefs].filter((x) => oRefs.has(x)).length / gRefs.size : 1;
  c.evidence_precision = oRefs.size ? [...oRefs].filter((x) => gRefs.has(x)).length / oRefs.size : 0;
  results.push(r);
}

// ---- aggregate ----
const boolRate = (name) => {
  const xs = results.filter((r) => r.present && typeof r.checks[name] === 'boolean');
  return { pass: xs.filter((r) => r.checks[name]).length, of: xs.length };
};
const mean = (name) => {
  const xs = results.filter((r) => r.present && typeof r.checks[name] === 'number');
  return xs.length ? Math.round((xs.reduce((s, r) => s + r.checks[name], 0) / xs.length) * 1000) / 1000 : null;
};
const extras = (name) => results.filter((r) => r.checks[name] === 'extra').length;
const summary = {
  run: path.relative(root, runCsv), split, cases: results.length, missing: results.filter((r) => !r.present).length,
  alloc_exact: boolRate('alloc_exact'), alloc_pairs: boolRate('alloc_pairs'), unallocated: boolRate('unallocated'),
  meets_limit_agree: boolRate('meets_limit_agree'), metric_recall_mean: mean('metric_recall'),
  analyzed_ids: boolRate('analyzed_ids'), proposed_present: boolRate('proposed_present'), proposed_extra: extras('proposed_present'),
  test_feasibility: boolRate('test_feasibility'), creative_present: boolRate('creative_present'), creative_extra: extras('creative_present'),
  creative_reference_match: boolRate('creative_reference_match'),
  evidence_recall_mean: mean('evidence_recall'), evidence_precision_mean: mean('evidence_precision'),
};
const byTag = {};
for (const r of results.filter((x) => x.present)) {
  for (const t of r.tags) {
    byTag[t] ??= { cases: 0, alloc_exact: 0 };
    byTag[t].cases += 1; if (r.checks.alloc_exact) byTag[t].alloc_exact += 1;
  }
}
summary.alloc_exact_by_tag = byTag;
summary.failed_alloc_cases = results.filter((r) => r.present && !r.checks.alloc_exact).map((r) => r.case_id);

const outJson = runCsv.replace(/\.csv$/, `.eval-${split}.json`);
writeFileSync(outJson, JSON.stringify({ summary, results }, null, 2));
console.log(JSON.stringify(summary, null, 2));
ds.close();
