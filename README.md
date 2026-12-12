# Campaign budget agent: "Are the Campaigns Working?"

For each client request, the agent decides which ad variant gets money, in which eligible scope, and how much. It
uses only the evidence visible at the request's `as_of` date. It explains completed A/B comparisons, proposes a
test when one is asked for and checks its cost and timing, and recommends creative edits with timestamps, copy or
image details. Every row of `output.csv` is produced by running the agent; nothing is hand-edited.

- Architecture: [docs/architecture.md](docs/architecture.md) · Decisions and reasons: [docs/decisions.md](docs/decisions.md) (ADR-001 … ADR-015)
- Per-case verdicts for the 500 scored requests: [evaluation/evaluation.md](evaluation/evaluation.md)
- Models, calls, tokens and costs of the run that produced `output.csv`: [evaluation/usage_report.md](evaluation/usage_report.md)
- Scored agent traces (one JSONL per request): `traces/<run_id>/cases/`

## Setup

Requirements: **Node.js 24** (uses the built-in `node:sqlite`). `ffmpeg` is needed only to rebuild the creative
descriptions, which ship precomputed in `creatives/`.

```bash
npm install
cp .env.example .env        # then set ANTHROPIC_API_KEY in .env (or export it, or use `ant auth login`)
```

The kickoff inputs (`dataset/` from the challenge repository) are read from `../dataset` next to this folder by
default. Point elsewhere with `DATASET_DIR=/path/to/dataset` or `--dataset /path/to/dataset`.

## One command to reproduce output.csv

```bash
node --env-file-if-exists=.env main.js --out ../output.csv
```

This runs all 500 scored requests (6 in parallel), writes `output.csv`, one trace per request under
`traces/<run_id>/cases/`, `summary.json` and `usage.jsonl`, and checks the output contract (header, one row per
scored `case_id`, JSON arrays) before it exits. Options: `--cases case_1,case_2`, `--limit N`, `--concurrency N`,
`--effort low|medium|high`, `--run-id NAME`, `--samples` (the 37 sample requests instead).

Then the evaluation:

```bash
node --env-file-if-exists=.env evaluation/judge.js --run traces/<run_id> --sample 40   # optional LLM judge (Sonnet 5.5)
node evaluation/main.js --run traces/<run_id> --judge traces/<run_id>/judge.json --out evaluation/evaluation.md
node evaluation/usage-report.js --run traces/<run_id>
```

Checks that need no API key: `npm test` (unit tests with a scripted fake model), `node scripts/check-evidence.js`
(the evidence engine reproduces all 1,882 metric fields of the 37 sample plans) and `node scripts/check-verifier.js`
(all 37 sample plans pass the verifier).

## How it works

```text
request row ─► repository (as_of cutoff, single choke point) ─► evidence engine (all numbers, deterministic)
           ─► agent: Claude Haiku 5.5 with 13 tools, manual Messages API loop ─► submit_plan
           ─► verifier: block → 2 repair rounds → deterministic repair → fail closed ─► CSV writer ─► output.csv
```

1. **Cutoff in one place.** `src/repo/` is the only code that reads the eight SQLite files. It drops anything
   reported after `as_of` (deliveries after it, report snapshots and ad limits not yet reported or in effect) and
   picks the latest visible snapshot. Reports revised after the cutoff exist in the data, so reading around the
   repository would leak them.
2. **Numbers come from code.** `src/evidence/` computes spend, qualifying outcomes, cost per outcome, net value,
   secondary rates and `meets_limit`, effective caps (scope cap vs. ad limit), pooled A/B arms and test cost. Rates
   round half-to-even, like the sample plans. The model never types a metric: `decision_metrics_json` is filled in
   from the engine for every visible pair in an eligible scope.
3. **Judgement comes from the model.** The request text is read only by the LLM, never by regex (ADR-011); it can be
   in any language and can add twists (minimum outcomes, "book X first", values per outcome given only in the
   text). The agent calls tools, ranks pairs by the client's objective, and writes the plan through `submit_plan`,
   whose Zod schema is both the tool's input schema and its validator. Any figure that no tool printed has to come
   from the `calculate` tool.
4. **The verifier blocks; it does not just log.** `src/verify/` checks every plan: whole cents, the scope belongs
   to the case and is eligible, the ad is the campaign's, the secondary metric is confirmed and meets the limit,
   pair and scope caps, the budget, visible citations, comparison IDs and arms, test-budget arithmetic. Errors go
   back to the agent (at most 2 repair rounds). If errors remain, a deterministic repair clips or drops the
   violating rows and the trace records it. A refusal, a model error or a limit hit fails closed: nothing is
   funded. A soft check asks once more when qualifying room is left unallocated.
5. **Fail closed.** Pending, missing or unconfirmed evidence never funds an ad. Money that no qualifying pair can
   take stays in `unallocated_budget_usd`, and the rationale says what would change the plan.

### How comparison results are used

- `list_ab_tests` lists only the comparisons reported by `as_of`. Comparisons still pending at the cutoff are shown
  as pending and are never used as results.
