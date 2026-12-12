// LLM adapter (ADR-012): one place that talks to the model provider.
//
//  - AnthropicModel: real calls through @anthropic-ai/sdk (SDK retries 429/5xx itself).
//  - ScriptedModel:  fake model for tests; throws when its script runs out, so extra turns fail loudly.
//  - ResponseCache:  responses stored on disk by request hash → a rerun with a warm cache is reproducible and free.
//  - UsageLedger:    model calls and input/output/cache tokens per model and purpose, with estimated cost.
//    "No usage reported" is recorded as unknown, never as zero.

import Anthropic from '@anthropic-ai/sdk';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import path from 'node:path';

// USD per 1M tokens (Anthropic first-party list prices, Nov 2026). Cache write = 1.25x input, cache read = 0.1x input
// unless the model lists its own cache-read price.
export const PRICING = {
  'claude-sonnet-5-5': { input: 2.0, output: 10.0, cacheRead: 0.10, cacheWrite: 2.5 },
  'claude-haiku-5-5': { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125 },
  'claude-opus-5-5': { input: 4.0, output: 20.0, cacheRead: 0.20, cacheWrite: 5.0 },
};

export const MODELS = {
  agent: process.env.AGENT_MODEL || 'claude-haiku-5-5', // ADR-001 (revised): same dev accuracy as Sonnet at ~1/11 the cost
  vision: process.env.VISION_MODEL || 'claude-sonnet-5-5',
  judge: process.env.JUDGE_MODEL || 'claude-sonnet-5-5', // a different, stronger model than the agent
};

/** Stable JSON (sorted keys) so the same request always hashes the same way. */
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined && typeof value[k] !== 'function')
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export class UsageLedger {
  constructor() { this.entries = []; }

  record({ model, purpose, usage, cached = false, caseId = null }) {
    this.entries.push({
      model, purpose, cached, case_id: caseId,
      input_tokens: usage?.input_tokens ?? null,
      output_tokens: usage?.output_tokens ?? null,
      cache_creation_input_tokens: usage?.cache_creation_input_tokens ?? 0,
      cache_read_input_tokens: usage?.cache_read_input_tokens ?? 0,
      thinking_tokens: usage?.output_tokens_details?.thinking_tokens ?? null,
    });
  }

  static cost(e) {
    const p = PRICING[e.model];
    if (!p || e.input_tokens === null || e.output_tokens === null) return null;
    return (e.input_tokens * p.input + e.output_tokens * p.output
      + e.cache_creation_input_tokens * p.cacheWrite + e.cache_read_input_tokens * p.cacheRead) / 1e6;
  }

  /** Totals per model (and overall). `live` excludes responses replayed from the disk cache. */
  summary({ liveOnly = false } = {}) {
    const by = {};
    for (const e of this.entries) {
      if (liveOnly && e.cached) continue;
      const k = e.model;
      by[k] ??= { model: k, calls: 0, cached_calls: 0, input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0, cost_usd: 0, purposes: {} };
      const t = by[k];
      t.calls += 1;
      if (e.cached) t.cached_calls += 1;
      t.purposes[e.purpose] = (t.purposes[e.purpose] ?? 0) + 1;
      if (e.input_tokens === null) { t.unknown_usage_calls += 1; continue; }
      t.input_tokens += e.input_tokens; t.output_tokens += e.output_tokens;
      t.cache_creation_input_tokens += e.cache_creation_input_tokens; t.cache_read_input_tokens += e.cache_read_input_tokens;
      t.thinking_tokens += e.thinking_tokens ?? 0;
      t.cost_usd += UsageLedger.cost(e) ?? 0;
    }
    return Object.values(by);
  }

  toJSON() { return this.entries; }
}

export class ResponseCache {
  constructor(dir) { this.dir = dir; mkdirSync(dir, { recursive: true }); }
  key(request) { return createHash('sha256').update(stableStringify(request)).digest('hex'); }
  file(key) { return path.join(this.dir, key.slice(0, 2), `${key}.json`); }
  get(key) {
    const f = this.file(key);
    if (!existsSync(f)) return null;
    try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } // a corrupt entry is a miss: call again
  }
  set(key, value) {
    const f = this.file(key);
    mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, f); // atomic: a crash never leaves a half-written cache entry
  }
}

/** Real model. `request` is a Messages API body (model, system, messages, tools, ...). */
export class AnthropicModel {
  constructor({ ledger, cache = null, client = null, timeoutMs = 300_000 } = {}) {
    this.client = client ?? new Anthropic({ maxRetries: 4, timeout: timeoutMs });
    this.ledger = ledger;
    this.cache = cache;
  }

  async create(request, { purpose, caseId = null, signal } = {}) {
    const key = this.cache?.key(request);
    const hit = key ? this.cache.get(key) : null;
    if (hit) {
      this.ledger?.record({ model: request.model, purpose, usage: hit.usage, cached: true, caseId });
      return hit;
    }
    const response = await this.client.messages.create(request, { signal });
    const plain = JSON.parse(JSON.stringify(response));
    this.ledger?.record({ model: request.model, purpose, usage: plain.usage, caseId });
    if (key && plain.stop_reason !== 'refusal') this.cache.set(key, plain);
    return plain;
  }
}

/** Fake model for tests: returns scripted responses in order. */
export class ScriptedModel {
  constructor(responses, { ledger = null } = {}) {
    this.responses = [...responses];
    this.requests = [];
    this.ledger = ledger;
  }

  async create(request, { purpose = 'test', caseId = null } = {}) {
    this.requests.push(structuredClone(request));
    if (!this.responses.length) throw new Error('Scripted model exhausted');
    const next = this.responses.shift();
    const response = typeof next === 'function' ? next(request) : next;
    if (response instanceof Error) throw response;
    this.ledger?.record({ model: request.model, purpose, usage: response.usage ?? null, caseId });
    return structuredClone(response);
  }
}

/** Helpers to build scripted responses. */
export const fake = {
  toolUse: (calls, usage = { input_tokens: 10, output_tokens: 5 }) => ({
    stop_reason: 'tool_use', usage,
    content: calls.map(([name, input], i) => ({ type: 'tool_use', id: `toolu_${name}_${i}_${Math.random().toString(36).slice(2, 8)}`, name, input })),
  }),
  text: (text, usage = { input_tokens: 10, output_tokens: 5 }) => ({ stop_reason: 'end_turn', usage, content: [{ type: 'text', text }] }),
};
