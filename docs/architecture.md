# Architecture: campaign budget agent

Status: **v0.2, accepted by the owner.** Decisions and their reasons: [decisions.md](decisions.md).

## 1. The problem in one paragraph

An agency must decide, for each client request, where the next dollars go: which ad variant, in which
eligible scope (market + audience + placement), and how much. Each plan must respect the budget, the scope and
ad spend caps, and the client's secondary limit (e.g. uninstalls ≤ 10%), using only evidence visible at
`as_of`. Where the request calls for it, the plan also explains a completed A/B test, proposes a new test
(with cost/timing feasibility), or recommends a creative edit, citing a timestamp, an image detail or a line of copy.
Money that the evidence does not support stays **unallocated**.

## 2. Guiding principles

1. **The model proposes, the code verifies, and a failed check blocks or repairs.** LLM output is untrusted. Every
   plan goes through a verifier that blocks or repairs; it never just logs.
2. **The cutoff is enforced in exactly one place.** All data access goes through a repository that drops
   any row with `reported_on > as_of` (and limits with `effective_on > as_of`). The agent cannot see
   the future, by construction.
3. **Numbers come from code; judgement comes from the model.** Code computes the metrics: spend, outcomes, cost per outcome (CPO), rates,
   net value, pooled A/B arms and test cost. The model reads the question, decides what matters, chooses,
   and explains. This keeps arithmetic exact and still answers the question-specific twists.
4. **Fail closed.** Missing, pending or unavailable evidence never funds an ad. When in doubt, leave the money
   unallocated and say what would change the plan.
5. **Everything is traced.** Every tool call, tool result and model turn is written to a per-case trace. The
   evaluator reads the traces.

## 3. Data flow (one request)

```text
marketing_requests.csv row
        │
        ▼
┌──────────────────┐   as_of filter (single choke point)
│ Data repository  │◄── 8 SQLite DBs (node:sqlite, read-only) + campaign_briefs/*.md
└────────┬─────────┘
         ▼
┌──────────────────┐   deterministic: per (ad, scope) spend, outcomes, CPO, secondary rate,
│ Evidence engine  │   meets_limit, status (confirmed/pending/unavailable), effective caps,
└────────┬─────────┘   pooled A/B arms, video segments, test-cost math. Every value has source IDs.
         ▼
┌──────────────────┐   Claude Sonnet 5.5, manual tool loop (Messages API)
│ Planner agent    │── tools: get_request, get_brief, list_scopes, get_performance,
│                  │          get_ab_test, get_video_segments, inspect_creative,
│                  │          get_peer_benchmarks, estimate_test → submit_plan (strict schema)
└────────┬─────────┘
         ▼
┌──────────────────┐   hard checks: schema, budget reconciles, eligible scopes only,
│ Verifier         │   allocation ≤ min(scope cap, ad limit), funded rows meet the secondary limit
│ (block / repair) │   with confirmed evidence, cited IDs exist and are visible at as_of,
└────────┬─────────┘   reported metrics equal the computed metrics.
         │  failure → errors returned to the agent (max 2 repair turns)
         │  still failing → deterministic repair (drop violating rows → unallocated), flagged in trace
         ▼
┌──────────────────┐
│ CSV writer       │── output.csv (exact header, compact JSON, UTF-8, LF)
└──────────────────┘
        + traces/<case_id>.jsonl  + usage ledger
```

Creative analysis (offline, cached): `media/*` → ffmpeg frames at known timestamps (and segment
boundaries from `video_segment_metrics`) → Sonnet 5.5 vision → `cache/creatives/<file>.json`
(scene list with timestamps, on-screen text, objects, people, CTA). `inspect_creative` serves this cache, plus
a frame on demand for a specific timestamp.

## 4. Components and responsibilities

