# code/ — working rules for coding agents

Read first: [docs/architecture.md](docs/architecture.md) and [docs/decisions.md](docs/decisions.md).

## Commands (run from the repository root)
- Install: `npm --prefix code install`
- Tests (no API key, fake model): `npm --prefix code test`
- Full run → `output.csv`: `node code/main.js`
- Sample evals: `node code/evaluation/main.js --samples`

## Definition of done
Run the tests (and the sample eval when agent behaviour changed) and show the output. Then commit on branch `solution`.

## Rules that are not obvious
- All data access goes through `src/repo/`, which applies the `as_of` cutoff. Never query SQLite elsewhere: reports
  revised after the cutoff exist, and reading them is a leak.
- Code never interprets the request text (no regex on `question`); the LLM does (ADR-011).
- Numbers shown in plans come from `src/evidence/`, not from the model.
- The verifier blocks or repairs; it never only logs (ADR-005). Missing or pending evidence never funds an ad (ADR-006).
- Never edit `output.csv` by hand; fix the code and rerun (SUBMISSION.md).
- API keys come from the environment or `ant auth login`; never write or print them.
