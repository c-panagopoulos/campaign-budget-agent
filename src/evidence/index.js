// Evidence engine: deterministic metrics computed from a cutoff-enforcing CaseView (ADR-003).
//
// It produces facts and constraints, never a recommendation. Every number carries the source IDs it came from,
// so the agent can cite them and the verifier/evaluator can recompute them.
//
// Rules (validated against all 270 metric rows in sample_output.csv):
//   - A (ad, scope) pair aggregates every visible delivery of that ad in that scope.
//   - For each delivery and event/metric, the latest snapshot with reported_on <= as_of is used.
//   - A snapshot with count/numerator NULL is pending (settles_on says when).
//   - Rates are numerator/denominator x 100, rounded to 2 decimals.

/**
 * Round to 2 decimals like Python's round(): based on the exact decimal value of the double, ties to even.
 * Matches the worked samples (9.125 → 9.12) and avoids float artefacts (3.335 is 3.33499… → 3.33).
 */
export function round2(x) {
  if (x === null || x === undefined || Number.isNaN(x)) return null;
  const neg = x < 0;
  const [intPart, frac] = Math.abs(x).toFixed(60).split('.'); // toFixed gives the exact binary value's digits
  const kept = BigInt(intPart + frac.slice(0, 2));
  const rest = frac.slice(2).replace(/0+$/, '');
  let up;
  if (rest === '') up = false;
  else if (rest[0] > '5') up = true;
  else if (rest[0] < '5') up = false;
  else up = rest.length > 1 ? true : kept % 2n === 1n; // exactly ...5 → ties to even
  const value = Number(kept + (up ? 1n : 0n)) / 100;
  return neg ? -value : value;
}

const PRIMARY_UNITS = { cost_per_outcome: 'USD', net_value: 'USD', max_confirmed_outcomes: 'count' };

/** Latest snapshot per key (event or metric) among already cutoff-filtered rows. */
function latestBy(rows, keyField) {
  const latest = new Map();
  for (const r of rows) {
    const prev = latest.get(r[keyField]);
    if (!prev || r.reported_on > prev.reported_on || (r.reported_on === prev.reported_on && r.report_id > prev.report_id)) {
      latest.set(r[keyField], r);
    }
  }
  return latest;
}