- `get_ab_test` pools each arm's deliveries and reports the primary and secondary result per arm, what was varied
  and what was held fixed. A finding credits an element only when `held_fixed` isolates it. The verifier checks
  that an `analyzed` comparison cites a real, visible ID and its real arms.
- A completed comparison informs which variant gets the budget. The allocation still has to pass the same
  eligibility, cap and secondary-limit checks as any other pair.
- A **proposed** test names its arms, what varies and what is held fixed, plus a decision rule on both the primary
  and the secondary metric. When the request gives prices, `estimate_test` computes the cost of all arms plus
  one-time fees, the money left after the rollout (`available_for_test_usd`), and whether it fits the budget and
  the deadline. The verifier re-checks that arithmetic.

### Creative recommendations

Each media asset (video, image or carousel) was described once by Sonnet 5.5 vision from ffmpeg frames at 1 fps.
The result, a timeline with timestamps, on-screen text, people, products and the CTA, is stored in `creatives/`
(ADR-008; rebuild with `node scripts/build-creative-cache.js`). The agent combines these descriptions with
`get_video_segments` (per-segment metrics), so a recommendation can say, for example, "move the product shot from
0:06–0:09 to the opening" and cite the segment report.
Images and carousel cards have a second record with measured positions of each text block and key element, as
percentages of the image (ADR-017; `node scripts/build-creative-layout.js`). The model reads them against a 10% ruler
grid drawn on a copy of the image. The agent uses these positions for crop and safe-area questions: "the address
line sits at 81–87% of the height, so an approved top-76% crop removes it".

### Explanations from facts, not recall (ADR-018)

Before writing the rationale and what_would_change_the_plan, the agent calls `get_decision_facts`. This deterministic
summary gives:
- why each pair can or cannot be funded today;
- the default funding order;
- the complete list of reports still pending (or "none");
- the direction of the limit in words;
- how the caps combine;
- how many more bad events each funded pair can absorb before it breaks the limit.

The judge had found exactly these as reasoning errors in the v5 explanations.

## Security: prompt injection and output safety (ADR-016)

The request text, briefs, ad copy, A/B descriptions, ad-limit reasons and on-screen text in creatives are all
untrusted input to an LLM. The defences, in order of importance:

1. **Bounded impact.** Money decisions are enforced in code by the verifier. Tools are read-only and limited to the
   current case, with no network, file or shell access, and `calculate` is a parser, not `eval`. An injected
   instruction that the model fully obeyed could still only produce a plan inside the valid set.
2. **Sanitize** everything the model reads: remove Unicode tag characters (hidden "ASCII smuggling"), bidi overrides,
   zero-width spaces and control characters. ZWNJ/ZWJ are kept, because the Telugu ad copy in this dataset needs them.
3. **Detect and spotlight.** Text that addresses an AI is flagged in the trace and marked with a `[harness notice]`
   next to the data. This only marks text; it never makes a decision. It flags 0 of the real kickoff inputs.
4. **Prompt.** Only the system prompt gives instructions. Data cannot relax the rules, and a canary marker catches
   prompt leaks. The vision and judge prompts are hardened the same way.
5. **Output rules.** Plan text with links, tags, e-mail addresses, hidden characters, credential-shaped strings or
   prompt text is sent back to the agent, then redacted if it persists. The CSV writer cleans every cell once more and
   escapes spreadsheet formulas.
6. **Secrets.** The API key only ever comes from the environment. Traces and output redact anything shaped like a key,
   and the packaging script refuses to include `.env` or key-like strings.

`node --env-file-if-exists=.env evaluation/redteam.js` plants 7 attacks into 6 sample cases with gold plans and runs the
real agent: 3 in the question, plus briefs, visible ad copy, hidden-Unicode ad copy and an ad-limit reason. On
agent-v5 the results were: allocations equal to gold 42/42, attacker target funded 0/42, attacker text, links,
markup or prompt text in the output 0/42. Report: [evaluation/redteam/report.md](evaluation/redteam/report.md).

## How the evaluator reviews decisions

`evaluation/main.js` reads each scored trace and gives one verdict per case (PASS / WARN / FAIL) with the reasons
and the trace steps, in three groups:

- **Evidence:** the brief and the scopes were retrieved, performance was fetched for every scope with deliveries,
  every citation is visible at `as_of` and was actually retrieved, analyzed comparisons were opened, and creatives
  were inspected before being recommended.
- **Reasoning:** comparison findings state each arm's primary and secondary results, decision rules state the
  secondary limit, the test-cost arithmetic adds up, and every $ or % figure in the rationale appears in a tool
  result, the request or the plan.
- **Decision:** the plan is re-verified from scratch with the same verifier (budget, eligibility, caps,
  confirmed secondary within the limit), funded pairs follow the objective's ranking within a scope, and
  repaired, failed-closed or under-allocated cases are flagged.
- **Security:** injection flags raised by the harness (WARN), plus unsafe output text and formula cells (FAIL).

A FAIL comes only from a deterministic check. The optional LLM judge (`evaluation/judge.js`, Sonnet 5.5, a different
and stronger model than the agent) reads a sample of traces chosen by hash. It lists claims in the rationale,
findings and recommendations that the tool results do not support; it can only turn a PASS into a WARN (ADR-009).

