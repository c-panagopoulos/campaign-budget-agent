// Agent tools (ADR-013). Every tool is bound to one CaseView: it can only see that request's scopes, ads and
// deliveries, at that request's cutoff. Each result carries the source IDs the agent should cite.

import { z } from 'zod';
import {
  casePairs, decisionFacts, scopeSummary, abComparison, videoSegments, peerBenchmarks, estimateTest, describeScope,
} from '../evidence/index.js';
import { readCreative } from '../creative/index.js';
import { readLayouts } from '../creative/layout.js';
import path from 'node:path';
import { calculate } from '../util/calc.js';
import { Plan } from './schema.js';

const UnitValues = z.array(z.object({ ad_id: z.string(), unit_value_usd: z.number() })).optional()
  .describe('net_value requests only: value per qualifying outcome for each ad, as stated in the request');

/** Compact view of a pair for the model (drops bulky fields). */
function compactPair(p) {
  return {
    ad_variant_id: p.ad_variant_id,
    scope_id: p.scope_id,
    deliveries: p.deliveries,
    spend_usd: p.spend_usd,
    impressions: p.impressions,
    clicks: p.clicks,
    ctr_pct: p.ctr_pct,
    funnel: p.funnel,
    qualifying_outcomes: p.qualifying_outcomes,
    primary: p.primary,
    cost_per_outcome_usd: p.cost_per_outcome_usd,
    economics: p.economics,
    secondary: p.secondary,
    pending: p.pending.length ? p.pending : undefined,
    spend_cap: p.cap ? {
      eligible: p.cap.scope_eligible,
      scope_cap_usd: p.cap.scope_cap_usd,
      ad_limit: p.cap.ad_limit,
      effective_cap_usd: p.cap.effective_cap_usd,
    } : null,
    sources: p.sources,
  };
}

/**
 * @param {import('../repo/index.js').CaseView} view
 * @param {{creativeCacheDir: string}} ctx
 */
