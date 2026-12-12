// Entry point: run the planning agent over a requests CSV and write output.csv, traces and usage.
//
//   node main.js                         → all 500 scored requests → ../output.csv
//   node main.js --samples               → the 37 sample requests → evaluation/runs/<run_id>/sample_output.csv
//   options: --cases case_1,case_2  --limit N  --concurrency 6  --effort medium  --run-id NAME  --out FILE
//
// Model: AGENT_MODEL env (default claude-sonnet-5-5). Credentials: ANTHROPIC_API_KEY (e.g. in code/.env).

import path from 'node:path';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Dataset, readCsv, normaliseRequest, resolveDatasetDir } from './src/repo/index.js';
import { AnthropicModel, ResponseCache, UsageLedger, MODELS } from './src/llm/index.js';
import { runAgent, Trace } from './src/agent/index.js';
import { AGENT_PROMPT_VERSION } from './src/agent/prompts.js';
import { planToRow, rowsToCsv, HEADER, emergencyRow } from './src/output/index.js';
import { mapLimit } from './src/util/concurrency.js';
import { failClosedPlan } from './src/verify/index.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const datasetDir = resolveDatasetDir(root);
const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const samples = args.includes('--samples');

const gitSha = (() => { try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root }).toString().trim(); } catch { return null; } })();
const runId = opt('--run-id', `${samples ? 'samples' : 'scored'}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
const requestsFile = path.join(datasetDir, samples ? 'sample_marketing_requests.csv' : 'marketing_requests.csv');
const runDir = path.join(root, samples ? 'evaluation/runs' : 'traces', runId);
const outFile = opt('--out', samples ? path.join(runDir, 'sample_output.csv') : path.join(root, '../output.csv'));
const model = MODELS.agent;
const effort = opt('--effort', process.env.AGENT_EFFORT || 'medium');

let requests = readCsv(requestsFile).map(normaliseRequest);
if (opt('--cases')) { const want = new Set(opt('--cases').split(',')); requests = requests.filter((r) => want.has(r.case_id)); }
if (opt('--limit')) requests = requests.slice(0, Number(opt('--limit')));

mkdirSync(path.join(runDir, 'cases'), { recursive: true });
const ds = new Dataset(datasetDir);
const ledger = new UsageLedger();
const llm = new AnthropicModel({ ledger, cache: new ResponseCache(process.env.LLM_CACHE_DIR ?? path.join(root, 'cache/llm')) });
const ctx = { creativeCacheDir: path.join(root, 'creatives') };
if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) console.warn('WARNING: no ANTHROPIC_API_KEY in the environment (see .env.example): only responses already in the cache can be replayed; other cases will fail closed.');

console.log(`run ${runId}: ${requests.length} requests, model ${model}, effort ${effort}, git ${gitSha}`);
const started = Date.now();
let done = 0;
const results = await mapLimit(requests, Number(opt('--concurrency', 6)), async (req) => {
  const trace = new Trace(runId, req.case_id);
  let view = null;
  let r;
  try {
    view = ds.view(req);
    r = await runAgent({ view, llm, model, effort, ctx, trace });
  } catch (e) { // a bug must never drop a case: fail closed and record it
    trace.add('harness_error', { error: String(e?.stack ?? e) });
    r = { plan: view ? failClosedPlan(view, 'internal error') : null, status: 'failed_closed:harness_error', repairs: [], verifier: [], steps: 0, toolCalls: 0, retrieved: [] };
  }
  let row;
  try {
    row = r.plan ? planToRow(view, r.plan) : emergencyRow(req, 'internal error');
  } catch (e) { // even writing the row failed: emit a contract-valid row with nothing funded
    trace.add('harness_error', { stage: 'output_row', error: String(e?.stack ?? e) });
    r.status = 'failed_closed:harness_error';
    row = emergencyRow(req, 'internal error');
  }
  trace.add('output_row', { row });
  writeFileSync(path.join(runDir, 'cases', `${req.case_id}.jsonl`), trace.toJSONL());
  done += 1;
  const cost = ledger.entries.filter((e) => e.case_id === req.case_id).reduce((s, e) => s + (UsageLedger.cost(e) ?? 0), 0);
  console.log(`[${done}/${requests.length}] ${req.case_id} ${r.status} steps=${r.steps} tools=${r.toolCalls} alloc=${row.allocations_json.length > 2 ? JSON.parse(row.allocations_json).map((a) => `${a.ad_variant_id}@${a.scope.scope_id}:$${a.allocation_usd}`).join(',') : '-'} unalloc=${row.unallocated_budget_usd} $${cost.toFixed(4)}`);
  return { case_id: req.case_id, row, status: r.status, steps: r.steps, tool_calls: r.toolCalls, repairs: r.repairs, retrieved: r.retrieved };
});

// ---- write output and self-check the contract ----
const csv = rowsToCsv(results.map((x) => x.row));
mkdirSync(path.dirname(outFile), { recursive: true });
writeFileSync(outFile, csv);
const back = readCsv(outFile);
const problems = [];
if (Object.keys(back[0] ?? {}).join(',') !== HEADER.join(',')) problems.push('header mismatch');
if (back.length !== requests.length) problems.push(`row count ${back.length} != ${requests.length}`);
const want = new Set(requests.map((r) => r.case_id));
for (const row of back) {
  if (!want.has(row.case_id)) problems.push(`unexpected ${row.case_id}`);
  for (const col of HEADER.filter((h) => h.endsWith('_json'))) {
    try { if (!Array.isArray(JSON.parse(row[col]))) problems.push(`${row.case_id} ${col} not an array`); } catch { problems.push(`${row.case_id} ${col} invalid JSON`); }
  }
}

const summary = {
  run_id: runId, git_sha: gitSha, model, effort, prompt_version: AGENT_PROMPT_VERSION, requests: requests.length,
  requests_file: path.relative(root, requestsFile), output_file: path.relative(root, outFile),
  started_at: new Date(started).toISOString(), duration_s: Math.round((Date.now() - started) / 1000),
  statuses: results.reduce((m, x) => ({ ...m, [x.status]: (m[x.status] ?? 0) + 1 }), {}),
  contract_problems: problems,
  usage: ledger.summary(), usage_live_only: ledger.summary({ liveOnly: true }),
  cases: results.map(({ row, ...rest }) => rest),
};
writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify(summary, null, 2));
writeFileSync(path.join(runDir, 'usage.jsonl'), ledger.entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
console.log(JSON.stringify({ out: outFile, statuses: summary.statuses, contract_problems: problems.length, usage: summary.usage_live_only }, null, 2));
ds.close();
const operational = results.filter((x) => /failed_closed:(model_error|harness_error)/.test(x.status));
if (operational.length) {
  console.error(`WARNING: ${operational.length} case(s) failed closed for operational reasons (API or harness error), e.g. ${operational.slice(0, 5).map((x) => x.case_id).join(', ')}. Their rows fund nothing. Check the traces and rerun.`);
}
process.exitCode = problems.length || operational.length ? 1 : 0;
