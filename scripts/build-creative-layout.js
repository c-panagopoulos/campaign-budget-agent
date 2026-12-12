// Measure the spatial layout of every image (and carousel card) referenced in ads.sqlite once; store it in
// creatives/layout/ (ADR-017). Usage: node --env-file-if-exists=.env scripts/build-creative-layout.js [--only p1,p2] [--concurrency 4]

import path from 'node:path';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { AnthropicModel, ResponseCache, UsageLedger, MODELS } from '../src/llm/index.js';
import { measureLayout } from '../src/creative/layout.js';
import { mapLimit } from '../src/util/concurrency.js';
import { resolveDatasetDir } from '../src/repo/index.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const datasetDir = resolveDatasetDir(root);
const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);

const db = new DatabaseSync(path.join(datasetDir, 'ads.sqlite'), { readOnly: true });
const media = db.prepare("SELECT DISTINCT media_path FROM ads WHERE media_path <> ''").all().map((r) => r.media_path);
let images = [...new Set(media.flatMap((m) => m.split('\n').map((p) => p.trim()).filter((p) => p && !p.endsWith('.mp4'))))].sort();
if (opt('--only')) images = opt('--only').split(',');

const ledger = new UsageLedger();
const llm = new AnthropicModel({ ledger, cache: new ResponseCache(path.join(root, 'cache/llm')) });
const failures = [];
await mapLimit(images, Number(opt('--concurrency', 4)), async (imagePath) => {
  try {
    const r = await measureLayout({ llm, datasetDir, imagePath, model: MODELS.vision, layoutDir: path.join(root, 'creatives/layout'), workDir: path.join(root, '.work') });
    console.log('✓', imagePath, `${r.text_blocks.length} text blocks, ${r.elements.length} elements`);
  } catch (e) {
    failures.push({ imagePath, error: e.message });
    console.log('✗', imagePath, e.message);
  }
});
const summary = ledger.summary({ liveOnly: true });
appendFileSync(path.join(root, 'creatives/usage.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), purpose: 'layout', assets: images.length, failures, summary })}\n`);
console.log(JSON.stringify({ images: images.length, failures: failures.length, usage: summary }, null, 2));
process.exitCode = failures.length ? 1 : 0;
