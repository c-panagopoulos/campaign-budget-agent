// Turns a verified plan into one output.csv row (exact contract from problem_statement.md / output_json.md).

import { stringify } from 'csv-stringify/sync';
import { casePairs, round2 } from '../evidence/index.js';
import { econFromPlan } from '../verify/index.js';

export const HEADER = ['case_id', 'allocations_json', 'unallocated_budget_usd', 'decision_metrics_json',
  'creative_recommendations_json', 'comparisons_json', 'evidence_refs_json', 'rationale'];

const dropEmpty = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const num = (x) => (x === null || x === undefined ? x : Number.isInteger(x) ? x : round2(x));

export function planToRow(view, plan) {
  const req = view.request;
  const pairs = new Map(casePairs(view, econFromPlan(plan)).map((p) => [`${p.ad_variant_id}|${p.scope_id}`, p]));

  const allocations = plan.allocations.map((a) => ({
    ad_variant_id: a.ad_variant_id, scope: { scope_id: a.scope_id }, allocation_usd: num(a.allocation_usd),
  }));
  const total = plan.allocations.reduce((s, a) => s + a.allocation_usd, 0);

  const seen = new Set();
  const metrics = [];
  for (const m of plan.decision_metric_pairs) {
    const k = `${m.ad_variant_id}|${m.scope_id}`;
    if (seen.has(k) || !pairs.has(k)) continue;
    seen.add(k);
    const p = pairs.get(k);
    const secondary = { ...p.secondary };
    if (m.secondary_status_override) {
      secondary.status = m.secondary_status_override;
      if (m.secondary_status_override === 'unavailable') { secondary.value = null; secondary.meets_limit = null; }
      if (m.secondary_status_override === 'partial_window') secondary.meets_limit = null;
    }
    metrics.push({
      ad_variant_id: p.ad_variant_id,
      scope: { scope_id: p.scope_id },
      spend_usd: num(p.spend_usd),
      qualifying_outcomes: p.qualifying_outcomes,
      primary: { name: p.primary.name, value: num(p.primary.value), unit: p.primary.unit, status: p.primary.status },
      secondary: {
        name: secondary.name, value: num(secondary.value), unit: 'percent', status: secondary.status,
        operator: secondary.operator, limit: num(secondary.limit), meets_limit: secondary.meets_limit,
        ...(secondary.numerator !== null ? { numerator: secondary.numerator, denominator: secondary.denominator } : {}),
      },
    });
  }

  const creatives = plan.creative_recommendations.map((c) => dropEmpty({
    ad_variant_id: c.ad_variant_id, element: c.element, action: c.action, reference: c.reference,
    proposed_change: c.proposed_change, reason: c.reason, source_id: c.source_id, brief: c.brief ?? undefined,
  }));

  const comparisons = plan.comparisons.map((c) => {
    const base = { status: c.status, comparison_id: c.status === 'proposed' ? null : c.comparison_id, arms: c.arms, varied: c.varied, held_fixed: c.held_fixed };
    if (c.status === 'analyzed') base.finding = c.finding;
    else base.decision_rule = c.decision_rule;
    for (const f of ['per_arm_usd', 'one_time_fees_usd', 'estimated_cost_usd', 'available_for_test_usd', 'fits_budget', 'fits_deadline', 'timing', 'sample_size']) {
      if (c[f] !== undefined && c[f] !== null) base[f] = typeof c[f] === 'number' ? num(c[f]) : c[f];
    }
    return base;
  });

  const evidence = [];
  const refSeen = new Set();
  for (const r of plan.evidence_refs) {
    const k = `${r.source_id}|${r.detail}`;
    if (refSeen.has(k)) continue;
    refSeen.add(k);
    evidence.push({ source_id: r.source_id, detail: r.detail });
  }

  const rationale = [plan.rationale.trim(), plan.what_would_change_the_plan ? `What would change the plan: ${plan.what_would_change_the_plan.trim()}` : '']
    .filter(Boolean).join(' ').replace(/\s+/g, ' ');

  return {
    case_id: req.case_id,
    allocations_json: JSON.stringify(allocations),
    unallocated_budget_usd: num(round2(req.budget_usd - total)),
    decision_metrics_json: JSON.stringify(metrics),
    creative_recommendations_json: JSON.stringify(creatives),
    comparisons_json: JSON.stringify(comparisons),
    evidence_refs_json: JSON.stringify(evidence),
    rationale,
  };
}

export function rowsToCsv(rows) {
  return stringify(rows, { header: true, columns: HEADER, record_delimiter: '\n' });
}
