# Decision log (ADR)

Each entry: decision, why, and the alternatives rejected. Status: Proposed → Accepted by the owner.

## ADR-001 · Provider: Anthropic Claude Sonnet 5.5, paid API — Accepted
**Why:** One model covers text, tool use and vision. A full run costs tens of dollars. Free tiers (e.g. Groq) have
daily token caps far below what a 500-request agent run needs, and Groq has no video-capable vision.
**Rejected:** a free tier with a backup mode (this hit its quota in Oct 2026); Opus 5.5 (2× the cost; to be compared only if
the evals show a gap). Haiku 5.5 is kept as a **comparison model** on the 37 samples.

## ADR-002 · Language: Node.js 24 — Accepted
**Why:** The owner is a PERN developer and must explain the code in the interview.

## ADR-003 · Hybrid workflow: deterministic evidence + LLM agent with tools — Proposed
**Why:** The challenge requires tools for retrieval and inspection, and it penalises a purely deterministic/regex
solution. Arithmetic must still be exact. So the code computes and the model decides and explains.
**Rejected:** (a) pure code optimiser: it cannot read question-specific constraints and is penalised; (b) the LLM
does everything, including the math: arithmetic errors and constraint violations.

## ADR-004 · Single `as_of` choke point in the data repository — Proposed
**Why:** Revised reports after the cutoff exist (e.g. `secondary-report_05` on 06-08 vs. `as_of` 06-05). Filtering in
one place makes leakage impossible instead of "hopefully avoided".

## ADR-005 · Verifier blocks or repairs; it never only logs — Proposed
**Why:** Oct 2026 judge feedback. Violations go back to the agent for up to 2 repair turns, then a deterministic repair
removes violating allocations (money → unallocated). Every repair is flagged in the trace and in the evaluation.

## ADR-006 · Fail closed on pending or unavailable secondary evidence — Accepted
An ad whose secondary metric is pending or unavailable at `as_of` is not funded, even if its primary metric is
better. This matches sample case_01 (Seattle text pending → not funded).

## ADR-007 · Manual tool loop on the Messages API — Proposed
**Why:** We host the loop locally, need full per-case traces for the evaluator, and need a verifier inside the loop.
**Rejected:** Managed Agents (hosted sessions; harder to trace and run offline, extra runtime cost) and the SDK Tool Runner
(less control over the repair turns).

## ADR-008 · Creative analysis precomputed once per asset, then cached — Accepted
**Why:** About 90 media files are shared across 500 requests. Describing each once (with timestamps) is cheap and
reproducible. `inspect_creative` can still pull a specific frame on demand.

## ADR-009 · Evaluator: deterministic checks + small LLM judge for claim consistency — Proposed **[DECISION]**
**Why:** Constraints and metrics have exact answers (code checks). Whether the rationale and creative claims follow
from the evidence is a language judgement: an optional cheap judge (Haiku 5.5) scores only that part.

## ADR-010 · Local git on branch `solution`, one commit per step — Accepted
**Why:** The owner wants a rollback point for every change. `log.txt`, staged traces and generated submission files
stay out of version control (AGENTS.md), so a rollback never rewrites the append-only transcript. Nothing is pushed
to the upstream challenge repo.
