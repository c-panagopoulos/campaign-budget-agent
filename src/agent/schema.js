// The plan the agent submits through `submit_plan` (validated with Zod before the verifier runs).
// The agent chooses; it does not type metric numbers: decision_metrics values are filled from the evidence engine.

import { z } from 'zod';

const id = z.string().min(1).max(80);

export const Allocation = z.object({
  ad_variant_id: id,
  scope_id: id,
  allocation_usd: z.number().positive().describe('Whole dollars unless a cap forces cents'),
});

export const MetricPair = z.object({
  ad_variant_id: id,
  scope_id: id,
});

export const CreativeRecommendation = z.object({
  ad_variant_id: id.nullable().describe('null for a brand-new creative with no base variant'),
  element: z.string().min(1).describe('e.g. "video opening", "headline", "second sentence of the copy", "CTA", "image background"'),
  action: z.enum(['keep', 'edit', 'make', 'test']),
  reference: z.string().nullable().describe('What exists in the current ad that you would change or move, never the result: the window where that scene plays NOW (to move the 00:03–00:04 shot to the start, write "00:03–00:04", not the opening window), the verbatim current sentence of the copy being replaced, or a short image detail. null only if nothing specific.'),
  proposed_change: z.string().min(1),
  reason: z.string().min(1),
  source_id: z.string().nullable().describe('ID of the record behind the idea (ad_id, video-segment_..., report ID)'),
  brief: z.object({
    scene: z.string(), headline_or_copy: z.string(), cta: z.string(),
  }).nullable().optional().describe('Only when the request asks for a new creative: a brief the client could produce'),
});

export const Comparison = z.object({
  status: z.enum(['analyzed', 'proposed']),
  comparison_id: z.string().nullable().describe('Recorded ID for analyzed tests; null for proposed'),
  arms: z.array(z.string()).min(2),
  varied: z.array(z.string()).min(1),
  held_fixed: z.array(z.string()),
  finding: z.string().nullable().optional().describe('analyzed: what the test showed, both metrics per arm, which arms met the limit, what is pending'),
  decision_rule: z.string().nullable().optional().describe('proposed: the result on primary AND secondary that would change the plan'),
  per_arm_usd: z.number().nullable().optional().describe('proposed: media price per arm when the request gives one'),
  one_time_fees_usd: z.number().nullable().optional(),
  estimated_cost_usd: z.number().nullable().optional(),
  available_for_test_usd: z.number().nullable().optional(),
  fits_budget: z.boolean().nullable().optional(),
  fits_deadline: z.boolean().nullable().optional().describe('Only when the request gives a date for using the result'),
  timing: z.string().nullable().optional().describe('Delivery + reporting time vs. the date the result is needed'),
  sample_size: z.string().nullable().optional(),
});

export const EvidenceRef = z.object({
  source_id: id,
  detail: z.string().min(1).max(300),
});

export const Plan = z.object({
  allocations: z.array(Allocation),
  decision_metric_pairs: z.array(MetricPair).describe('Every (ad, scope) pair that affects the decision, funded or not'),
  creative_recommendations: z.array(CreativeRecommendation),
  comparisons: z.array(Comparison),
  evidence_refs: z.array(EvidenceRef).min(1),
  unit_values: z.array(z.object({ ad_id: id, unit_value_usd: z.number(), source: z.string() })).optional()
    .describe('net_value only: per-ad value per qualifying outcome read from the request'),
  applied_constraints: z.array(z.string()).describe('Constraints you read from the request text and applied (e.g. "minimum 9 confirmed outcomes", "book Northeast first")'),
  what_would_change_the_plan: z.string().min(1).describe('What evidence (and when) would change this plan, especially for unallocated money'),
  rationale: z.string().min(1).max(700).describe('2–4 plain sentences: how the plan fits the goal, budget and secondary limit'),
});
