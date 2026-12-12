# Architecture: campaign budget agent

Status: **v0.3, as built** (v0.2 was the design the owner accepted; v0.3 records what changed while building it). Decisions and their reasons: [decisions.md](decisions.md).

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
│ Evidence engine  │   meets_limit, status (confirmed/pending), effective caps,
└────────┬─────────┘   pooled A/B arms, video segments, test-cost math. Every value has source IDs.
         ▼
┌──────────────────┐   Claude Haiku 5.5 (ADR-001), manual tool loop (Messages API)
│ Planner agent    │── tools: get_brief, list_scopes, get_performance, get_delivery_reports,
│                  │          list_ab_tests, get_ab_test, get_ad_creatives, get_video_segments,
│                  │          get_peer_benchmarks, get_decision_facts (ADR-018), estimate_test,
│                  │          calculate → submit_plan (Zod schema)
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
│ CSV writer       │── output.csv (exact header, compact JSON, UTF-8, LF). Decision metrics for every visible
└──────────────────┘   pair in an eligible scope come from the engine; citations of the reports, caps and
                       limits behind them are added by code.
        + traces/<run_id>/cases/<case_id>.jsonl  + usage ledger
```

Creative analysis (offline, precomputed once, ADR-008): `media/*` → ffmpeg frames at 1 fps → Sonnet 5.5 vision →
`creatives/<file>.json` (timeline with timestamps, on-screen text, people, products, CTA, carousel cards).
Images and carousel cards also get measured text and element positions (% of height/width) from a second Sonnet
pass over the image plus a 10% ruler-grid copy → `creatives/layout/<asset>.json` (ADR-017).
`get_ad_creatives` serves descriptions and layout; `get_video_segments` serves the per-segment metrics.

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
- **Secondary rate** = numerator / denominator × 100 from the latest visible snapshot (rounded half-to-even, like the
  samples); pending → `meets_limit: null`. The 270 sample metric rows use only `confirmed` and `pending`.
- **CPO** = spend / outcomes; **net value** = outcomes × `outcome_value_usd` − spend (and incentive cost when it is
  given); **per-dollar** = net value / spend.
- **Effective cap** for (ad, scope) = min(scope `max_spend_usd`, latest effective `ad_limits.max_spend_usd`);
  ineligible scope → 0.
- **Funding rule**: fund only eligible (ad, scope) pairs whose secondary metric is confirmed and passes the limit,
  ranked by the objective; the budget is split across scopes up to their caps; the rest stays unallocated.
  The question may add constraints (minimum outcomes, specific market, "book X first"), which the agent applies.
  Analyses the client asks to have reported (a stress test, a longer window, a converted count) go in the rationale;
  they never veto a qualifying pair (found on the held-out samples, agent-v4).
- **A/B**: use only comparisons with `reported_on ≤ as_of`; pool deliveries per arm when an arm spans several;
  credit a specific element only when `held_fixed` isolates it.
- **Proposed test cost** = both arms + one-time fees; `available_for_test_usd` = budget − rollout allocations;
  `fits_deadline` only when the request gives a date for using the result.

## 6. Security (ADR-016)

The model's free-text inputs are untrusted. The verifier bounds what any injection can do to the money. Around it:
everything the model reads is sanitized (hidden Unicode removed; ZWNJ/ZWJ kept); instruction-like text is flagged and
spotlighted with a harness notice (never a decision); the prompt says only the system prompt instructs and carries a
canary; plan text with links, tags, e-mail addresses, prompt text or secrets is a verifier error and is redacted if it
persists; the CSV writer cleans every cell and escapes formulas. `evaluation/redteam.js` measures this with live attacks.

## 7. Harness rules (ADR-012, ADR-013)

- Every `tool_use` is validated before it runs; an invalid call returns `is_error: true` and counts against the budget.
- Limits: `maxSteps`, `maxToolCalls`, 2 repair rounds, a per-case timeout. Reaching a limit → fail closed.
- Tools accept only IDs that belong to the current case (poka-yoke) and return the source IDs to cite.
- One Zod schema per tool → both the model-facing `input_schema` and the runtime validator.

## 8. Evaluation (two layers, ADR-014)

1. **Sample accuracy (37 worked plans).** Field-level scores, not just "decision correct": exact allocation
   match, unallocated amount, `meets_limit` agreement per (ad, scope), comparison status/IDs, test feasibility
   fields, and evidence-ref recall. This is the development loop; the cases are tagged by failure mode, split
   27 dev / 10 held-out.
2. **Full-run verdicts (500 scored).** From the traces, per case: **Evidence** (brief and all case scopes retrieved,
   no post-cutoff IDs), **Reasoning** (reported metrics = recomputed metrics, comparison claims consistent with arm
   results, test cost math), **Decision** (budget, eligibility, caps, secondary limit). The verdict is PASS / WARN / FAIL
   with reasons → `evaluation/evaluation.md`. An LLM judge (Sonnet 5.5, a different and stronger model than the agent,
   `evaluation/judge.js`) reads a hash-chosen sample of traces and lists claims the tool results do not support;
   it can only turn PASS into WARN (ADR-009).
3. **Usage report** from the ledger → `evaluation/usage_report.md`.

## 9. Reproducibility and cost

- LLM responses are cached by request hash; a rerun with a warm cache reproduces `output.csv` byte for byte.
- The first full run is nondeterministic (model sampling); this is documented in the README.
- Measured: about $0.005 per request on Haiku 5.5 (about $0.06 on Sonnet 5.5 with the same dev accuracy). Prompt caching
  covers the stable system prompt and tool definitions.
- Concurrency: about 6–8 cases in parallel, with the SDK's built-in retries on 429.

## 10. Tech stack

Node.js 24 (ESM) · `@anthropic-ai/sdk` · built-in `node:sqlite` (no native build) · `zod` (plan schema) ·
`ffmpeg` (system, only to rebuild creative descriptions) · `node --test` for unit tests. Entry: `node code/main.js` → `output.csv`.
