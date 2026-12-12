// Data repository: the ONLY module that reads the dataset (ADR-004).
//
// Every read that a case can see goes through CaseView, which applies the `as_of` cutoff:
//   - reports/tests/segments:  reported_on  <= as_of
//   - ad limits:               effective_on <= as_of AND reported_on <= as_of
//   - deliveries:              delivery_date <= as_of
// Dates are ISO strings (YYYY-MM-DD), so string comparison is date comparison.
// Records outside the case (other cases' scopes) are not reachable from a CaseView (ADR-013 poka-yoke).

import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'csv-parse/sync';

const DB_NAMES = [
  'ads', 'case_scopes', 'delivery_report', 'outcome_reports', 'secondary_reports',
  'ad_limits', 'ab_tests', 'video_segment_metrics',
];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function assertIsoDate(value, label) {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) {
    throw new Error(`${label} must be an ISO date (YYYY-MM-DD), got ${JSON.stringify(value)}`);
  }
}

const numOrNull = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

/** Normalise one marketing_requests.csv row into typed fields. Free text stays untouched. */
export function normaliseRequest(row) {
  return {
    case_id: row.case_id,
    campaign_id: row.campaign_id,
    question: row.question,
    as_of: row.as_of,
    decision_deadline: row.decision_deadline || null,
    budget_usd: numOrNull(row.budget_usd),
    objective: row.objective,
    success_event: row.success_event,
    outcome_value_usd: numOrNull(row.outcome_value_usd),
    incentive_cost_usd: numOrNull(row.incentive_cost_usd),
    secondary_metric: row.secondary_metric,
    secondary_operator: row.secondary_operator,
    secondary_limit_pct: numOrNull(row.secondary_limit_pct),
  };
}

/**
 * Where the kickoff inputs live: --dataset <dir>, else DATASET_DIR, else ../dataset beside this code folder
 * (the challenge checkout layout).
 */
export function resolveDatasetDir(codeRoot, argv = process.argv) {
  const i = argv.indexOf('--dataset');
  if (i !== -1 && argv[i + 1]) return path.resolve(argv[i + 1]);
  if (process.env.DATASET_DIR) return path.resolve(process.env.DATASET_DIR);
  return path.join(codeRoot, '../dataset');
}

export function readCsv(file) {
  return parse(readFileSync(file, 'utf8'), { columns: true, skip_empty_lines: true, bom: true });
}

export class Dataset {
  /** @param {string} dir absolute or relative path to the dataset/ folder */
  constructor(dir) {
    if (!existsSync(dir)) throw new Error(`Dataset folder not found: ${dir}`);
    this.dir = path.resolve(dir);
    this.db = {};
    for (const name of DB_NAMES) {
      const file = path.join(this.dir, `${name}.sqlite`);
      if (!existsSync(file)) throw new Error(`Missing dataset file: ${file}`);
      this.db[name] = new DatabaseSync(file, { readOnly: true });
    }
    this.briefs = this.#loadBriefs();
    this.stmts = this.#prepare();
  }

