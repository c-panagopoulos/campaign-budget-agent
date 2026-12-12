# code/ — working rules for coding agents

Read first: [docs/architecture.md](docs/architecture.md) and [docs/decisions.md](docs/decisions.md).

## Commands (run from `code/`; the dataset is read from `../dataset` or `DATASET_DIR`)
- Install: `npm install`
- Tests (no API key, fake model): `npm test`
- Full run → `../output.csv`: `node --env-file-if-exists=.env main.js`
- Sample run + field-level score: `node --env-file-if-exists=.env main.js --samples --run-id NAME`, then
  `node evaluation/sample-eval.js evaluation/runs/NAME/sample_output.csv --split dev|holdout|all`
- Verdicts per case: `node evaluation/main.js --run traces/<run_id> [--judge traces/<run_id>/judge.json]`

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
