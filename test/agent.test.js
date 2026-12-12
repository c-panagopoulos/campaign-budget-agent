import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Dataset, readCsv, normaliseRequest, resolveDatasetDir } from '../src/repo/index.js';
import { ScriptedModel, fake } from '../src/llm/index.js';
import { runAgent, Trace } from '../src/agent/index.js';
import { planToRow } from '../src/output/index.js';
import { calculate } from '../src/util/calc.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DATASET = resolveDatasetDir(path.join(here, '..'));
const ds = new Dataset(DATASET);
const req = readCsv(path.join(DATASET, 'sample_marketing_requests.csv')).map(normaliseRequest).find((r) => r.case_id === 'case_01');
const ctx = { creativeCacheDir: path.join(here, '../creatives') };

const basePlan = (allocations) => ({
  allocations,
  decision_metric_pairs: [
    { ad_variant_id: 'ad_12', scope_id: 'scope_110' }, { ad_variant_id: 'ad_13', scope_id: 'scope_110' },
    { ad_variant_id: 'ad_13', scope_id: 'scope_29' }, { ad_variant_id: 'ad_12', scope_id: 'scope_29' },
  ],
  creative_recommendations: [],
  comparisons: [],
  evidence_refs: [{ source_id: 'case_01', detail: '$180 budget' }, { source_id: 'ad-limit_01', detail: 'Boston text capped at $55' }],
  applied_constraints: [],
  what_would_change_the_plan: 'Seattle text uninstalls settle on Jun 8.',
  rationale: 'Fund Boston text and Seattle video.',
});

test('agent loop: invalid plan is returned for repair, corrected plan is accepted', async () => {
  const model = new ScriptedModel([
    fake.toolUse([['get_brief', {}], ['list_scopes', {}]]),
    fake.toolUse([['get_performance', {}]]),
    // over the $55 ad limit and funds the video in Boston (fails the uninstall limit)
    fake.toolUse([['submit_plan', basePlan([
      { ad_variant_id: 'ad_12', scope_id: 'scope_110', allocation_usd: 70 },
      { ad_variant_id: 'ad_13', scope_id: 'scope_110', allocation_usd: 10 },
    ])]]),
    (request) => {
      const last = request.messages.at(-1).content[0];
      assert.equal(last.is_error, true);
      assert.match(last.content, /spend cap is \$55/);
      assert.match(last.content, /does not meet <= 10%/);
      return fake.toolUse([['submit_plan', basePlan([
        { ad_variant_id: 'ad_12', scope_id: 'scope_110', allocation_usd: 55 },
        { ad_variant_id: 'ad_13', scope_id: 'scope_29', allocation_usd: 110 },
      ])]]);
    },
  ]);
  const trace = new Trace('test', 'case_01');
  const r = await runAgent({ view: ds.view(req), llm: model, model: 'claude-sonnet-5-5', ctx, trace });
  assert.equal(r.status, 'accepted');
  const row = planToRow(ds.view(req), r.plan);
  assert.equal(row.unallocated_budget_usd, 15);
  const metrics = JSON.parse(row.decision_metrics_json);
  assert.equal(metrics.find((m) => m.ad_variant_id === 'ad_12' && m.scope.scope_id === 'scope_29').secondary.status, 'pending');
  const first = trace.events.find((e) => e.type === 'verifier');
  assert.equal(first.errors.length, 3); // ad limit, uninstall limit, and the $80 scope total over the $70 scope cap
  assert.ok(first.errors.some((x) => x.includes('scope scope_110 receives $80')));
});

test('agent loop: after the repair rounds the plan is repaired deterministically (fail closed)', async () => {
  const bad = basePlan([{ ad_variant_id: 'ad_13', scope_id: 'scope_110', allocation_usd: 70 }]);
  const model = new ScriptedModel([
    fake.toolUse([['submit_plan', bad]]), fake.toolUse([['submit_plan', bad]]), fake.toolUse([['submit_plan', bad]]),
  ]);
  const r = await runAgent({ view: ds.view(req), llm: model, model: 'm', ctx, trace: new Trace('t', 'case_01') });
  assert.equal(r.status, 'repaired');
  assert.deepEqual(r.plan.allocations, []);
  assert.match(r.repairs[0], /removed allocation ad_13\/scope_110/);
});

