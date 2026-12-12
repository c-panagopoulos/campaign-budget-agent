# Decision log (ADR)

Each entry: decision, why, and the alternatives rejected. Status: Proposed → Accepted by the owner.

## ADR-001 · Provider: Anthropic, paid API; agent model chosen by measurement — Accepted (revised)
**Why:** One model covers text, tool use and vision. A full run costs tens of dollars. Free tiers (e.g. Groq) have
daily token caps far below what a 500-request agent run needs, and Groq has no video-capable vision.
**Rejected:** a free tier with a backup mode (this hit its quota in Oct 2026); Opus 5.5 (2× the cost of Sonnet).

**Revision (measured on the 27 dev samples, prompt agent-v2):** both Sonnet 5.5 and Haiku 5.5 reproduced 27/27 exact gold
allocations and unallocated amounts. Sonnet: status/meets_limit agreement 26/27, citation precision 0.94, $0.058/case.
Haiku: 25/27, 0.81, $0.005/case. The decision accuracy comes mostly from the architecture (code computes, verifier
enforces), so the model mainly affects the prose. With a 20 EUR budget a Sonnet run of all 500 (~$29) does not fit.
**Decision:** Haiku 5.5 runs the agent; Sonnet 5.5 does the vision analysis (once, cached), the LLM judge (different,
stronger model than the agent), and remains the comparison model. We revisit this if the evals show Haiku is not enough.

## ADR-002 · Language: Node.js 24 — Accepted
**Why:** The owner is a PERN developer and must explain the code in the interview.

## ADR-003 · Hybrid workflow: deterministic evidence + LLM agent with tools — Accepted
**Why:** The challenge requires tools for retrieval and inspection, and it penalises a purely deterministic/regex
solution. Arithmetic must still be exact. So the code computes and the model decides and explains.
**Rejected:** (a) pure code optimiser: it cannot read question-specific constraints and is penalised; (b) the LLM
does everything, including the math: arithmetic errors and constraint violations; (c) code proposes a "best" allocation and
the LLM only adjusts it: in effect a deterministic solution with LLM decoration.
The code gives facts and constraints, never a ready answer; the agent chooses; the verifier enforces.

## ADR-004 · Single `as_of` choke point in the data repository — Accepted
**Why:** Revised reports after the cutoff exist (e.g. `secondary-report_05` on 06-08 vs. `as_of` 06-05). Filtering in
one place makes leakage impossible instead of "hopefully avoided".

## ADR-005 · Verifier blocks or repairs; it never only logs — Accepted
**Why:** Oct 2026 judge feedback. Violations go back to the agent for up to 2 repair turns, then a deterministic repair
removes violating allocations (money → unallocated). Every repair is flagged in the trace and in the evaluation.

## ADR-006 · Fail closed on pending or unavailable secondary evidence — Accepted
An ad whose secondary metric is pending or unavailable at `as_of` is not funded, even if its primary metric is
better. This matches sample case_01 (Seattle text pending → not funded).

## ADR-007 · Manual tool loop on the Messages API — Accepted
**Why:** We host the loop locally, need full per-case traces for the evaluator, and need a verifier inside the loop.
**Rejected:** Managed Agents (hosted sessions; harder to trace and run offline, extra runtime cost) and the SDK Tool Runner
(less control over the repair turns).

## ADR-008 · Creative analysis precomputed once per asset, then cached — Accepted
**Why:** About 90 media files are shared across 500 requests. Describing each once (with timestamps) is cheap and
reproducible. `inspect_creative` can still pull a specific frame on demand.

## ADR-009 · Evaluator: deterministic checks + small LLM judge for claim consistency — Accepted
**Why:** Constraints and metrics have exact answers (code checks). Whether the rationale and creative claims follow
from the evidence is a language judgement: an optional cheap judge (Haiku 5.5) scores only that part.
Judge findings can raise a case to **WARN**, never to FAIL: an LLM alone must not overturn a decision that passed the hard checks.
The judge is a different model from the agent, so it is not grading its own output.

## ADR-010 · Local git on branch `solution`, one commit per step — Accepted
**Why:** The owner wants a rollback point for every change. `log.txt`, staged traces and generated submission files
stay out of version control (AGENTS.md), so a rollback never rewrites the append-only transcript. Nothing is pushed
to the upstream challenge repo.

## ADR-011 · Requests are read by the LLM, never parsed with regex — Accepted
**Why:** Requests are free text with question-specific constraints (minimum outcomes, "book X first", test prices and fees).
They could in principle arrive in any language. Code never extracts meaning from the question text; the agent does,
and then records the constraints it applied in the plan so the verifier and the evaluator can check them.

## ADR-012 · Harness rules (from "AI agent harness from scratch") — Accepted
- Validate every `tool_use` block (name exists, input matches the schema) before running anything. An invalid call
  gets `tool_result` with `is_error: true` and **counts against the budget**.
- Tool errors are recoverable (returned to the model). Provider/model errors are terminal for the case: the case is
  marked failed and **fails closed** (the whole budget stays unallocated, with an explicit rationale). A failed case is never silently skipped.
- Stopping conditions: `maxSteps` (model turns), `maxToolCalls`, `maxRepairRounds = 2`, and a per-case timeout.
- The trace is append-only JSONL per case, with `runId`, `seq`, timestamp and duration. Observer errors never break a run.
- Usage accounting covers input, output, cache-write and cache-read tokens; "no usage reported" is unknown, not zero.
- Tests use a scripted fake model that throws when its script runs out, so no API key is needed for `npm test`.
- One schema source: Zod definitions generate both the tool `input_schema` and the runtime validator.

## ADR-013 · Tool design is prompt design (from "Building Effective Agents") — Accepted
**Why:** Anthropic reports spending more time on tools than on prompts. Tools take unambiguous IDs (`scope_id`, `ad_id`,
`comparison_id`), their descriptions state what they return, edge cases, and how they differ from similar tools, and results
carry the source IDs to cite. Poka-yoke: tools only accept IDs that belong to the current case, so the agent cannot
look at another case's evidence by mistake.

## ADR-014 · Evaluation design (from the evaluation handbook + Oct 2026 feedback) — Accepted
- **Field-level scoring** on the samples, never decision-only: allocations, unallocated amount, `meets_limit` per row,
  comparison status/IDs, feasibility fields, evidence-ref recall.
- **Failure-mode tags** per sample (e.g. `post_cutoff_leak`, `cap_violation`, `pending_funded`, `ineligible_scope`,
  `wrong_objective_math`, `test_cost_math`, `unsupported_credit`) so the scores show where the system fails.
- **Held-out split**: 27 dev / 10 held-out samples (fixed seed). Prompts are tuned on dev only; held-out is scored at milestones.
  With 37 cases every number is noisy; we report counts, not just percentages.
- **Trajectory, not just the destination**: the full-run verdicts read the traces (which tools, which evidence, was it used).
- **Judge sanity check**: gold plans should pass the judge, and deliberately corrupted copies (wrong number, credit to a
  non-isolated element) should be flagged. This measures the judge before we trust it.
- **Per-run results**: `evaluation/runs/<run_id>.json` with git SHA, model, prompt version, per-case scores and cost;
  compared with the previous run to catch regressions.

## ADR-015 · Context files for the coding agent (from "Managing context files") — Accepted
A small `code/AGENTS.md` lists the real commands, the definition of done (run the tests and evals and show their output),
and the non-obvious rules with their reasons. Details live in `docs/` and are referenced by path. Skipped for a 24h event:
sync scripts, context linting, CI.
