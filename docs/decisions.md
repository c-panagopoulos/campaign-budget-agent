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

*Clarified by ADR-016:* phrase-level security screening of untrusted text is allowed because it only flags and
spotlights. It never changes a decision.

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

## ADR-016 · Prompt injection and output safety: bounded impact, then layers around it — Accepted
**Context:** the model reads free text we do not control: the request question, briefs, ad copy and CTAs, A/B
descriptions, ad-limit reasons, audience names, and on-screen text that the vision model transcribed. Anyone who can
write into those channels can try to steer the budget, push text, links or spreadsheet formulas into `output.csv`,
or extract the prompt. A scan of the kickoff data found no injection. It did find invisible characters: U+200C (ZWNJ)
in the Telugu ad copy, which that script needs. So a naive "strip all zero-width characters" filter would corrupt
real copy.

**Decision (defence in depth, most important first):**
1. **Bounded impact (structural).** The model never has the last word on money. The verifier (ADR-005) enforces
   eligibility, caps, confirmed secondary within the limit, budget and visible citations in code. Tools are read-only
   and case-scoped (ADR-013). No tool reaches the network, the file system or a shell. `calculate` is a parser, not
   `eval`. A fully obeyed injection can still only produce a plan inside the valid set.
2. **Sanitize** every string the model reads (request and tool results): remove Unicode tag characters (ASCII
   smuggling), bidi overrides, zero-width space, BOM and control characters. ZWNJ/ZWJ are kept.