  #loadBriefs() {
    const briefDir = path.join(this.dir, 'campaign_briefs');
    const byCampaign = new Map();
    for (const f of readdirSync(briefDir).filter((n) => n.endsWith('.md')).sort()) {
      const text = readFileSync(path.join(briefDir, f), 'utf8');
      // The brief's own metadata line: "**Campaign ID** `campaign_18`" (structured header, not request text).
      const m = text.match(/\*\*Campaign ID\*\*\s*`(campaign_\d+)`/);
      if (!m) throw new Error(`Brief without a Campaign ID line: ${f}`);
      if (byCampaign.has(m[1])) throw new Error(`Two briefs for ${m[1]}`);
      byCampaign.set(m[1], { campaign_id: m[1], file: `campaign_briefs/${f}`, text });
    }
    return byCampaign;
  }

  #prepare() {
    const p = (db, sql) => this.db[db].prepare(sql);
    return {
      scopesByCase: p('case_scopes', 'SELECT * FROM case_scopes WHERE case_id = ? ORDER BY scope_id'),
      scopeById: p('case_scopes', 'SELECT * FROM case_scopes WHERE scope_id = ?'),
      deliveriesByScope: p('delivery_report',
        'SELECT * FROM delivery_report WHERE scope_id = ? AND delivery_date <= ? ORDER BY delivery_date, delivery_id'),
      deliveriesByAd: p('delivery_report',
        'SELECT * FROM delivery_report WHERE ad_id = ? AND delivery_date <= ? ORDER BY delivery_date, delivery_id'),
      deliveryById: p('delivery_report', 'SELECT * FROM delivery_report WHERE delivery_id = ?'),
      outcomesByDelivery: p('outcome_reports',
        'SELECT * FROM outcome_reports WHERE delivery_id = ? AND reported_on <= ? ORDER BY event, reported_on, report_id'),
      secondaryByDelivery: p('secondary_reports',
        'SELECT * FROM secondary_reports WHERE delivery_id = ? AND reported_on <= ? ORDER BY metric, reported_on, report_id'),
      limitsByScope: p('ad_limits',
        'SELECT * FROM ad_limits WHERE scope_id = ? AND effective_on <= ? AND reported_on <= ? ORDER BY ad_id, effective_on, reported_on, limit_id'),
      futureLimitsByScope: p('ad_limits',
        'SELECT * FROM ad_limits WHERE scope_id = ? AND NOT (effective_on <= ? AND reported_on <= ?) ORDER BY ad_id, effective_on'),
      abByDelivery: p('ab_tests', 'SELECT * FROM ab_tests WHERE delivery_id = ?'),
      abByComparison: p('ab_tests', 'SELECT * FROM ab_tests WHERE comparison_id = ? ORDER BY arm_id, delivery_id'),
      segmentsByDelivery: p('video_segment_metrics',
        'SELECT * FROM video_segment_metrics WHERE delivery_id = ? AND reported_on <= ? ORDER BY segment_start_ms'),
      adsByCampaign: p('ads', 'SELECT * FROM ads WHERE campaign_id = ? ORDER BY ad_source, ad_id'),
      adById: p('ads', 'SELECT * FROM ads WHERE ad_id = ?'),
    };
  }

  /** Open a cutoff-enforcing view for one request. */
  view(request) {
    return new CaseView(this, request);
  }

  close() {
    for (const db of Object.values(this.db)) db.close();
  }
}

/** Plain objects (node:sqlite returns null-prototype rows). */
const plain = (row) => (row ? { ...row } : row);
const plainAll = (rows) => rows.map(plain);

export class CaseView {
  constructor(dataset, request) {
    assertIsoDate(request.as_of, `as_of of ${request.case_id}`);
    this.ds = dataset;
    this.s = dataset.stmts;
    this.request = request;
    this.asOf = request.as_of;
    this._scopes = plainAll(this.s.scopesByCase.all(request.case_id));
    this._scopeIds = new Set(this._scopes.map((x) => x.scope_id));
    this._ads = plainAll(this.s.adsByCampaign.all(request.campaign_id));
    this._adIds = new Set(this._ads.map((a) => a.ad_id));
  }

  // ---------- membership checks (poka-yoke) ----------
  hasScope(scopeId) { return this._scopeIds.has(scopeId); }
  hasAd(adId) { return this._adIds.has(adId); }

  // ---------- request-level ----------
  brief() {
    return this.ds.briefs.get(this.request.campaign_id) ?? null;
  }

  scopes() { return this._scopes.map((s) => ({ ...s })); }

  scope(scopeId) {
    if (!this.hasScope(scopeId)) return null;
    return this._scopes.find((s) => s.scope_id === scopeId);
  }

  ads() { return this._ads.map((a) => ({ ...a })); }

  ad(adId) {
    if (!this.hasAd(adId)) return null;
    return this._ads.find((a) => a.ad_id === adId);
  }