test('agent loop: provider error fails closed with the whole budget unallocated', async () => {
  const model = new ScriptedModel([new Error('overloaded')]);
  const r = await runAgent({ view: ds.view(req), llm: model, model: 'm', ctx, trace: new Trace('t', 'case_01') });
  assert.equal(r.status, 'failed_closed:model_error');
  assert.equal(planToRow(ds.view(req), r.plan).unallocated_budget_usd, 180);
});

test('agent loop: invalid tool arguments are returned as errors and counted', async () => {
  const model = new ScriptedModel([
    fake.toolUse([['get_performance', { scope_ids: 'scope_110' }]]),
    (request) => {
      assert.equal(request.messages.at(-1).content[0].is_error, true);
      return fake.toolUse([['submit_plan', basePlan([{ ad_variant_id: 'ad_12', scope_id: 'scope_110', allocation_usd: 55 }, { ad_variant_id: 'ad_13', scope_id: 'scope_29', allocation_usd: 110 }])]]);
    },
  ]);
  const r = await runAgent({ view: ds.view(req), llm: model, model: 'm', ctx, trace: new Trace('t', 'case_01') });
  assert.equal(r.toolCalls, 2);
  assert.equal(r.status, 'accepted');
});

test('calculate: exact arithmetic, functions, and rejects anything else', () => {
  assert.equal(calculate('floor(0.06 * 24)'), 1);
  assert.equal(calculate('(150 - 90) - 2*25'), 10);
  assert.equal(calculate('round2(73/8)'), 9.13);
  assert.throws(() => calculate('process.exit()'));
  assert.throws(() => calculate('1/0'));
});

test('agent loop: a turn cut off at max_tokens is retried once with a brevity note, then fails closed', async () => {
  const cut = { stop_reason: 'max_tokens', usage: { input_tokens: 10, output_tokens: 16000 }, content: [{ type: 'text', text: 'loop…' }] };
  const good = basePlan([{ ad_variant_id: 'ad_12', scope_id: 'scope_110', allocation_usd: 55 }, { ad_variant_id: 'ad_13', scope_id: 'scope_29', allocation_usd: 110 }]);
  const model = new ScriptedModel([fake.toolUse([['get_brief', {}]]), cut, fake.toolUse([['submit_plan', good]])]);
  const r = await runAgent({ view: ds.view(req), llm: model, model: 'm', ctx, trace: new Trace('t', 'case_01') });
  assert.equal(r.status, 'accepted');
  const retryMsgs = model.requests[2].messages;
  assert.equal(retryMsgs.length, model.requests[1].messages.length); // cut-off reply not appended
  assert.match(JSON.stringify(retryMsgs.at(-1).content), /cut off at the length limit/);

  const twice = new ScriptedModel([cut, cut]);
  const r2 = await runAgent({ view: ds.view(req), llm: twice, model: 'm', ctx, trace: new Trace('t', 'case_01') });
  assert.equal(r2.status, 'failed_closed:max_tokens');
});

test('error handling: corrupt cache entry is a miss, emergency row is contract-valid', async () => {
  const { ResponseCache } = await import('../src/llm/index.js');
  const { emergencyRow, HEADER } = await import('../src/output/index.js');
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
  const os = await import('node:os');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cache-'));
  const cache = new ResponseCache(dir);
  const k = cache.key({ a: 1 });
  mkdirSync(path.dirname(cache.file(k)), { recursive: true });
  writeFileSync(cache.file(k), '{"truncated":');
  assert.equal(cache.get(k), null);

  const row = emergencyRow({ case_id: 'case_x', budget_usd: 120 }, 'test');
  assert.deepEqual(Object.keys(row), HEADER);
  assert.equal(row.unallocated_budget_usd, 120);
  assert.equal(row.allocations_json, '[]');
  assert.ok(Array.isArray(JSON.parse(row.evidence_refs_json)));
});