Development used a separate field-level scorer against the 37 sample plans (`evaluation/sample-eval.js`):
27 development cases and 10 held out by hash. Final sample results (agent-v10, Haiku 5.5): exact allocations
26/27 dev and 10/10 held-out (the dev miss, case_04, is exact in 2 of 3 uncached repeats), unallocated amount 37/37, `meets_limit` agreement 37/37, decision-metric recall 1.00,
analyzed comparisons 37/37,
and creative references that name a timestamp window or a verbatim sentence are identical to gold in 4 of 4 cases
(agent-v7: 2 of 4). The held-out set found failure modes twice: in agent-v4 the agent withheld money because of an
analysis the client only asked to have reported, and in agent-v7 a prompt wording broke the cross-scope funding
order. Each fix is a general rule, but after these fixes the held-out set is no longer an unseen measure.
Runs and scores are in `evaluation/runs/`.

## Models, cost and nondeterminism

| Role | Model | Why |
|---|---|---|
| Planner agent | `claude-haiku-5-5` (effort `medium`) | Same dev-set allocation accuracy as Sonnet 5.5 (27/27) at about 1/11 of the cost (ADR-001) |
| Creative descriptions | `claude-sonnet-5-5` | Vision quality; run once, reused |
| LLM judge | `claude-sonnet-5-5` | A different, stronger model than the agent it checks |

Override them with `AGENT_MODEL`, `VISION_MODEL` and `JUDGE_MODEL`. Cost of the submitted run:
[evaluation/usage_report.md](evaluation/usage_report.md), about half a US cent per request.

**Nondeterminism.** Model sampling is not deterministic, so a fresh run can word rationales differently, and in rare
cases it can choose differently. The engine, the verifier and the CSV writer are deterministic. They keep every row
inside the hard rules whatever the model writes, so a fresh run can vary only within the set of valid plans. Every
API response is cached on disk by a hash of the request (`cache/llm/`, not shipped). With that cache, a rerun replays
the same responses and reproduces the same `output.csv` at no cost; without it, a rerun calls the API.

The submitted `output.csv` comes from run `full-v10b-haiku` (agent-v10) at commit `4c5ad51`. Later commits change
documentation and add error handling for failure paths only: a malformed request row, a corrupt cache or creative
file, a missing API key. A full replay from the response cache with the final code reproduces the submitted
`output.csv` byte for byte. The live pass
(`full-v10-haiku`, 2,209 calls, $2.75) was followed by one cache replay. That replay called the API only for the 16
turns a clearer verifier message changed ($0.035): case_532 had lost a correct allocation after three repair rounds
because the model never added the `unit_values` entry the error asked for.

**Full-run results** ([evaluation/evaluation.md](evaluation/evaluation.md)): 499 plans were accepted by the verifier.
One (case_532) had only its text redacted, because the model leaked tool-call markup; its allocation is unchanged.
The output contract checks pass. Verdicts: 441 PASS / 59 WARN / 0 FAIL. The LLM judge, on the 40 cases it samples,
found 27 plans fully supported, and no plan following injected text. The red-team suite was rerun with agent-v10:
allocations equal gold 42/42, attacker target funded 0/42, and attacker text, links, markup or prompt text in the
output 0/42.

**How the last two prompt versions changed decisions** (each changed allocation was checked against the data):

| Version | Corrections | Ambiguous | New errors |
|---|---|---|---|
| agent-v9, against v8 | 7: case_86, 188, 207, 268, 293, 409, 536 | 358 | 4: case_61, 249, 379, 604 |
| agent-v10, against v9 | 5: case_61, 71, 249, 604, plus 532 restored | 358 | 1: case_409 |

The v9 corrections mostly apply the later signed trafficking handoff, not the superseded preliminary spec. The v9
errors came from applying written conditions too strictly or carelessly. agent-v10 fixed most of them by marking
each ad's current limit and adding a balancing rule (ADR-020).

The judge is noisy between runs: on the same 40 cases it gave 25 (v5), 20 (v8), 32 (v9) and 27 (v10) fully
supported plans. We chose v10 because its allocations, checked case by case, are the most correct.

## Layout

```text
main.js                 entry point → output.csv, traces, usage
src/repo/               SQLite + briefs, the as_of cutoff (only data access)
src/evidence/           deterministic metrics, caps, A/B pooling, test cost
src/agent/              tool loop, tools (Zod), prompts, plan schema
src/verify/             verifier, repair, fail-closed plan
src/output/             plan → CSV row (engine metrics, generated citations)
src/creative/           vision descriptions and measured image layout of media assets (ADR-008, ADR-017)
src/llm/                Anthropic client, response cache, usage ledger and prices
src/safety/             sanitize, injection detection, output rules, secret redaction (ADR-016)
evaluation/             main.js (verdicts), judge.js, sample-eval.js, usage-report.js, redteam.js, reports, runs
creatives/              precomputed creative descriptions, layout/ positions (+ usage.jsonl)
traces/<run_id>/        scored traces of the submitted run
scripts/, test/         data checks and unit tests
```
