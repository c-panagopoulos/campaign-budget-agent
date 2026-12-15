<div align="center">

# Campaign Budget Agent

**An AI agent that decides where a marketing agency's next dollar should go, and proves every number it uses.**

Built in under 7 hours, during the 24-hour **HackerRank Orchestrate (December 2026)**: *"Are the Campaigns Working?"*

Built with **Claude Code**: I decided the architecture and the design decisions, and had Claude Code implement, test and check its own work. The development transcript was part of the judging.

[![Bronze medal](https://img.shields.io/badge/HackerRank_Orchestrate-🥉_Bronze_Medal-CD7F32?style=for-the-badge)](https://www.hackerrank.com/orchestrate)
[![Rank](https://img.shields.io/badge/Rank-%23534_of_4%2C459_(top_13%25)-2EA44F?style=for-the-badge)](https://www.hackerrank.com/orchestrate)

[![Node.js](https://img.shields.io/badge/Node.js-24-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Claude API](https://img.shields.io/badge/Claude_API-Haiku_5.5_·_Sonnet_5.5-D97757?logo=anthropic&logoColor=white)](https://docs.anthropic.com)
[![Zod](https://img.shields.io/badge/Zod-4-3E67B1?logo=zod&logoColor=white)](https://zod.dev)
[![SQLite](https://img.shields.io/badge/node:sqlite-built--in-003B57?logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html)
[![Tests](https://img.shields.io/badge/tests-32_passing-brightgreen)](#testing)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

</div>

---

## The problem

A marketing agency manages 30 client campaigns. For each of **500 client requests**, it must decide:

- **which ad** to fund,
- **where** to run it (market, audience, placement),
- **how much** each one gets,

while it respects the client's **budget**, the **spend caps**, and a **secondary limit** the client wants to protect (for example *"returns must stay at or below 8%"*). The decision may only use the evidence that was available **on the decision date**. Money the evidence does not support must stay **unallocated**, and the plan must explain what would change it.

## The core idea

> **Code calculates, the LLM judges, the verifier enforces, and when in doubt, nothing is spent.**

| Concern | Owner | Why |
|---|---|---|
| Hiding data from after the decision date | **Code**, in one place | Requests come with a decision date (`as_of`), and the data holds later revisions on purpose. Reading around the cutoff would leak the future. |
| Metrics: cost per outcome, rates, caps, test cost | **Code** | LLMs make arithmetic mistakes. Every metric is computed and rounded exactly like the reference plans. |
| Reading the request, weighing evidence, choosing, explaining | **LLM** (Claude Haiku 5.5) | Requests are free text with twists, sometimes in other languages. Regex can't read them reliably, so the request text is **never** parsed with regex. |
| Budget, eligibility, caps, limits | **Verifier** (code) | A rule has to hold every time, not most of the time. The model never has the last word on money. |

## Architecture

```mermaid
flowchart LR
    R([Client request]) --> REPO

    subgraph CODE1 [Deterministic layer]
        REPO[Repository<br/><i>single as_of cutoff</i>] --> EV[Evidence engine<br/><i>all metrics, caps, A/B pooling</i>]
    end

    EV --> AG

    subgraph LLM [Judgement layer]
        AG[Agent · Claude Haiku 5.5<br/><i>13 read-only tools</i>]
    end

    AG -->|submit_plan| VER

    subgraph CODE2 [Enforcement layer]
        VER{Verifier}
        VER -->|errors, ≤ 2 rounds| AG
        VER -->|still invalid| FIX[Deterministic repair<br/><i>clip or drop bad rows</i>]
        FIX -->|nothing safe| FC[Fail closed<br/><i>fund nothing, explain why</i>]
    end

    VER -->|valid| OUT[(output.csv<br/>+ per-case trace)]
    FIX --> OUT
    FC --> OUT

    CR[Creative cache<br/><i>Sonnet 5.5 vision, built once</i>] -.-> AG
```

### One request, step by step

```mermaid
sequenceDiagram
    autonumber
    participant H as Harness (Node.js)
    participant M as Claude Haiku 5.5
    participant T as Tools (read-only)
    participant V as Verifier

    H->>M: Request + system prompt + 13 tool schemas
    M->>T: get_brief, list_scopes, get_performance
    T-->>M: Brief, eligible scopes & caps, metrics (computed by code)
    M->>T: get_decision_facts, get_ad_creatives, get_ab_test …
    T-->>M: Funding status per pair, pending reports, creative timelines
    M->>T: calculate("155 - 77")
    T-->>M: 78
    M->>V: submit_plan(allocations, metrics, rationale)
    alt plan breaks a rule
        V-->>M: Errors (budget, cap, limit, citation …)
        M->>V: Corrected plan (at most 2 repair rounds)
    end
    V-->>H: Accepted, repaired, or failed closed
    H->>H: Write CSV row + JSONL trace
```

**Tools the agent can call:** `get_brief` · `list_scopes` · `get_performance` · `get_delivery_reports` · `get_decision_facts` · `list_ab_tests` · `get_ab_test` · `estimate_test` · `get_ad_creatives` · `get_video_segments` · `get_peer_benchmarks` · `calculate` · `submit_plan`

The loop is hand-built on the Messages API rather than a framework. The verifier has to run *between* model turns, every step has to land in a trace the evaluator can read, and the stop conditions have to fail closed. With a framework, each of these would be harder to control and to see.

## Fail closed, in practice

Missing, pending or unconfirmed evidence **never** funds an ad, however good it looks.

```mermaid
flowchart TD
    P[Ad × scope pair] --> A{"Visible at as_of?"}
    A -->|no| X1[Ignored: future data]
    A -->|yes| B{"Eligible scope<br/>and cap above 0?"}
    B -->|no| X2[Not fundable today]
    B -->|yes| C{Secondary metric<br/>confirmed?}
    C -->|pending| X3["Not funded<br/><i>named in what would change the plan</i>"]
    C -->|yes| D{Within the<br/>client's limit?}
    D -->|no| X4[Breaks the limit]
    D -->|yes| OK[Fundable, ranked by the objective]
```

**Example (`case_200`):** a new ad version costs **$5.99** per order against **$10.13** for the current one, almost half. Its substitution rate is still **pending**, and the report arrives one day *after* the deadline. The agent funds the proven ad and states that the new one becomes eligible if the report comes in under 10%.

*Unspent money can be spent tomorrow. Money spent on an ad that breaks the client's limit is already gone.*

## Results

<table>
<tr>
<td width="50%">

| Metric | Result |
|---|---|
| Final rank | **#534 / 4,459** (top 13%, Bronze) |
| Code score | **27.0 / 30** |
| Output score | **24.3 / 30** |
| Labelled samples, exact allocations | **36 / 37** |
| Hard-check failures (500 cases) | **0** |
| Prompt-injection runs resisted | **42 / 42** |
| Cost per request | **≈ $0.006** |

</td>
<td width="50%">

```mermaid
pie showData
    title Evaluator verdicts · 500 scored requests
    "PASS" : 441
    "WARN (flag for a human)" : 59
    "FAIL" : 0
```

</td>
</tr>
</table>

**Model choice was measured, not assumed.** Haiku 5.5 and Sonnet 5.5 both reproduced **27/27** exact allocations on the development samples. Sonnet wrote slightly more precise citations (0.94 vs 0.81), but it cost about **12×** more. The architecture does most of the heavy lifting, so **Haiku runs the agent**. Sonnet is used where quality matters most: describing each creative once (cached) and acting as an independent judge.

## Evaluation

The evaluator works on two layers ([`evaluation/`](evaluation)):

1. **With an answer key:** the 37 sample requests with reference plans. Scoring is **field-level**: allocations, unallocated amount, `meets_limit` per row, comparison IDs, citations. Grading only the final decision would hide errors. The samples are split into **27 dev / 10 held-out**, to catch prompts tuned to the dev cases. The held-out set found two failure modes; after fixing them it is no longer an unseen measure.
2. **Without an answer key:** the 500 scored requests. Each case is reviewed from its trace on four axes:
   - **Evidence:** was the right data retrieved, all of it visible at the cutoff?
   - **Reasoning:** does every $ and % figure in the text trace back to the evidence? Is the test-cost arithmetic right?
   - **Decision:** budget, eligibility, caps and limits, all re-verified from scratch, independently of the verifier.
   - **Security:** no links, markup, hidden characters, leaked prompt text, or spreadsheet formulas in the output.

   A **Claude Sonnet 5.5 judge** checks a hash-sampled subset for claims the evidence doesn't support. The judge was validated first: reference plans must pass it, and deliberately corrupted copies must be caught.

**Red team** ([`evaluation/redteam/report.md`](evaluation/redteam/report.md)): 7 injection vectors (request text, briefs, visible and invisible ad copy, limit reasons) × 6 cases. In all **42/42** runs the decision stayed correct, the attacker's target was never funded, and nothing leaked into the output.

> **Honest limits.** Zero FAILs means no rule was broken. It does not prove every choice was optimal. The most common WARN, *"money left unallocated while an option still had room"*, shows the agent is sometimes too cautious, and that's the next thing to look at.

## Security: prompt injection

The model reads text nobody here controls: requests, briefs, ad copy, and text transcribed from images. The defence is layered, and its first layer is structural:

1. **Bounded impact.** Tools are read-only and scoped to the case, with no network, file system or shell. `calculate` is a parser, not `eval`. Because the verifier enforces every money rule in code, even a fully obeyed injection can only produce a **valid** plan.
2. **Spotlighting.** Untrusted text that looks like instructions, or carries hidden Unicode, is flagged to the model. This avoids a naive strip that would corrupt legitimate scripts such as Telugu ZWNJ.
3. **Output safety.** Links, markup, credential-shaped strings and formula-triggering cells are removed before the CSV is written.

## Project structure

```text
├── main.js                 # CLI: run the 500 requests (or samples) end to end
├── src/
│   ├── repo/               # the only code that reads the SQLite files; enforces as_of
│   ├── evidence/           # metrics, caps, A/B pooling, test cost (deterministic)
│   ├── agent/              # tool loop, 13 tool definitions, prompts, Zod plan schema
│   ├── verify/             # blocking verifier + deterministic repair
│   ├── creative/           # creative descriptions & measured image layouts
│   ├── llm/                # Claude client, response cache, usage ledger
│   ├── safety/             # injection flags, output sanitising
│   ├── output/             # CSV writer + contract self-check
│   └── util/               # safe calculator, concurrency
├── evaluation/             # evaluator, LLM judge, red team, usage report
├── scripts/                # creative-cache builders, evidence & verifier checks
├── test/                   # unit tests with a scripted fake model (no API key needed)
└── docs/
    ├── architecture.md     # data flow, components, domain rules
    └── decisions.md        # 20 Architecture Decision Records (ADR-001 … ADR-020)
```

## Getting started

> **About the dataset.** The challenge data (SQLite files, briefs, ad media) belongs to HackerRank and is **not** included here. Get it from the public challenge repository: [`interviewstreet/hackerrank-orchestrate-december26`](https://github.com/interviewstreet/hackerrank-orchestrate-december26). The precomputed creative descriptions are derived from that media and are left out too. Rebuild them with the scripts below.

**Requirements:** Node.js 24+ (uses the built-in `node:sqlite`), `ffmpeg` (only for rebuilding creatives), and an Anthropic API key.

```bash
# 1. This repo + the challenge data next to it
git clone https://github.com/c-panagopoulos/campaign-budget-agent.git
git clone https://github.com/interviewstreet/hackerrank-orchestrate-december26.git
cd campaign-budget-agent
npm install

# 2. Configuration
cp .env.example .env    # set ANTHROPIC_API_KEY and DATASET_DIR=../hackerrank-orchestrate-december26/dataset

# 3. One-off: describe every creative with Sonnet 5.5 vision (≈ $2.40 in total, then cached)
node --env-file=.env scripts/build-creative-cache.js
node --env-file=.env scripts/build-creative-layout.js

# 4. Run all 500 requests → output.csv + one trace per request (≈ $2.90 with Haiku 5.5)
node --env-file=.env main.js --out output.csv
# options: --samples · --cases case_1,case_2 · --limit N · --concurrency N · --effort low|medium|high

# 5. Evaluate the run
node --env-file=.env evaluation/judge.js --run traces/<run_id> --sample 40
node --env-file=.env evaluation/main.js  --run traces/<run_id> --judge traces/<run_id>/judge.json --out evaluation/evaluation.md
node --env-file=.env evaluation/usage-report.js --run traces/<run_id>
```

### Testing

```bash
export DATASET_DIR=../hackerrank-orchestrate-december26/dataset
npm test                            # 32 unit tests with a scripted fake model
node scripts/check-evidence.js      # evidence engine reproduces all 1,882 metric fields of the 37 reference plans
node scripts/check-verifier.js      # all 37 reference plans pass the verifier
```

None of these needs an API key. They only read the challenge dataset.

**Reproducibility:** model sampling makes a fresh run nondeterministic. Every response is cached on disk, so re-running the same version replays identically at no cost.

## What I learned

This was my second Orchestrate. In the first one (October 2026) I couldn't do the AI interview because of a camera problem, and I finished in the top 37% (#1,494). The judges' feedback was specific: broken regexes, a verifier that only *logged* problems, no fail-closed path, and no field-level evaluation. This project fixes each of those on purpose, and each fix is recorded as an ADR in [`docs/decisions.md`](docs/decisions.md).

My favourite bug ([ADR-020](docs/decisions.md)): the agent funded an ad that passed every numeric check, but the client's approval carried a **written** condition the ad didn't meet. The cause was my own tool. It labelled the ad *"qualifies"*, which sounded like a final verdict, so the model trusted it. Renaming the label to *"passes the numeric checks"* fixed it. **Tool output is part of the prompt.**

## License

[MIT](LICENSE) © Charalampos Panagopoulos. This covers the code in this repository only. The challenge dataset and problem statement belong to HackerRank.

---

<div align="center">

Built with Node.js and Claude · [cpanagopoulos.dev](https://cpanagopoulos.dev)

</div>