export function msToClock(ms) {
  const total = Math.floor(ms / 1000);
  const m = String(Math.floor(total / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  const rest = ms % 1000;
  return rest ? `${m}:${s}.${String(rest).padStart(3, '0').replace(/0+$/, '')}` : `${m}:${s}`;
}

/** Compare a rate with the client's limit. Returns true/false, or null when the value is not established. */
export function meetsLimit(value, operator, limit) {
  if (value === null || value === undefined || limit === null || limit === undefined) return null;
  switch (operator) {
    case '<=': return value <= limit + 1e-9;
    case '<': return value < limit;
    case '>=': return value >= limit - 1e-9;
    case '>': return value > limit;
    default: return null;
  }
}

/**
 * Aggregate a set of deliveries (one (ad, scope) pair, or one A/B arm).
 * @param {import('../repo/index.js').CaseView} view
 * @param {object[]} deliveries visible delivery rows
 * @param {{unitValueUsd?: number|null, incentiveCostUsd?: number|null}} [econ]
 */
export function aggregateDeliveries(view, deliveries, econ = {}) {
  const req = view.request;
  const sources = [];
  let spend = 0, impressions = 0, clicks = 0, interactions = 0, videoStarts = 0;
  let outcomes = 0, outcomeKnown = 0, outcomePending = [], outcomeMissing = [];
  let num = 0, den = 0, secKnown = 0, secPending = [], secMissing = [];
  const windows = new Set();
  const funnel = {};

  for (const d of deliveries) {
    sources.push(d.delivery_id);
    spend += d.spend_usd; impressions += d.impressions; clicks += d.clicks;
    interactions += d.interactions ?? 0; videoStarts += d.video_starts ?? 0;

    const outs = latestBy(view.outcomeReports(d.delivery_id), 'event');
    for (const [event, r] of outs) {
      if (event === req.success_event) continue;
      if (r.count !== null) funnel[event] = (funnel[event] ?? 0) + r.count;
    }
    const o = outs.get(req.success_event);
    if (!o) outcomeMissing.push(d.delivery_id);
    else {
      sources.push(o.report_id);
      if (o.count === null) outcomePending.push({ delivery_id: d.delivery_id, report_id: o.report_id, settles_on: o.settles_on });
      else { outcomes += o.count; outcomeKnown += 1; }
    }

    const secs = latestBy(view.secondaryReports(d.delivery_id), 'metric');
    const s = secs.get(req.secondary_metric);
    if (!s) secMissing.push(d.delivery_id);
    else {
      sources.push(s.report_id);
      windows.add(s.window_days);
      if (s.numerator === null) secPending.push({ delivery_id: d.delivery_id, report_id: s.report_id, settles_on: s.settles_on });
      else { num += s.numerator; den += s.denominator; secKnown += 1; }
    }
  }

  // ---- primary ----
  let outcomeStatus;
  if (deliveries.length === 0) outcomeStatus = 'unavailable';
  else if (outcomePending.length) outcomeStatus = 'pending';
  else if (outcomeMissing.length) outcomeStatus = 'unavailable';
  else outcomeStatus = 'confirmed';

  const objective = req.objective;
  let primaryValue = null;
  let primaryStatus = outcomeStatus;
  const unitValue = econ.unitValueUsd ?? req.outcome_value_usd ?? null;
  const incentive = econ.incentiveCostUsd ?? req.incentive_cost_usd ?? 0;
  if (outcomeStatus === 'confirmed') {
    if (objective === 'cost_per_outcome') {
      if (outcomes > 0) primaryValue = round2(spend / outcomes);
      else primaryStatus = 'unavailable'; // zero outcomes: cost per outcome is undefined
    } else if (objective === 'max_confirmed_outcomes') {
      primaryValue = outcomes;
    } else if (objective === 'net_value') {
      if (unitValue === null) primaryStatus = 'unavailable'; // value per outcome not given
      else primaryValue = round2(outcomes * (unitValue - (incentive ?? 0)) - spend);
    }
  }

  // ---- secondary ----
  let secStatus;
  if (deliveries.length === 0) secStatus = 'unavailable';
  else if (secPending.length) secStatus = 'pending';
  else if (secMissing.length || den === 0) secStatus = 'unavailable';
  else secStatus = 'confirmed';
  const secValue = secStatus === 'confirmed' ? round2((100 * num) / den) : null;

  const result = {
    deliveries: deliveries.map((d) => d.delivery_id),
    spend_usd: round2(spend),
    impressions, clicks,
    ctr_pct: impressions ? round2((100 * clicks) / impressions) : null,
    interactions, video_starts: videoStarts,
    funnel,
    qualifying_outcomes: outcomeStatus === 'confirmed' ? outcomes : null,
    primary: {
      name: objective,
      value: primaryValue,
      unit: PRIMARY_UNITS[objective] ?? null,
      status: primaryStatus,
    },
    secondary: {
      name: req.secondary_metric,
      value: secValue,
      unit: 'percent',
      status: secStatus,
      operator: req.secondary_operator,
      limit: req.secondary_limit_pct,
      meets_limit: secStatus === 'confirmed' ? meetsLimit(secValue, req.secondary_operator, req.secondary_limit_pct) : null,
      numerator: secStatus === 'confirmed' ? num : null,
      denominator: secStatus === 'confirmed' ? den : null,
      window_days: windows.size === 1 ? [...windows][0] : windows.size ? [...windows].sort() : null,
    },
    pending: [...outcomePending.map((p) => ({ ...p, kind: 'outcome' })), ...secPending.map((p) => ({ ...p, kind: 'secondary' }))],
    sources,
  };
  if (objective === 'net_value') {
    result.economics = {
      unit_value_usd: unitValue, incentive_cost_usd: incentive || 0,
      net_value_per_spend_usd: primaryValue !== null && spend > 0 ? round2(primaryValue / spend) : null,
    };
  }
  if (objective !== 'cost_per_outcome' && outcomeStatus === 'confirmed' && outcomes > 0) {
    result.cost_per_outcome_usd = round2(spend / outcomes);
  }
  return result;
}

/** Spend room for one (ad, scope): eligibility, scope cap, latest effective ad limit. */
export function spendCap(view, adId, scopeId) {
  const scope = view.scope(scopeId);
  if (!scope) return null;
  const limits = view.adLimits(scopeId).filter((l) => l.ad_id === adId);
  const lim = limits.at(-1) ?? null; // ordered by effective_on, reported_on
  const caps = [];
  if (scope.max_spend_usd !== null) caps.push(scope.max_spend_usd);
  if (lim && lim.max_spend_usd !== null) caps.push(lim.max_spend_usd);
  const eligible = scope.eligible === 1;
  return {
    scope_eligible: eligible,
    scope_cap_usd: scope.max_spend_usd,
    ad_limit: lim ? {
      limit_id: lim.limit_id, max_spend_usd: lim.max_spend_usd, remaining_capacity: lim.remaining_capacity,
      effective_on: lim.effective_on, reason: lim.reason,
    } : null,
    effective_cap_usd: !eligible ? 0 : caps.length ? Math.min(...caps) : null, // null = no cap stated
    sources: [scopeId, ...(lim ? [lim.limit_id] : [])],
  };
}

/** Human-readable scope label for prompts. */
export function describeScope(s) {
  const parts = [s.region || s.country, s.country !== s.region ? s.country : null, s.audience, s.channel, s.os, s.device,
    s.language, s.age_band].filter(Boolean);
  return parts.join(' · ');
}

/** Every (ad, scope) pair with visible deliveries in the case's scopes, with metrics and caps. */
export function casePairs(view, econByAd = {}) {
  const rows = [];
  for (const scope of view.scopes()) {
    const byAd = new Map();
    for (const d of view.deliveries(scope.scope_id)) {
      if (!byAd.has(d.ad_id)) byAd.set(d.ad_id, []);
      byAd.get(d.ad_id).push(d);
    }
    for (const [adId, ds] of [...byAd].sort(([a], [b]) => a.localeCompare(b))) {
      rows.push({
        ad_variant_id: adId,
        scope_id: scope.scope_id,
        ...aggregateDeliveries(view, ds, econByAd[adId] ?? {}),
        cap: spendCap(view, adId, scope.scope_id),
      });
    }
  }
  return rows;
}

/** Scope summary: eligibility, caps, ads with deliveries, and any ad limits in effect. */
export function scopeSummary(view) {
  return view.scopes().map((s) => ({
    scope_id: s.scope_id,
    label: describeScope(s),
    country: s.country, region: s.region, audience: s.audience, platform: s.platform, channel: s.channel,
    device: s.device, os: s.os, language: s.language, age_band: s.age_band,
    eligible: s.eligible === 1,
    max_spend_usd: s.max_spend_usd,
    ads_delivered: [...new Set(view.deliveries(s.scope_id).map((d) => d.ad_id))].sort(),
    ad_limits_in_effect: (() => {
      // Ordered by effective_on, reported_on (same order spendCap uses): the last one per ad is its current limit.
      const all = view.adLimits(s.scope_id);
      const currentId = new Map(all.map((l) => [l.ad_id, l.limit_id]));
      return all.map((l) => ({
        limit_id: l.limit_id, ad_id: l.ad_id, max_spend_usd: l.max_spend_usd, remaining_capacity: l.remaining_capacity,
        effective_on: l.effective_on, reason: l.reason,
        current: currentId.get(l.ad_id) === l.limit_id,
        ...(currentId.get(l.ad_id) !== l.limit_id ? { superseded_by: currentId.get(l.ad_id) } : {}),
      }));
    })(),
    ad_limits_after_cutoff: view.futureAdLimits(s.scope_id),
  }));
}

/** A completed A/B comparison with pooled metrics per arm. */
export function abComparison(view, comparisonId, econByAd = {}) {
  const found = view.abComparisons().find((c) => c.comparison_id === comparisonId);
  if (!found) return null;
  const arms = new Map();
  for (const r of found.rows) {
    if (!arms.has(r.arm_id)) arms.set(r.arm_id, []);
    arms.get(r.arm_id).push(r);
  }
  const armOut = [];
  for (const [armId, rows] of arms) {
    const deliveries = rows.map((r) => view.delivery(r.delivery_id)).filter(Boolean);
    const adIds = [...new Set(deliveries.map((d) => d.ad_id))];
    const scopeIds = [...new Set(deliveries.map((d) => d.scope_id))];
    armOut.push({
      arm_id: armId,
      ad_ids: adIds,
      scope_ids: scopeIds,
      delivery_ids: rows.map((r) => r.delivery_id),
      pooled: rows.length > 1,
      assignment_method: rows[0].assignment_method,
      changed_element: rows[0].changed_element,
      held_fixed: rows[0].held_fixed,
      ...aggregateDeliveries(view, deliveries, adIds.length === 1 ? (econByAd[adIds[0]] ?? {}) : {}),
    });
  }
  return { comparison_id: comparisonId, reported_on: found.rows[0].reported_on, arms: armOut };
}

/** Video segment retention and CTA clicks for a delivery, with clock timestamps. */
export function videoSegments(view, deliveryId) {
  const d = view.delivery(deliveryId);
  if (!d) return null;
  const segs = view.videoSegments(deliveryId);
  return {
    delivery_id: deliveryId,
    ad_id: d.ad_id,
    scope_id: d.scope_id,
    media_path: view.ad(d.ad_id)?.media_path ?? null,
    segments: segs.map((s) => ({
      segment_report_id: s.segment_report_id,
      window: `${msToClock(s.segment_start_ms)}–${msToClock(s.segment_end_ms)}`,
      start_ms: s.segment_start_ms,
      end_ms: s.segment_end_ms,
      playbacks_at_start: s.playbacks_at_start,
      playbacks_at_end: s.playbacks_at_end,
      retention_pct: s.playbacks_at_start ? round2((100 * s.playbacks_at_end) / s.playbacks_at_start) : null,
      cta_clicks: s.cta_clicks,
      cta_clicks_per_1000_playbacks: s.playbacks_at_start && s.cta_clicks !== null
        ? round2((1000 * s.cta_clicks) / s.playbacks_at_start) : null,
      reported_on: s.reported_on,
    })),
  };
}

/** Peer (competitor) ads of the campaign with their visible deliveries and outcome reports. Benchmark only. */
export function peerBenchmarks(view) {
  const out = [];
  for (const ad of view.ads().filter((a) => a.ad_source === 'peer')) {
    const deliveries = view.deliveriesOfAd(ad.ad_id);
    out.push({
      ad_id: ad.ad_id, brand: ad.brand, ad_copy: ad.ad_copy, cta: ad.cta, media_path: ad.media_path || null,
      deliveries: deliveries.map((d) => {
        const scope = view.scopeOfDelivery(d);
        return {
          delivery_id: d.delivery_id, delivery_date: d.delivery_date, spend_usd: d.spend_usd,
          impressions: d.impressions, clicks: d.clicks,
          scope: scope ? describeScope(scope) : null,
          outcome_reports: [...latestBy(view.outcomeReports(d.delivery_id), 'event').values()].map((r) => ({
            report_id: r.report_id, event: r.event, stage: r.stage, count: r.count, reported_on: r.reported_on,
            settles_on: r.settles_on, measurement_definition: r.measurement_definition,
          })),
          secondary_reports: [...latestBy(view.secondaryReports(d.delivery_id), 'metric').values()].map((r) => ({
            report_id: r.report_id, metric: r.metric, numerator: r.numerator, denominator: r.denominator,
            window_days: r.window_days, reported_on: r.reported_on, settles_on: r.settles_on,
          })),
        };
      }),
    });
  }
  return out;
}

/**
 * Feasibility of a proposed A/B test: cost of both arms plus fees vs. the budget left after the rollout,
 * and (optionally) whether delivery + reporting finishes before the date the result is needed.
 */
export function estimateTest({ budgetUsd, rolloutUsd, perArmUsd, arms = 2, oneTimeFeesUsd = 0,
  startDate = null, deliveryDays = null, reportingDays = null, resultNeededBy = null }) {
  const estimated = round2(perArmUsd * arms + (oneTimeFeesUsd || 0));
  const available = round2(budgetUsd - rolloutUsd);
  const out = {
    estimated_cost_usd: estimated,
    available_for_test_usd: available,
    fits_budget: estimated <= available + 1e-9,
    shortfall_usd: estimated > available ? round2(estimated - available) : 0,
    max_per_arm_usd_affordable: arms > 0 ? round2(Math.max(0, available - (oneTimeFeesUsd || 0)) / arms) : null,
  };
  if (resultNeededBy && startDate && deliveryDays !== null && reportingDays !== null) {
    const start = new Date(`${startDate}T00:00:00Z`);
    const ready = new Date(start.getTime() + (deliveryDays + reportingDays) * 86400000);
    const readyIso = ready.toISOString().slice(0, 10);
    out.result_ready_on = readyIso;
    out.fits_deadline = readyIso <= resultNeededBy;
  }
  return out;
}

/**
 * Every source ID the case may cite at its cutoff: the request, campaign, scopes, deliveries (case + peer),
 * visible reports, limits in effect, completed comparisons and their arms, segments, and the campaign's ads.
 */
export function visibleSourceIds(view) {
  const ids = new Set([view.request.case_id, view.request.campaign_id]);
  const addDelivery = (d) => {
    ids.add(d.delivery_id);
    for (const r of view.outcomeReports(d.delivery_id)) ids.add(r.report_id);
    for (const r of view.secondaryReports(d.delivery_id)) ids.add(r.report_id);
    for (const s of view.videoSegments(d.delivery_id)) ids.add(s.segment_report_id);
  };
  for (const s of view.scopes()) {
    ids.add(s.scope_id);
    for (const d of view.deliveries(s.scope_id)) addDelivery(d);
    for (const l of view.adLimits(s.scope_id)) ids.add(l.limit_id);
  }
  for (const a of view.ads()) {
    ids.add(a.ad_id);
    for (const d of view.deliveriesOfAd(a.ad_id)) {
      addDelivery(d);
      const sc = view.scopeOfDelivery(d);
      if (sc) ids.add(sc.scope_id);
    }
  }
  for (const c of view.abComparisons()) {
    ids.add(c.comparison_id);
    for (const r of c.rows) ids.add(r.arm_id);
  }
  return ids;
}

/**
 * Decision facts (ADR-018): the deterministic facts behind "what would change the plan", so the model states them
 * instead of re-deriving them: why each pair can or cannot be funded, the ranking inside each eligible scope, which
 * reports are still pending (or an explicit none), the direction of the limit in words, how caps combine, and how
 * much headroom each qualifying pair has before it would breach the limit at its current denominator.
 */
const NUMERIC_PASS = 'passes the numeric checks';

export function decisionFacts(view, econByAd = {}) {
  const req = view.request;
  const op = req.secondary_operator;
  const lim = req.secondary_limit_pct;
  const metric = req.secondary_metric;
  const lowerIsBetter = req.objective === 'cost_per_outcome';
  const limitRule = op.startsWith('<')
    ? `${metric} passes while it is ${op} ${lim}%; a pair fails if its rate rises above ${lim}%${op === '<' ? ' or reaches it' : ''}.`
    : `${metric} passes while it is ${op} ${lim}%; a pair fails if its rate falls below ${lim}%${op === '>' ? ' or reaches it' : ''}.`;
  const deadline = req.decision_deadline;
  const pairs = casePairs(view, econByAd);
  const facts = [];
  const pending = [];
  for (const p of pairs) {
    const ad = view.ad(p.ad_variant_id);
    const f = { ad_variant_id: p.ad_variant_id, scope_id: p.scope_id, primary: `${p.primary.name} ${p.primary.value ?? 'n/a'} (${p.primary.status})`,
      secondary: p.secondary.value === null ? `pending` : `${p.secondary.value}% (${p.secondary.numerator}/${p.secondary.denominator}, ${p.secondary.status})` };
    if (!p.cap.scope_eligible) f.status = 'not fundable: scope is not eligible';
    else if (ad?.ad_source !== 'campaign') f.status = 'not fundable: peer ad (benchmark only)';
    else if (p.secondary.status !== 'confirmed') f.status = 'not fundable today: secondary metric pending';
    else if (p.primary.status !== 'confirmed' && req.objective === 'net_value' && p.primary.value === null && !econByAd[p.ad_variant_id]) {
      f.status = 'not ranked yet: value per outcome missing. Ranking it needs unit_values taken from the request (a stated value or rule); without one the primary stays unavailable';
    } else if (p.primary.status !== 'confirmed') f.status = 'not fundable today: primary metric pending';
    else if (p.secondary.meets_limit !== true) f.status = `not fundable: ${p.secondary.value}% does not meet ${op} ${lim}%`;
    else {
      f.status = NUMERIC_PASS;
      f.effective_cap_usd = p.cap.effective_cap_usd;
      const { numerator: n, denominator: d } = p.secondary;
      if (typeof n === 'number' && typeof d === 'number' && d > 0) {
        if (op.startsWith('<')) {
          const maxBad = Math.floor((lim / 100) * d + 1e-9) - (op === '<' && Number.isInteger((lim / 100) * d) ? 1 : 0);
          const h = Math.max(0, maxBad - n);
          f.headroom = `still passes with up to ${h} more counted event(s) (${n + h}/${d} = ${round2(((n + h) / d) * 100)}%); fails at ${h + 1} more (${n + h + 1}/${d} = ${round2(((n + h + 1) / d) * 100)}%), same denominator`;
        } else {
          const minGood = Math.ceil((lim / 100) * d - 1e-9) + (op === '>' && Number.isInteger((lim / 100) * d) ? 1 : 0);
          const h = Math.max(0, n - minGood);
          f.headroom = `still passes with up to ${h} fewer counted event(s) (${n - h}/${d} = ${round2(((n - h) / d) * 100)}%); fails at ${h + 1} fewer (${n - h - 1}/${d} = ${round2(((n - h - 1) / d) * 100)}%), same denominator`;
        }
      }
    }
    for (const x of p.pending) {
      if (!p.cap.scope_eligible || ad?.ad_source !== 'campaign') continue;
      pending.push({ report_id: x.report_id, kind: x.kind, ad_variant_id: p.ad_variant_id, scope_id: p.scope_id, settles_on: x.settles_on ?? null,
        settles_before_deadline: x.settles_on && deadline ? x.settles_on <= deadline : null });
    }
    facts.push(f);
  }
  const scopes = view.scopes().filter((s) => s.eligible === 1).map((s) => {
    const q = facts.filter((f) => f.scope_id === s.scope_id && f.status === NUMERIC_PASS);
    const val = (f) => pairs.find((p) => p.ad_variant_id === f.ad_variant_id && p.scope_id === f.scope_id).primary.value;
    q.sort((a, b) => (lowerIsBetter ? val(a) - val(b) : val(b) - val(a)));
    return {
      scope_id: s.scope_id, label: describeScope(s), scope_cap_usd: s.max_spend_usd,
      cap_rule: s.max_spend_usd === null ? 'no scope cap' : `all ads in this scope share its $${s.max_spend_usd} cap; an ad limit can lower one ad's cap further`,
      qualifying_in_rank_order: q.map((f) => `${f.ad_variant_id} (${f.primary}, cap $${f.effective_cap_usd})`),
    };
  });
  const pairOf = (f) => pairs.find((p) => p.ad_variant_id === f.ad_variant_id && p.scope_id === f.scope_id);
  const orderBy = (get, label) => {
    const o = facts.filter((f) => f.status === NUMERIC_PASS && typeof get(pairOf(f)) === 'number')
      .sort((a, b) => (lowerIsBetter ? get(pairOf(a)) - get(pairOf(b)) : get(pairOf(b)) - get(pairOf(a))))
      .map((f) => `${f.ad_variant_id} in ${f.scope_id} (${label(pairOf(f))}, cap $${f.effective_cap_usd})`);
    if (o.length) return o;
    return facts.some((f) => f.status.startsWith('not ranked yet')) ? 'not ranked yet: unit_values needed (see pair status)' : 'no qualifying pair';
  };
  const orders = { numeric_ranking: orderBy((p) => p.primary.value, (p) => `${p.primary.name} ${p.primary.value}`) };
  if (req.objective === 'net_value') {
    orders.numeric_ranking_per_dollar = orderBy((p) => p.economics?.net_value_per_spend_usd, (p) => `net value per spend $${p.economics?.net_value_per_spend_usd}`);
  }
  return {
    objective: `${req.objective} (${lowerIsBetter ? 'lower' : 'higher'} is better)`,
    ...orders,
    ranking_rule: `Ranking by the objective of the pairs that pass the numeric checks, across all eligible scopes. Absent other rules, funding goes best pair first, each up to its cap, until the budget runs out.${req.objective === 'net_value' ? ' Use numeric_ranking_per_dollar when the request asks for return on spend, per-dollar value or a booking order; otherwise numeric_ranking.' : ''} The ads in one scope together get at most the scope cap.`,
    not_checked_here: 'Only numbers are checked here: eligibility, confirmed metrics, the secondary limit and caps. Written conditions are not: ad-limit reasons and clearances (creative, placement, footage, render or sign-off requirements), rules and booking options in the request, and approved creative versions. Read them and apply them yourself; a pair that passes here can still be ruled out by them.',
    limit_rule: limitRule,
    decision_deadline: deadline,
    eligible_scopes: scopes,
    ineligible_scopes: view.scopes().filter((s) => s.eligible !== 1).map((s) => s.scope_id),
    pairs: facts,
    pending_reports: pending.length ? pending : 'none: every report behind the eligible campaign pairs is settled at the cutoff',
    note: 'Caps are per scope (not shared across scopes) unless the request states a shared cap. Headroom assumes the denominator stays the same.',
  };
}