export function buildTools(view, ctx) {
  const req = view.request;
  const state = { econByAd: {}, retrieved: new Set() };
  const econFrom = (unitValues) => {
    for (const u of unitValues ?? []) state.econByAd[u.ad_id] = { unitValueUsd: u.unit_value_usd };
    return state.econByAd;
  };
  const note = (...ids) => ids.flat().forEach((x) => x && state.retrieved.add(x));

  const tools = [
    {
      name: 'get_brief',
      description: 'Returns the client campaign brief (goal, audience, qualifying outcome, budget, testing allowance, decision deadline). Call this first.',
      schema: z.object({}),
      run: () => {
        const b = view.brief();
        note(req.campaign_id);
        return b ? { campaign_id: b.campaign_id, file: b.file, brief: b.text } : { error: 'No brief found for this campaign' };
      },
    },
    {
      name: 'list_scopes',
      description: 'Lists every scope (market + audience + placement) of this request: eligibility, scope spend cap, ads that have delivered there, ad-specific limits in effect at the cutoff (current: true marks the latest limit of each ad, which governs; older ones carry superseded_by), and limits that only take effect after the cutoff (not usable today). Use scope_id values from here in every other tool.',
      schema: z.object({}),
      run: () => {
        const s = scopeSummary(view);
        note(s.map((x) => [x.scope_id, x.ad_limits_in_effect.map((l) => l.limit_id)]));
        return { scopes: s };
      },
    },
    {
      name: 'get_performance',
      description: 'Metrics per (ad, scope) pair computed from the reports visible at the cutoff: spend, funnel counts, qualifying outcomes for the success event, the primary metric for the objective, the secondary metric (value, numerator/denominator, status confirmed/pending/unavailable, meets_limit), pending reports with their settle dates, and the spend cap (min of scope cap and ad limit; 0 if the scope is ineligible). Filter with scope_ids and/or ad_ids, or omit both for all pairs. For net_value requests whose value per outcome appears only in the request text, pass unit_values.',
      schema: z.object({
        scope_ids: z.array(z.string()).optional(),
        ad_ids: z.array(z.string()).optional(),
        unit_values: UnitValues,
      }),
      run: ({ scope_ids, ad_ids, unit_values }) => {
        const bad = [...(scope_ids ?? []).filter((s) => !view.hasScope(s)).map((s) => `unknown scope ${s}`),
          ...(ad_ids ?? []).filter((a) => !view.hasAd(a)).map((a) => `unknown ad ${a}`)];
        if (bad.length) return { error: `${bad.join('; ')}. Use IDs from list_scopes.` };
        const pairs = casePairs(view, econFrom(unit_values))
          .filter((p) => (!scope_ids?.length || scope_ids.includes(p.scope_id)) && (!ad_ids?.length || ad_ids.includes(p.ad_variant_id)));
        note(pairs.map((p) => [p.scope_id, p.ad_variant_id, p.sources, p.cap?.sources]));
        return { objective: req.objective, success_event: req.success_event, pairs: pairs.map(compactPair) };
      },
    },
    {
      name: 'get_delivery_reports',
      description: 'Raw rows for specific deliveries: date, scope (with audience), every visible outcome/funnel snapshot (including measurement definitions and settle dates) and secondary snapshots. Use it to trace where a number came from, e.g. which delivery and audience produced a figure quoted in the request.',
      schema: z.object({ delivery_ids: z.array(z.string()).min(1).max(20) }),
      run: ({ delivery_ids }) => {
        const out = [];
        for (const id of delivery_ids) {
          const d = view.delivery(id);
          if (!d) { out.push({ delivery_id: id, error: 'not visible for this request' }); continue; }
          const scope = view.scopeOfDelivery(d);
          note(id, d.scope_id);
          const outcome = view.outcomeReports(id); const secondary = view.secondaryReports(id);
          note(outcome.map((r) => r.report_id), secondary.map((r) => r.report_id));
          out.push({ ...d, scope: scope ? { scope_id: scope.scope_id, label: describeScope(scope), eligible: scope.eligible, case_scope: view.hasScope(scope.scope_id) } : null, outcome_reports: outcome, secondary_reports: secondary });
        }
        return { deliveries: out };
      },
    },
    {
      name: 'list_ab_tests',
      description: 'Completed A/B comparisons reported by the cutoff that involve this request\'s deliveries, with arm IDs, what changed and what was held fixed. Comparisons reported after the cutoff are listed separately and must not be used as results.',
      schema: z.object({}),
      run: () => {
        const tests = view.abComparisons().map((c) => {
          note(c.comparison_id);
          const first = c.rows[0];
          return {
            comparison_id: c.comparison_id, reported_on: first.reported_on,
            arms: [...new Set(c.rows.map((r) => r.arm_id))],
            changed_element: first.changed_element, held_fixed: first.held_fixed,
          };
        });
        return { completed: tests, reported_after_cutoff: view.pendingAbComparisons() };
      },
    },
    {
      name: 'get_ab_test',
      description: 'One completed comparison with each arm\'s deliveries pooled: spend, outcomes, primary and secondary metrics with status, assignment method, changed element and held-fixed description. Give an element credit only if held_fixed isolates it.',
      schema: z.object({ comparison_id: z.string(), unit_values: UnitValues }),
      run: ({ comparison_id, unit_values }) => {
        const r = abComparison(view, comparison_id, econFrom(unit_values));
        if (!r) return { error: `${comparison_id} is not a completed comparison visible for this request` };
        note(comparison_id, r.arms.map((a) => [a.arm_id, a.sources]));
        return {
          ...r,
          arms: r.arms.map((a) => ({
            arm_id: a.arm_id, ad_ids: a.ad_ids, scope_ids: a.scope_ids, delivery_ids: a.delivery_ids, pooled: a.pooled,
            assignment_method: a.assignment_method, changed_element: a.changed_element, held_fixed: a.held_fixed,
            spend_usd: a.spend_usd, qualifying_outcomes: a.qualifying_outcomes, primary: a.primary,
            economics: a.economics, secondary: a.secondary, pending: a.pending, sources: a.sources,
          })),
        };
      },
    },
    {
      name: 'get_ad_creatives',
      description: 'Ad copy, CTA label, source (campaign or peer) and the analysed creative: for videos a second-by-second timeline with verbatim on-screen text and when the product/CTA first appears; for images the visible text and notable details (place names, prices, language), plus a layout giving where each text block and key element sits (top/bottom in percent of the image height from the top, left/right in percent of the width; one layout per carousel card). Use the layout for crop, safe-area or placement questions (e.g. what remains if only the top 76% is shown). Use this before recommending or funding a creative when a creative detail could matter.',
      schema: z.object({ ad_ids: z.array(z.string()).min(1).max(12) }),
      run: ({ ad_ids }) => ({
        ads: ad_ids.map((adId) => {
          const ad = view.ad(adId);
          if (!ad) return { ad_id: adId, error: 'not an ad of this campaign' };
          note(adId);
          const c = readCreative(ctx.creativeCacheDir, ad.media_path);
          const layouts = readLayouts(path.join(ctx.creativeCacheDir, 'layout'), ad.media_path);
          const layout = layouts?.map((l, i) => (l?.error ? { ...(layouts.length > 1 ? { card: i + 1 } : {}), error: l.error } : l ? {
            ...(layouts.length > 1 ? { card: i + 1 } : {}), width_px: l.width_px, height_px: l.height_px, note: l.note,
            text_blocks: l.text_blocks, elements: l.elements,
          } : null));
          return {
            ad_id: ad.ad_id, ad_source: ad.ad_source, brand: ad.brand, ad_copy: ad.ad_copy, cta: ad.cta,
            media_path: ad.media_path || null,
            creative: c ? { kind: c.kind, duration_s: c.duration_s ?? null, ...c.description } : (ad.media_path ? { error: 'creative not analysed' } : { kind: 'text_only' }),
            ...(layout ? { layout: layout.length === 1 ? layout[0] : layout } : {}),
          };
        }),
      }),
    },
    {
      name: 'get_video_segments',
      description: 'Playback retention and CTA clicks by timestamp window for one video delivery (windows measured from the start of the original video). Use it to find where viewers drop or click, together with get_ad_creatives to see what is on screen in that window.',
      schema: z.object({ delivery_id: z.string() }),
      run: ({ delivery_id }) => {
        const r = videoSegments(view, delivery_id);
        if (!r) return { error: `${delivery_id} is not visible for this request` };
        note(delivery_id, r.segments.map((s) => s.segment_report_id));
        return r.segments.length ? r : { ...r, note: 'No segment metrics for this delivery at the cutoff' };
      },
    },
    {
      name: 'get_peer_benchmarks',
      description: 'Competitor (peer) ads linked to this campaign with their deliveries, outcome definitions and secondary reports. Benchmarks only: compare with the client only if the goal, audience and measurement window are comparable (check measurement_definition). Never fund a peer ad.',
      schema: z.object({}),
      run: () => {
        const r = peerBenchmarks(view);
        note(r.map((a) => [a.ad_id, a.deliveries.map((d) => [d.delivery_id, d.outcome_reports.map((x) => x.report_id), d.secondary_reports.map((x) => x.report_id)])]));
        return { peers: r };
      },
    },
    {
      name: 'get_decision_facts',
      description: 'Deterministic decision summary (ADR-018). Call it after get_performance and before writing the rationale and what_would_change_the_plan. Per (ad, scope) pair: whether it passes the numeric checks or why not, its effective cap and its headroom (the last passing and the first failing count at the same denominator). Also the ranking inside each eligible scope, how caps combine, the limit direction in words, and the complete list of reports still pending at the cutoff (or an explicit none). State these facts as given; do not contradict them. It does not check written conditions (ad-limit reasons, clearances, request rules): those are yours to apply. For net_value requests pass the same unit_values as to get_performance.',
      schema: z.object({ unit_values: UnitValues }),
      run: ({ unit_values }) => {
        const f = decisionFacts(view, econFrom(unit_values));
        note(f.pairs.map((x) => [x.scope_id, x.ad_variant_id]));
        return f;
      },
    },
    {
      name: 'estimate_test',
      description: 'Feasibility of a proposed A/B test: cost of all arms plus one-time fees vs. the budget left after your rollout allocations, the per-arm amount affordable, and (when dates are given) whether delivery + reporting finishes before the result is needed. Use its numbers in the proposed comparison.',
      schema: z.object({
        per_arm_usd: z.number().nonnegative(),
        arms: z.number().int().min(2).max(6).default(2),
        one_time_fees_usd: z.number().nonnegative().default(0),
        rollout_usd: z.number().nonnegative().describe('Total of your planned allocations'),
        start_date: z.string().nullable().optional(),
        delivery_days: z.number().nonnegative().nullable().optional(),
        reporting_days: z.number().nonnegative().nullable().optional(),
        result_needed_by: z.string().nullable().optional(),
      }),
      run: (a) => estimateTest({
        budgetUsd: req.budget_usd, rolloutUsd: a.rollout_usd, perArmUsd: a.per_arm_usd, arms: a.arms,
        oneTimeFeesUsd: a.one_time_fees_usd, startDate: a.start_date ?? null, deliveryDays: a.delivery_days ?? null,
        reportingDays: a.reporting_days ?? null, resultNeededBy: a.result_needed_by ?? null,
      }),
    },
    {
      name: 'calculate',
      description: 'Exact arithmetic. Supports + - * / % ( ) and min, max, floor, ceil, round, round2, abs, sum. Use it for every derived number you state (e.g. the largest numerator allowed under a rate limit: floor(0.06 * 24)).',
      schema: z.object({ expression: z.string().min(1).max(500) }),
      run: ({ expression }) => ({ expression, result: calculate(expression) }),
    },
    {
      name: 'submit_plan',
      description: 'Submit the final plan. It is checked against budget, eligibility, spend caps, the secondary limit, the cutoff and the citations. If checks fail you get the errors back: fix them and call submit_plan again. Metric values are filled in automatically for decision_metric_pairs.',
      schema: Plan,
      run: null, // handled by the agent loop (verifier)
    },
  ];
  return { tools, state };
}

/** Anthropic tool definitions from the Zod schemas (one source of truth, ADR-012). */
export function toolDefinitions(tools) {
  return tools.map((t) => {
    const schema = z.toJSONSchema(t.schema, { target: 'draft-2020-12', io: 'input' });
    delete schema.$schema;
    return { name: t.name, description: t.description, input_schema: schema };
  });
}
