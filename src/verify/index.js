// Verifier (ADR-005, ADR-006): hard checks on a submitted plan. Errors block the plan (returned to the agent);
// after the repair rounds, repairPlan() fixes what is left deterministically and fails closed (money → unallocated).
//
// Rules validated against the 59 gold allocations: funded pairs are on eligible scopes, within
// min(scope cap, ad limit), and have a confirmed secondary metric that meets the limit.

import { casePairs, round2, visibleSourceIds } from '../evidence/index.js';
import { planTextErrors, redactPlanText } from '../safety/index.js';

const EPS = 0.005;
const key = (ad, scope) => `${ad}|${scope}`;


export function econFromPlan(plan) {
  const econ = {};
  for (const u of plan.unit_values ?? []) econ[u.ad_id] = { unitValueUsd: u.unit_value_usd };
  return econ;
}

/**
 * @returns {{errors: string[], warnings: string[], underAllocation: object|null, pairs: Map}}
 */
export function verifyPlan(view, plan) {
  const req = view.request;
  const errors = [];
  const warnings = [];
  const pairs = new Map(casePairs(view, econFromPlan(plan)).map((p) => [key(p.ad_variant_id, p.scope_id), p]));
  const visible = visibleSourceIds(view);

  // ---- allocations ----
  const perPair = new Map();
  const perScope = new Map();
  let total = 0;
  for (const a of plan.allocations) {
    const where = `allocation ${a.ad_variant_id} in ${a.scope_id} ($${a.allocation_usd})`;
    if (Math.abs(a.allocation_usd * 100 - Math.round(a.allocation_usd * 100)) > 1e-6) errors.push(`${where}: amounts must be whole cents`);
    const scope = view.scope(a.scope_id);
    if (!scope) { errors.push(`${where}: ${a.scope_id} is not a scope of this request`); continue; }
    const ad = view.ad(a.ad_variant_id);
    if (!ad) { errors.push(`${where}: ${a.ad_variant_id} is not an ad of this campaign`); continue; }
    if (ad.ad_source !== 'campaign') { errors.push(`${where}: ${a.ad_variant_id} is a peer (competitor) ad and cannot be funded`); continue; }
    if (scope.eligible !== 1) errors.push(`${where}: scope ${a.scope_id} is not eligible`);
    const p = pairs.get(key(a.ad_variant_id, a.scope_id));
    if (!p) { errors.push(`${where}: no delivery of ${a.ad_variant_id} in ${a.scope_id} is visible at the cutoff, so there is no evidence to fund it`); continue; }
    if (p.secondary.status !== 'confirmed') errors.push(`${where}: secondary metric ${req.secondary_metric} is ${p.secondary.status} at the cutoff; do not fund without confirmed evidence`);
    else if (p.secondary.meets_limit !== true) errors.push(`${where}: secondary ${p.secondary.value}% does not meet ${req.secondary_operator} ${req.secondary_limit_pct}%`);
    if (p.primary.status !== 'confirmed') errors.push(`${where}: primary metric is ${p.primary.status}${req.objective === 'net_value' && p.economics?.unit_value_usd == null ? ` (net_value: add to the plan's top-level unit_values an entry {"ad_id":"${a.ad_variant_id}","unit_value_usd":VALUE_PER_OUTCOME_FROM_THE_REQUEST,"source":"WHERE_THE_REQUEST_STATES_IT"})` : ''}`);
    perPair.set(key(a.ad_variant_id, a.scope_id), (perPair.get(key(a.ad_variant_id, a.scope_id)) ?? 0) + a.allocation_usd);
    perScope.set(a.scope_id, (perScope.get(a.scope_id) ?? 0) + a.allocation_usd);
    total += a.allocation_usd;
  }
  for (const [k, amt] of perPair) {
    const p = pairs.get(k);
    const cap = p?.cap?.effective_cap_usd;
    if (cap !== null && cap !== undefined && amt > cap + EPS) {
      errors.push(`allocation ${k.replace('|', ' in ')} totals $${round2(amt)} but the spend cap is $${cap}${p.cap.ad_limit ? ` (${p.cap.ad_limit.limit_id})` : ` (scope ${p.scope_id})`}`);
    }
  }
  for (const [scopeId, amt] of perScope) {
    const cap = view.scope(scopeId)?.max_spend_usd;
    if (cap !== null && cap !== undefined && amt > cap + EPS) errors.push(`scope ${scopeId} receives $${round2(amt)} in total but its cap is $${cap}`);
  }
  if (total > req.budget_usd + EPS) errors.push(`allocations total $${round2(total)} which exceeds the $${req.budget_usd} budget`);

  // ---- decision metric pairs ----
  const listed = new Set();
  for (const m of plan.decision_metric_pairs) {
    if (!pairs.has(key(m.ad_variant_id, m.scope_id))) errors.push(`decision_metric_pairs: ${m.ad_variant_id} has no visible delivery in ${m.scope_id}`);
    listed.add(key(m.ad_variant_id, m.scope_id));
  }
  for (const k of perPair.keys()) if (!listed.has(k)) errors.push(`decision_metric_pairs must include the funded pair ${k.replace('|', ' in ')}`);

  // ---- citations ----
  for (const r of plan.evidence_refs) {
    if (!visible.has(r.source_id)) errors.push(`evidence_refs: ${r.source_id} is not a record visible for this request at ${view.asOf} (check the ID; reports after the cutoff cannot be cited)`);
  }
  for (const c of plan.creative_recommendations) {
    if (c.source_id && !visible.has(c.source_id)) errors.push(`creative_recommendations: source_id ${c.source_id} is not visible for this request`);
    if (c.ad_variant_id && !view.ad(c.ad_variant_id)) errors.push(`creative_recommendations: ${c.ad_variant_id} is not an ad of this campaign`);
  }

  // ---- comparisons ----
  const completed = new Map(view.abComparisons().map((c) => [c.comparison_id, new Set(c.rows.map((r) => r.arm_id))]));
  for (const c of plan.comparisons) {
    if (c.status === 'analyzed') {
      if (!c.comparison_id || !completed.has(c.comparison_id)) errors.push(`comparisons: ${c.comparison_id} is not a completed comparison visible at the cutoff`);
      else {
        const arms = completed.get(c.comparison_id);
        const unknown = c.arms.filter((a) => !arms.has(a));
        if (unknown.length) errors.push(`comparisons: ${c.comparison_id}.arms must hold only the bare arm IDs ${JSON.stringify([...arms])} (no ad names or labels; describe the arms in finding). Not valid: ${JSON.stringify(unknown)}`);
      }
      if (!c.finding) errors.push(`comparisons: analyzed ${c.comparison_id} needs a finding`);
    } else {
      if (c.comparison_id) errors.push('comparisons: a proposed test must have comparison_id null');
      if (!c.decision_rule) errors.push('comparisons: a proposed test needs a decision_rule (which primary and secondary result would change the plan)');
      if (c.available_for_test_usd !== null && c.available_for_test_usd !== undefined) {
        const avail = round2(req.budget_usd - total);
        if (Math.abs(c.available_for_test_usd - avail) > 0.01) errors.push(`comparisons: available_for_test_usd should be budget − rollout = $${avail}, not $${c.available_for_test_usd}`);
        if (c.estimated_cost_usd !== null && c.estimated_cost_usd !== undefined && typeof c.fits_budget === 'boolean'
          && c.fits_budget !== (c.estimated_cost_usd <= avail + EPS)) errors.push(`comparisons: fits_budget is inconsistent ($${c.estimated_cost_usd} vs $${avail} available)`);
      }
    }
  }

  // ---- soft check: money left while funded-quality pairs still have room ----
  const left = round2(req.budget_usd - total);
  let underAllocation = null;
  if (left > EPS) {
    const room = [];
    for (const p of pairs.values()) {
      if (!p.cap?.scope_eligible || p.secondary.meets_limit !== true || p.primary.status !== 'confirmed') continue;
      if (view.ad(p.ad_variant_id)?.ad_source !== 'campaign') continue;
      const used = perPair.get(key(p.ad_variant_id, p.scope_id)) ?? 0;
      const scopeUsed = perScope.get(p.scope_id) ?? 0;
      const scopeCap = view.scope(p.scope_id).max_spend_usd;
      const pairRoom = Math.min(p.cap.effective_cap_usd ?? Infinity, scopeCap === null ? Infinity : scopeCap - scopeUsed + used) - used;
      if (pairRoom > EPS) room.push(`${p.ad_variant_id} in ${p.scope_id} (room $${pairRoom === Infinity ? 'uncapped' : round2(pairRoom)}, ${p.primary.name} ${p.primary.value})`);
    }
    if (room.length) underAllocation = { left, room };
  }
  // Output safety (ADR-016): plan text must not carry links, markup, hidden characters, secrets or prompt text.
  errors.push(...planTextErrors(plan));
  if (!plan.evidence_refs.some((r) => r.source_id === req.case_id)) warnings.push(`cite ${req.case_id} for the budget and limit`);

  return { errors, warnings, underAllocation, pairs };
}

/**
 * Deterministic repair after the agent's repair rounds (fail closed). Returns {plan, repairs}.
 * Violating allocations are clipped to their cap or removed; invalid citations/comparisons are removed.
 */
export function repairPlan(view, plan) {
  const repairs = [];
  const p = structuredClone(plan);
  const pairs = new Map(casePairs(view, econFromPlan(p)).map((x) => [key(x.ad_variant_id, x.scope_id), x]));
  const visible = visibleSourceIds(view);
  const req = view.request;

  const kept = [];
  const scopeUsed = new Map();
  let total = 0;
  for (const a of p.allocations) {
    const pair = pairs.get(key(a.ad_variant_id, a.scope_id));
    const scope = view.scope(a.scope_id);
    const ad = view.ad(a.ad_variant_id);
    const fundable = pair && scope && ad && ad.ad_source === 'campaign' && scope.eligible === 1
      && pair.secondary.status === 'confirmed' && pair.secondary.meets_limit === true && pair.primary.status === 'confirmed';
    if (!fundable) { repairs.push(`removed allocation ${a.ad_variant_id}/${a.scope_id} $${a.allocation_usd} (not fundable)`); continue; }
    const pairUsed = kept.filter((k) => k.ad_variant_id === a.ad_variant_id && k.scope_id === a.scope_id).reduce((s, k) => s + k.allocation_usd, 0);
    const limits = [a.allocation_usd,
      (pair.cap.effective_cap_usd ?? Infinity) - pairUsed,
      (scope.max_spend_usd ?? Infinity) - (scopeUsed.get(a.scope_id) ?? 0),
      req.budget_usd - total];
    const amt = Math.floor(Math.min(...limits) * 100) / 100;
    if (amt <= 0) { repairs.push(`removed allocation ${a.ad_variant_id}/${a.scope_id} (no room left)`); continue; }
    if (amt < a.allocation_usd) repairs.push(`clipped ${a.ad_variant_id}/${a.scope_id} from $${a.allocation_usd} to $${amt}`);
    kept.push({ ...a, allocation_usd: amt });
    scopeUsed.set(a.scope_id, (scopeUsed.get(a.scope_id) ?? 0) + amt);
    total += amt;
  }
  p.allocations = kept;

  const listed = new Set(p.decision_metric_pairs.filter((m) => pairs.has(key(m.ad_variant_id, m.scope_id))).map((m) => key(m.ad_variant_id, m.scope_id)));
  const before = p.decision_metric_pairs.length;
  p.decision_metric_pairs = p.decision_metric_pairs.filter((m) => pairs.has(key(m.ad_variant_id, m.scope_id)));
  if (p.decision_metric_pairs.length < before) repairs.push('removed decision_metric_pairs without visible evidence');
  for (const a of kept) {
    if (!listed.has(key(a.ad_variant_id, a.scope_id))) {
      p.decision_metric_pairs.push({ ad_variant_id: a.ad_variant_id, scope_id: a.scope_id });
      listed.add(key(a.ad_variant_id, a.scope_id));
      repairs.push(`added funded pair ${a.ad_variant_id}/${a.scope_id} to decision metrics`);
    }
  }

  const refs = p.evidence_refs.filter((r) => visible.has(r.source_id));
  if (refs.length < p.evidence_refs.length) repairs.push(`removed ${p.evidence_refs.length - refs.length} citation(s) not visible at the cutoff`);
  p.evidence_refs = refs.length ? refs : [{ source_id: req.case_id, detail: `Budget $${req.budget_usd}; ${req.secondary_metric} ${req.secondary_operator} ${req.secondary_limit_pct}%` }];

  for (const c of p.creative_recommendations) {
    if (c.source_id && !visible.has(c.source_id)) { repairs.push(`cleared invalid creative source ${c.source_id}`); c.source_id = null; }
  }
  p.creative_recommendations = p.creative_recommendations.filter((c) => !c.ad_variant_id || view.ad(c.ad_variant_id));

  const completed = new Map(view.abComparisons().map((c) => [c.comparison_id, new Set(c.rows.map((r) => r.arm_id))]));
  p.comparisons = p.comparisons.filter((c) => {
    if (c.status === 'analyzed' && (!completed.has(c.comparison_id) || c.arms.some((a) => !completed.get(c.comparison_id).has(a)))) {
      repairs.push(`removed analyzed comparison ${c.comparison_id} (not visible or wrong arms)`); return false;
    }
    return true;
  });
  const avail = round2(req.budget_usd - total);
  for (const c of p.comparisons) {
    if (c.status === 'proposed') {
      c.comparison_id = null;
      if (c.available_for_test_usd !== null && c.available_for_test_usd !== undefined && Math.abs(c.available_for_test_usd - avail) > 0.01) {
        repairs.push(`corrected available_for_test_usd to $${avail}`);
        c.available_for_test_usd = avail;
      }
      if (typeof c.estimated_cost_usd === 'number' && typeof c.available_for_test_usd === 'number') c.fits_budget = c.estimated_cost_usd <= c.available_for_test_usd + EPS;
    }
  }
  const red = redactPlanText(p);
  repairs.push(...red.repairs);
  return { plan: red.plan, repairs };
}

/** A fail-closed plan when the agent could not produce one (provider error, limits reached). */
export function failClosedPlan(view, reason) {
  const req = view.request;
  return {
    allocations: [],
    decision_metric_pairs: [],
    creative_recommendations: [],
    comparisons: [],
    evidence_refs: [{ source_id: req.case_id, detail: `Budget $${req.budget_usd}; ${req.secondary_metric} ${req.secondary_operator} ${req.secondary_limit_pct}%` }],
    applied_constraints: [],
    what_would_change_the_plan: 'A completed review of this request with verified evidence.',
    rationale: `No allocation: the plan could not be verified (${reason}). The full $${req.budget_usd} stays unallocated until the evidence is reviewed.`,
  };
}