  // ---------- deliveries & reports ----------
  /** Visible deliveries in one of this case's scopes. */
  deliveries(scopeId) {
    if (!this.hasScope(scopeId)) return [];
    return plainAll(this.s.deliveriesByScope.all(scopeId, this.asOf));
  }

  /** Every visible delivery of a campaign/peer ad, in any scope (used for peer benchmarks). */
  deliveriesOfAd(adId) {
    if (!this.hasAd(adId)) return [];
    return plainAll(this.s.deliveriesByAd.all(adId, this.asOf));
  }

  /** Delivery by id, only if it belongs to this case's scopes or to one of its campaign's ads. */
  delivery(deliveryId) {
    const d = plain(this.s.deliveryById.get(deliveryId));
    if (!d || d.delivery_date > this.asOf) return null;
    if (!this.hasScope(d.scope_id) && !this.hasAd(d.ad_id)) return null;
    return d;
  }

  /** Scope row for a delivery's scope (case scope or a peer/benchmark scope with no case). */
  scopeOfDelivery(delivery) {
    if (this.hasScope(delivery.scope_id)) return this.scope(delivery.scope_id);
    const s = plain(this.s.scopeById.get(delivery.scope_id));
    return s && s.case_id === null ? s : null; // never expose another case's scope
  }

  /** All visible outcome snapshots of a delivery (every event). */
  outcomeReports(deliveryId) {
    if (!this.delivery(deliveryId)) return [];
    return plainAll(this.s.outcomesByDelivery.all(deliveryId, this.asOf));
  }

  /** All visible secondary snapshots of a delivery. */
  secondaryReports(deliveryId) {
    if (!this.delivery(deliveryId)) return [];
    return plainAll(this.s.secondaryByDelivery.all(deliveryId, this.asOf));
  }

  videoSegments(deliveryId) {
    if (!this.delivery(deliveryId)) return [];
    return plainAll(this.s.segmentsByDelivery.all(deliveryId, this.asOf));
  }

  /** Ad limits in effect at as_of for one of this case's scopes. */
  adLimits(scopeId) {
    if (!this.hasScope(scopeId)) return [];
    return plainAll(this.s.limitsByScope.all(scopeId, this.asOf, this.asOf));
  }

  /** Limits announced/effective after the cutoff: NOT usable, but useful to explain the plan. Never applied. */
  futureAdLimits(scopeId) {
    if (!this.hasScope(scopeId)) return [];
    return plainAll(this.s.futureLimitsByScope.all(scopeId, this.asOf, this.asOf)).map((l) => ({
      limit_id: l.limit_id, ad_id: l.ad_id, effective_on: l.effective_on, reported_on: l.reported_on,
    }));
  }

  /** Completed A/B comparisons visible at as_of that involve any of this case's deliveries. */
  abComparisons() {
    const ids = new Set();
    for (const scopeId of this._scopeIds) {
      for (const d of this.deliveries(scopeId)) {
        for (const row of this.s.abByDelivery.all(d.delivery_id)) ids.add(row.comparison_id);
      }
    }
    const out = [];
    for (const id of [...ids].sort()) {
      const rows = plainAll(this.s.abByComparison.all(id));
      if (rows.every((r) => r.reported_on <= this.asOf)) out.push({ comparison_id: id, rows });
    }
    return out;
  }

  /** Comparisons involving this case that are reported only after the cutoff (exist, but are not usable yet). */
  pendingAbComparisons() {
    const ids = new Set();
    for (const scopeId of this._scopeIds) {
      for (const d of this.deliveries(scopeId)) {
        for (const row of this.s.abByDelivery.all(d.delivery_id)) {
          if (row.reported_on > this.asOf) ids.add(`${row.comparison_id}|${row.reported_on}`);
        }
      }
    }
    return [...ids].sort().map((k) => {
      const [comparison_id, reported_on] = k.split('|');
      return { comparison_id, reported_on };
    });
  }
}