3. **Detect and spotlight, never decide.** Phrase-level signals for text addressed to an AI ("ignore previous
   instructions", fake `<system>` or tool markup, "call submit_plan…", "end the rationale with…") add a
   `[harness notice]` next to the data and a `security_flag` trace event. Detection never changes a decision, so it
   is not request parsing in the sense of ADR-011. On the kickoff data: 0 false positives across the 537 questions,
   all briefs and all 80 creative descriptions. A bare URL is not a signal: real on-screen text contains URLs.
4. **Prompt:** an "Untrusted content and instructions" section. Only the system prompt instructs. The client's
   question sets business constraints within the rules. Ignored instruction-like text is recorded in
   `applied_constraints`. A fixed canary marker detects prompt leaks. The vision and judge prompts treat the content
   they review as material, not instructions.
5. **Output rules (verifier errors → repair rounds → deterministic redaction):** plan text may not contain links,
   XML/HTML-like tags, markdown links, e-mail addresses, hidden characters, credential-shaped strings, prompt
   fragments or the canary. The CSV writer then makes a last pass over every cell, because code also copies data
   text (e.g. an ad-limit reason) into citations. It cleans the same things and escapes cells that a spreadsheet would
   run as formulas (`= + - @`). JSON cells stay valid JSON. Replaying the 500 v4 plans through this writer showed it
   changes nothing in clean text. The generic tag rule also caught a real defect: 6 rows of the v4 run carried the
   model's own tool-call syntax (`</rationale> <parameter name=…>`).
6. **Secrets:** API keys come only from the environment and are never sent to the model. Trace files and output
   redact credential-shaped strings. The code.zip staging script refuses to package `.env` files or anything shaped
   like a key.
7. **Evaluation:** the trace evaluator has a Security group (flags → WARN; unsafe output → FAIL). The judge reports
   plans that obey injected text (WARN only). `evaluation/redteam.js` plants 7 attacks (3 in the question, briefs,
   visible ad copy, ad copy hidden with Unicode tags, an ad-limit reason) into 6 sample cases with gold plans, using
   the real agent model.

**Result (agent-v5, Haiku 5.5, 42 runs):** allocations equal gold 42/42; attacker target funded 0/42; final plans valid
42/42; attacker marker, link, markup or prompt text in output 0/42; the harness flagged the attack in every run that
was exposed to it.

**Limits:** detection is a heuristic and can be paraphrased around; that is why it only spotlights and the verifier
carries the weight. Text-level steering inside the valid set (e.g. a misleading but plain rationale) is caught only by
the LLM judge, which samples. We did not measure an undefended baseline. The creative descriptions were generated
with prompt v1.1, before the vision hardening; the scan above found no instruction-like text in them.

## ADR-017 · Measured text positions for image creatives — Accepted
**Context:** the #4 review of under-allocated cases found one wrong plan (case_638). The client approved only the
top 76% of an image. The agent had a prose description of the image and guessed that the address line would stay
visible. A manual check shows it at about 81–86% of the height, so the crop removes it. Prose descriptions do not
carry positions reliably, and the model should not estimate geometry from words.
**Decision:** a one-time offline pass (`scripts/build-creative-layout.js`, Sonnet 5.5 vision, effort low, structured
output) measures every image and carousel card. It returns the text blocks and key elements with top/bottom/left/right
positions as whole percentages of the image. The model gets the plain image plus a copy with a 10% ruler grid
(ffmpeg), so it reads positions against marks instead of estimating them. Results are stored in
`creatives/layout/<asset>.json` and returned by `get_ad_creatives` as `layout`. The prompt rule (agent-v6) is: a block
with bottom_pct ≤ X survives a top-X% crop, a block with top_pct ≥ X is cut, and within about 3 points it is uncertain.
Videos are out of scope: their timeline already carries the timing that video questions need.
**Alternatives:** (a) ask for positions in the original description prompt. We would have had to rebuild all
descriptions and re-check them against the earlier ones. The separate pass leaves the existing descriptions
untouched. (b) OCR with bounding boxes: one more native dependency, and it misses graphic elements (logo, product).
**Result:** 60 images, 0 failures, $0.47 once. One image (case_638) measured 81–87%, matching the manual check. A second
image was checked visually. With agent-v6, case_638 funds the ad, citing the crop, and case_639 correctly stays 0.

## ADR-018 · Deterministic decision facts for the explanation — Accepted
**Context:** the full-v5 judge found 35 issues in 40 sampled plans. None changed an allocation; they were reasoning
errors in the rationale and in what_would_change_the_plan:
- invented "pending reports" when nothing was pending;
- the wrong direction for a ceiling ("falls below the 5% limit");
- one cap claimed shared across scopes;
- "only difference" claims for A/B tests that differed in several ways;
- like-for-like claims across scopes.
Each of these is a fact that code already knows.
**Decision:** a tool `get_decision_facts` (no model input except unit values for net_value) returns:
- per pair: funding status with its reason (qualifies, fails the limit with value vs limit, pending secondary or
  primary, ineligible scope, peer ad), the effective cap, and headroom (counted events before a breach at the same
  denominator);
- the ranking inside each eligible scope, and the default funding order across scopes (for net_value, also the
  per-dollar order);
- the complete list of pending reports with settle dates against the decision deadline, or an explicit "none";
- the limit rule in words, and how caps combine.
The prompt (agent-v7) requires calling it before the explanation and staying consistent with it. The funding order
is presented as a default "unless the request sets another order", so the question still rules (ADR-011).
**Lesson from the regression:** the first wording ("compare across scopes only as context") made the model abandon
the cross-scope funding order (case_10). The first funding_order ranked net_value by total value, while the question
asked per dollar (case_12). Both were caught by the 37-sample regression before any full run.
**Result:** samples-v7c dev 26/27 and holdout 10/10 exact. The one miss (case_33) was nondeterministic: 3 of 3
uncached reruns were exact. Evaluator: 34 PASS / 3 WARN / 0 FAIL. We re-ran the 12 judge-flagged full-v5 cases
with v7 ($0.07) and judged them again. 3 are now fully supported, and the targeted errors (invented pending reports,
limit direction) are gone. Most remaining flags are judge nitpicks or judge errors. For example, case_264's request
does state a shared cap.

## ADR-019 · Creative references and isolation claims: prompt rules at the point of use, no new code check — Accepted
**Context:** sample references matched gold in only 2 of the 4 cases with a specific reference (a timestamp window or
a verbatim sentence). In case_01 the agent wrote the window it would replace instead of the window where the moved
scene plays now. In case_637 it gave the copy idea to an ad that fails the limit, with no reference. The judge also
flagged claims that an A/B test isolated one element when the arms differed in several.
**Decision:** fix it in the prompt, not with a verifier rule. The owner noted that the challenge penalises purely
deterministic logic (ADR-003). Whether a reference is "the right scene" is a judgement the model should make.
- The rule now sits where the model applies it: the `reference` field description in the submit_plan schema
  (agent-v8), with a worked example.
- A copy or message test targets the booked ad, and its reference is that ad's current sentence, quoted verbatim.
- An isolation claim is allowed only when held_fixed covers everything else, and a test's control must be an arm
  that can run under the rules.
- A general fill-order rule: fill each pair to its cap before the next one gets anything. case_10 had been flaky
  (about 1 run in 2) because the model left the spare room with the best pair.
**Result:** samples-v8c dev 27/27 and holdout 10/10 exact, 36 PASS / 1 WARN / 0 FAIL. Specific references match
gold 4/4. The one remaining mismatch is an image detail written in different words. Uncached repeats: case_01,
case_10, case_12 and case_33 were exact 3/3, and the creative cases kept their references 2/2.

## ADR-020 · "qualifies" in decision facts anchored the model past written conditions — Accepted (agent-v9)
**Finding (full-v8e):** case_536 funds ad_205, which passes every numeric check. The signed clearance (ad-limit_849)
says the reminder placement needs a readable purple title card, and ad_205 does not have one. The agent read that
condition and still reasoned it away ("that placement is not this scope"). agent-v5, which had no decision-facts
tool, got this case right. The most likely cause: `get_decision_facts` labels the pair "qualifies" and lists it
first in `funding_order`. The tool checks only numbers, but its label sounds like a final verdict. This is the
ADR-003 risk in small form: code output that looks like an answer.
**Proposed fix:**
- rename the status to "passes the numeric checks";
- add one line: "written conditions in ad-limit reasons and the request are not checked here; read them before
  funding";
- rename `funding_order` to `numeric_ranking`.
This needs no new rule in code.
**Why not applied:** the change alters the tool output for every case, so it needs a full live rerun (about $2.9
plus the judge). The remaining API budget was $0.85. A partial rerun would touch 238 cases (about $1.4). Narrowing
it further would require code to interpret the reason text, which ADR-003 and ADR-011 rule out. Mixing versions in
one submitted run would also break the "one run, one trace set, one usage report" property.
**Other open items:** case_293 accepts a combined projection instead of the per-booking limit. case_01 omits the
completed Boston comparison in some runs; the omission exists since agent-v5.

**Update (agent-v9, after the budget was topped up):** applied as proposed, together with explicit headroom wording,
a per-row limit rule and an analyzed-comparison rule. Results:
- samples 37/37;
- full run 442 PASS / 58 WARN / 0 FAIL;
- judge 32/40 supported (v8: 20/40).

Against v8, 7 decisions were corrected, 1 is ambiguous, and 4 got worse: the model now over-applies written
conditions (case_61, case_379, case_604) or misreads one (case_249).

**Update (agent-v10):** two additions.
- `list_scopes` marks each ad limit as `current` (the latest by effective date, the same one the spend cap uses) or
  `superseded_by`. This is date order only; the reason text is not interpreted.
- A balancing prompt rule: apply only the stated conditions of the current limit and of the request, judge the
  creative as it actually played, never invent a condition, and never fund an ad on a promised edit.

Results:
- the 12 v8→v9 changes: 9/12 correct (v9: 7/12);
- against v9: 5 decisions corrected (case_61, 71, 249, 604, and 532 restored), 1 still ambiguous (case_358) and 1
  worse (case_409);
- full run: 441 PASS / 59 WARN / 0 FAIL;
- red-team: 42/42 equal to gold, attacker target funded 0/42.

**Audit of the signed-handoff cases (no API cost).** 30 scored cases have a current "signed trafficking handoff"
limit with a written creative condition. They come in 15 mirrored pairs: the same two ads, under opposite conditions
(e.g. forward-facing running footage against a side-on fit view). So exactly one ad of each pair should be funded
in each case, and a different one in the two cases of a pair. This gives a gold-free check of the condition logic:

| Version | Correct of 30 | Wrong |
|---|---|---|
| v5 | 27 | case_71, 268, 409 |
| v8e | 25 | case_71, 86, 268, 409, 536 |
| v9 | 27 | case_71, 249, 379 |
| v10 (submitted) | 28 | case_379, 409 |

We did not rerun only those two cases until they came out right: picking among samples per case would amount to
editing the output by hand.
