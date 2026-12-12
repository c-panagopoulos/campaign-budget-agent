// Turns a verified plan into one output.csv row (exact contract from problem_statement.md / output_json.md).

import { stringify } from 'csv-stringify/sync';
import { casePairs, round2 } from '../evidence/index.js';
import { econFromPlan } from '../verify/index.js';
import { sanitizeText, sanitizeDeep, redactSecrets, redactUnsafe, escapeFormula } from '../safety/index.js';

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
  // Decision metrics cover every (ad, scope) pair with visible deliveries in an eligible scope (the gold contract);
  // ineligible scopes are context, not decision metrics. Statuses come from the engine only (gold uses only confirmed/pending).
  const keys = [...pairs.values()].filter((p) => p.cap.scope_eligible).map((p) => `${p.ad_variant_id}|${p.scope_id}`);
  for (const k of keys) {
    if (seen.has(k)) continue;
    seen.add(k);
    const p = pairs.get(k);
    const secondary = { ...p.secondary };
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

  // Citations behind every reported metric are added from the evidence engine (the code knows exactly which
  // reports produced each number), so the agent's own citations are completed, never replaced.
  const cited = new Set(evidence.map((r) => r.source_id));
  const addRef = (source_id, detail) => { if (!cited.has(source_id)) { cited.add(source_id); evidence.push({ source_id, detail }); } };
  for (const m of metrics) {
    const p = pairs.get(`${m.ad_variant_id}|${m.scope.scope_id}`);
    for (const ref of metricSourceRefs(view, p)) addRef(ref.source_id, ref.detail);
  }
  for (const a of plan.allocations) {
    const p = pairs.get(`${a.ad_variant_id}|${a.scope_id}`);
    if (!p?.cap) continue;
    const scope = view.scope(a.scope_id);
    if (scope.max_spend_usd !== null) addRef(a.scope_id, `Eligible placement in ${scope.region || scope.country}. Spend cap $${num(scope.max_spend_usd)}.`);
    if (p.cap.ad_limit) addRef(p.cap.ad_limit.limit_id, `${a.ad_variant_id} limited to $${num(p.cap.ad_limit.max_spend_usd)} in ${scope.region || scope.country}: ${p.cap.ad_limit.reason}`);
  }

  const rationale = [plan.rationale.trim(), plan.what_would_change_the_plan ? `What would change the plan: ${plan.what_would_change_the_plan.trim()}` : '']
    .filter(Boolean).join(' ').replace(/\s+/g, ' ');

  return finalizeRow({
    case_id: req.case_id,
    allocations_json: JSON.stringify(allocations),
    unallocated_budget_usd: num(round2(req.budget_usd - total)),
    decision_metrics_json: JSON.stringify(metrics),
    creative_recommendations_json: JSON.stringify(creatives),
    comparisons_json: JSON.stringify(comparisons),
    evidence_refs_json: JSON.stringify(evidence),
    rationale,
  });
}

/**
 * Last safety pass on a finished row (ADR-016). Generated text can also carry data from the records (e.g. an
 * ad-limit reason in a citation), so every cell is cleaned: hidden characters removed, credential-shaped strings,
 * links, markup and e-mail addresses redacted, and text cells that a spreadsheet would run as a formula escaped. JSON cells stay valid JSON.
 */
/**
 * Last-resort row when even the case view cannot be built (a malformed request row): nothing funded, the whole budget
 * unallocated, a valid contract row. Fail closed without touching the data repository.
 */
export function emergencyRow(req, reason) {
  const budget = Number.isFinite(Number(req?.budget_usd)) ? Number(req.budget_usd) : 0;
  const id = String(req?.case_id ?? '');
  return finalizeRow({
    case_id: id,
    allocations_json: '[]',
    unallocated_budget_usd: budget,
    decision_metrics_json: '[]',
    creative_recommendations_json: '[]',
    comparisons_json: '[]',
    evidence_refs_json: JSON.stringify([{ source_id: id, detail: `Budget $${budget}` }]),
    rationale: `No allocation: the request could not be processed (${reason}). The full $${budget} stays unallocated until it is reviewed.`,
  });
}

export function finalizeRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v !== 'string') { out[k] = v; continue; }
    if (k.endsWith('_json')) {
      out[k] = JSON.stringify(sanitizeDeep(JSON.parse(v)).value, (_, x) => (typeof x === 'string' ? redactUnsafe(redactSecrets(x)) : x));
    } else {
      out[k] = escapeFormula(redactUnsafe(redactSecrets(sanitizeText(v).text)));
    }
  }
  return out;
}

export function rowsToCsv(rows) {
  return stringify(rows, { header: true, columns: HEADER, record_delimiter: '\n' });
}

const fmtDate = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const humanMetric = (name) => name.split('_').join(' ').replace(/^./, (c) => c.toUpperCase());

/** Generated, factual citations for the outcome and secondary reports behind one (ad, scope) metric row. */
export function metricSourceRefs(view, p) {
  if (!p) return [];
  const req = view.request;
  const scope = view.scope(p.scope_id);
  const place = scope ? (scope.region || scope.country) : p.scope_id;
  const refs = [];
  for (const deliveryId of p.deliveries) {
    const latest = (rows, field, name) => rows.filter((r) => r[field] === name).at(-1);
    const o = latest(view.outcomeReports(deliveryId), 'event', req.success_event);
    if (o) {
      refs.push({ source_id: o.report_id, detail: o.count === null
        ? `${place} qualifying outcomes for ${p.ad_variant_id} are pending${o.settles_on ? `; expected ${fmtDate(o.settles_on)}` : ''}.`
        : `${place} qualifying outcome report for ${p.ad_variant_id}: ${o.count} from $${num(p.spend_usd)} spend.` });
    }
    const s = latest(view.secondaryReports(deliveryId), 'metric', req.secondary_metric);
    if (s) {
      refs.push({ source_id: s.report_id, detail: s.numerator === null
        ? `${humanMetric(req.secondary_metric)} for ${p.ad_variant_id} in ${place} is pending${s.settles_on ? `. Expected ${fmtDate(s.settles_on)}` : ''}.`
        : `${humanMetric(req.secondary_metric)} for ${p.ad_variant_id} in ${place} was ${s.numerator} of ${s.denominator} over ${s.window_days} days.` });
    }
  }
  return refs;
}