| Component | Responsibility | Deterministic? |
|---|---|---|
| `repo/` | Read SQLite and briefs; apply the `as_of` filter; choose the latest snapshot ≤ `as_of` | Yes |
| `evidence/` | Metrics per (ad, scope) and per A/B arm; effective caps; feasibility math | Yes |
| `creative/` | Frame extraction + vision descriptions, cached once per asset | LLM (cached) |
| `agent/` | Tool loop, prompts, plan drafting, repair turns | LLM |
| `verify/` | Hard constraints; block/repair; field-level contract checks | Yes |
| `llm/` | Provider adapter (Anthropic; fake for tests), response cache, token/cost ledger | — |
| `output/` | CSV writer + contract self-check (header, 500 IDs, JSON arrays) | Yes |
| `evaluation/` | Per-case verdicts on the full run + sample accuracy report + usage report | Mostly yes |

## 5. Key domain rules (to confirm against samples)

- **Outcome count** = latest `outcome_reports` row for (delivery, `success_event`) with `reported_on ≤ as_of`.
  `count NULL` / `settles_on > as_of` → status `pending`, value `null`.
- **Secondary rate** = numerator / denominator × 100 from the latest visible snapshot; pending → `meets_limit: null`;
  denominator 0 → `unavailable`.
- **CPO** = spend / outcomes; **net value** = outcomes × `outcome_value_usd` − spend (and incentive cost when it is
  given); **per-dollar** = net value / spend.
- **Effective cap** for (ad, scope) = min(scope `max_spend_usd`, latest effective `ad_limits.max_spend_usd`);
  ineligible scope → 0.
- **Funding rule**: fund only eligible (ad, scope) pairs whose secondary metric is confirmed and passes the limit,
  ranked by the objective; the budget is split across scopes up to their caps; the rest stays unallocated.
  The question may add constraints (minimum outcomes, specific market, "book X first"), which the agent applies.
- **A/B**: use only comparisons with `reported_on ≤ as_of`; pool deliveries per arm when an arm spans several;
  credit a specific element only when `held_fixed` isolates it.
- **Proposed test cost** = both arms + one-time fees; `available_for_test_usd` = budget − rollout allocations;
  `fits_deadline` only when the request gives a date for using the result.

## 6. Harness rules (ADR-012, ADR-013)

- Every `tool_use` is validated before it runs; an invalid call returns `is_error: true` and counts against the budget.
- Limits: `maxSteps`, `maxToolCalls`, 2 repair rounds, a per-case timeout. Reaching a limit → fail closed.
- Tools accept only IDs that belong to the current case (poka-yoke) and return the source IDs to cite.
- One Zod schema per tool → both the model-facing `input_schema` and the runtime validator.

## 7. Evaluation (two layers, ADR-014)

1. **Sample accuracy (37 worked plans).** Field-level scores, not just "decision correct": exact allocation
   match, unallocated amount, `meets_limit` agreement per (ad, scope), comparison status/IDs, test feasibility
   fields, and evidence-ref recall. This is the development loop; the cases are tagged by failure mode, split
   27 dev / 10 held-out.
2. **Full-run verdicts (500 scored).** From the traces, per case: **Evidence** (brief and all case scopes retrieved,
   no post-cutoff IDs), **Reasoning** (reported metrics = recomputed metrics, comparison claims consistent with arm
   results, test cost math), **Decision** (budget, eligibility, caps, secondary limit). The verdict is PASS / WARN / FAIL
   with reasons → `evaluation/evaluation.md`.
3. **Usage report** from the ledger → `evaluation/usage_report.md`.

## 8. Reproducibility and cost

- LLM responses are cached by request hash; a rerun with a warm cache reproduces `output.csv` byte for byte.
- The first full run is nondeterministic (model sampling); this is documented in the README.
- Estimated full run on Sonnet 5.5: tens of dollars. Prompt caching is used for the stable system prompt + tool definitions.
- Concurrency: about 6–8 cases in parallel, with the SDK's built-in retries on 429.

## 9. Tech stack

Node.js 24 (ESM) · `@anthropic-ai/sdk` · built-in `node:sqlite` (no native build) · `zod` (plan schema) ·
`ffmpeg` (system) for frames · `node --test` for unit tests. Entry: `node code/main.js` → `output.csv`.
