// Describe every media asset referenced in ads.sqlite once and store it in cache/creatives/ (ADR-008).
// Usage: node --env-file-if-exists=.env scripts/build-creative-cache.js [--only path1,path2] [--concurrency 4]

import path from 'node:path';
import { appendFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { AnthropicModel, ResponseCache, UsageLedger, MODELS } from '../src/llm/index.js';
import { describeAsset } from '../src/creative/index.js';
import { mapLimit } from '../src/util/concurrency.js';
import { resolveDatasetDir } from '../src/repo/index.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const datasetDir = resolveDatasetDir(root);
const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);

const db = new DatabaseSync(path.join(datasetDir, 'ads.sqlite'), { readOnly: true });
let paths = db.prepare("SELECT DISTINCT media_path FROM ads WHERE media_path <> '' ORDER BY media_path").all().map((r) => r.media_path);
if (opt('--only')) paths = opt('--only').split(',');

const ledger = new UsageLedger();
const llm = new AnthropicModel({ ledger, cache: new ResponseCache(path.join(root, 'cache/llm')) });
const failures = [];

await mapLimit(paths, Number(opt('--concurrency', 4)), async (mediaPath) => {
  try {
    const r = await describeAsset({
      llm, datasetDir, mediaPath, model: MODELS.vision,
      cacheDir: path.join(root, 'cache/creatives'), workDir: path.join(root, '.work'),
    });
    console.log('✓', mediaPath, r.kind, r.frames ?? '');
  } catch (e) {
    failures.push({ mediaPath, error: e.message });
    console.log('✗', mediaPath, e.message);
  }
});

const summary = ledger.summary({ liveOnly: true });
mkdirSync(path.join(root, 'cache'), { recursive: true });
// Append-only history: every build run is kept so the usage report can count all creative-analysis spend.
appendFileSync(path.join(root, 'cache/creative-usage.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), assets: paths.length, failures, summary })}\n`);
console.log(JSON.stringify({ assets: paths.length, failures: failures.length, usage: summary }, null, 2));
process.exitCode = failures.length ? 1 : 0;
