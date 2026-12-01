// Launch Signal: a token-launch radar model over one sealed DefiLlama snapshot.
//
// The question the board answers: if a protocol that still records no token launched one
// today, what would that token plausibly be worth, and how likely is a launch at all?
// Version 3 of the model fits its prices to the snapshot's own traded protocols and puts
// every candidate term through a two-test tournament before it may price a row:
//
//   fitted value   = exp(a + b x log TVL + the terms that survived), fitted by least
//                    squares on the snapshot's traded peers (the protocols that carry a
//                    market cap). Category offsets are a candidate term like any other:
//                    a category's median residual, shrunk toward zero by n / (n + 4),
//                    fitted only for categories with at least 4 peers.
//   the tournament = a term is kept only when it lowers the error on BOTH blind tests:
//                    a seeded repeated 80/20 held-out split and a leave-one-out pass over
//                    every peer. One candidate is a placebo, a seeded random column: a
//                    control that must fail both tests, printed failing in the table.
//   launch odds    = base rates measured from the snapshot itself, chosen by the same
//                    two-test tournament scored by Brier score: candidate bandings (by
//                    tokenless age, by TVL, by category, by chain count, by 7-day growth,
//                    and a placebo banding) are averaged when kept, or the global share
//                    is used when none earns its place.
//   implied value  = fitted value x launch odds: an expected value, stated whole dollars.
//   rank range     = a seeded bootstrap over the peer fit's residuals perturbs every
//                    row's fitted value and re-ranks the board 200 times; a row's range
//                    is the 5th to 95th percentile of its ranks. The odds are held fixed.
//
// Farm verdicts are netted per hour in version 3: a plan's expected share minus its cost,
// divided by the farmer's hours, set against a T-bill opportunity-cost line (the deployed
// capital's risk-free earnings over the plan's life, per hour). FARM clears the line three
// times over, THIN clears it, SKIP does not. Each row also prints the break-even community
// allocation at which it would turn FARM. The build ends with an integrity strip: census,
// coverage, rank, ordering, farm-step and re-derivation checks the code runs on its own
// board before anything is written. No protocol name is ever special-cased; the same
// functions score all rows.
//
// The board ranks every pre-token protocol that is not itself a wrapped, staked, bridged
// or versioned product of another protocol. The snapshot's watchlist is the floor: all of
// its slugs are always on the board. Protocols whose token already trades are never
// ranked; they are reported apart as the live comparison set the fit is measured on.

/** One protocol record: exactly the ten fields the sealed snapshot carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** The fit's stated method choices: how much evidence a category needs, and how the validation runs. */
export interface FitConfig {
  /** A category's offset is fitted only when at least this many traded peers carry it. */
  min_category_peers: number;
  /** A category offset is its median residual scaled by n / (n + offset_shrinkage). */
  offset_shrinkage: number;
  /** The held-out validation: this many seeded shuffles, each scored on the held-out share. */
  validation_repeats: number;
  validation_train_share: number;
  validation_seed: number;
  /** The odds tournament's own seeded splits, apart from the value tournament's. */
  odds_seed: number;
  /** The rank-range bootstrap: this many seeded re-rankings of the board. */
  bootstrap_repeats: number;
  bootstrap_seed: number;
}

export const FIT: FitConfig = {
  min_category_peers: 4,
  offset_shrinkage: 4,
  validation_repeats: 5,
  validation_train_share: 0.8,
  validation_seed: 20261123,
  odds_seed: 20261129,
  bootstrap_repeats: 200,
  bootstrap_seed: 20261129,
};

/**
 * The farm accounting's stated assumptions: not fitted, printed on the dashboard as the
 * radar's own bookkeeping. A launch is assumed to allocate drop_share of its value to the
 * community, spread over qualifying_wallets wallets; a plan earns a FARM verdict when a
 * wallet's expected share covers its cost farm_multiple times over.
 */
export interface FarmAccounting {
  drop_share: number;
  qualifying_wallets: number;
  farm_multiple: number;
  /** Swap and borrow fees over a plan's life, as a share of the capital it deploys. */
  fee_rate: number;
  /** The T-bill line: the risk-free annual rate the deployed capital is charged against. */
  tbill_annual: number;
}

export const FARM_ACCOUNTING: FarmAccounting = {
  drop_share: 0.05,
  qualifying_wallets: 20000,
  farm_multiple: 3,
  fee_rate: 0.005,
  tbill_annual: 0.043,
};

/** The model's version label, printed by the dashboard and quoted in the dossier. */
export const MODEL_VERSION = 'launch-signal-3';

/** How many already-trading protocols the dashboard's live comparison set carries. */
export const LIVE_ROWS = 30;

/** Why a snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** Whole days from `listedAt` to `asOf`, clamped at zero; null when either date is unusable. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** The middle value of an ascending list; the mean of the two middle values when it is even. */
function median(sorted: number[]): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** The snapshot out of a file's text, refused unless it carries the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** The bucket a protocol is fitted under when it has no named category. */
const NO_CATEGORY = 'Uncategorized';

const clampN = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** mulberry32: a tiny seeded PRNG, so the validation's shuffles are the same on every run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Ordinary least squares through the normal equations, solved by Gauss-Jordan elimination. */
function ols(xs: number[][], ys: number[]): number[] {
  const k = xs[0]!.length;
  const a = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const b = new Array<number>(k).fill(0);
  for (let i = 0; i < xs.length; i++) {
    for (let j = 0; j < k; j++) {
      b[j]! += xs[i]![j]! * ys[i]!;
      for (let l = 0; l < k; l++) a[j]![l]! += xs[i]![j]! * xs[i]![l]!;
    }
  }
  for (let j = 0; j < k; j++) a[j]![j]! += 1e-9;
  for (let c = 0; c < k; c++) {
    let piv = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(a[r]![c]!) > Math.abs(a[piv]![c]!)) piv = r;
    const ta = a[c]!; a[c] = a[piv]!; a[piv] = ta;
    const tb = b[c]!; b[c] = b[piv]!; b[piv] = tb;
    for (let r = 0; r < k; r++) {
      if (r === c) continue;
      const f = a[r]![c]! / a[c]![c]!;
      for (let l = c; l < k; l++) a[r]![l]! -= f * a[c]![l]!;
      b[r]! -= f * b[c]!;
    }
  }
  return a.map((row, j) => b[j]! / row[j]!);
}

const dot = (xs: number[], beta: number[]): number => xs.reduce((acc, x, i) => acc + x * beta[i]!, 0);

/** FNV-1a over the slug: a stable per-protocol hash, the same on every run and machine. */
function slugHash(slug: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < slug.length; i++) {
    h ^= slug.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * The placebo column: a seeded pseudo-random value in [0, 1) derived from the slug alone.
 * It carries no information about any protocol; the tournaments score it as a control, and
 * a control that ever passed would indict the tests, not earn a place in the model.
 */
function placeboValue(slug: string): number {
  return mulberry32(slugHash(slug))();
}

/** The TVL band a value falls in: 0 under $50M, 1 to $250M, 2 to $1B, 3 above. */
function tvlBandIndex(tvl: number): number {
  if (tvl >= 1_000_000_000) return 3;
  if (tvl >= 250_000_000) return 2;
  if (tvl >= 50_000_000) return 1;
  return 0;
}

/** One traded peer as the fit sees it: the snapshot's figures, in the fit's units. */
export interface PeerRow {
  protocol: SnapshotProtocol;
  lt: number;
  /** The 7d TVL change, clamped to [-50, +100] and scaled to units of 100%. */
  g: number;
  /** log(1 + age in days); an undated peer is imputed at the dated peers' median, for the fit only. */
  la: number;
  age: number | null;
  cat: string;
  /** log(1 + the number of chains the protocol runs on). */
  nc: number;
  /** The TVL band index, for the band-effects term's dummies. */
  band: number;
  /** The placebo column's value for this protocol. */
  pb: number;
  /** log market cap: what the fit predicts. */
  y: number;
}

/** The traded peers of a snapshot, as fit rows: the protocols that carry a market cap and a TVL. */
export function peerRows(snapshot: Snapshot): PeerRow[] {
  const datedAges: number[] = [];
  for (const p of snapshot.protocols) {
    if (!isTradedPeer(p)) continue;
    const age = ageDays(snapshot.as_of, p.listed_at);
    if (age !== null) datedAges.push(Math.log(1 + age));
  }
  datedAges.sort((x, y) => x - y);
  const medLogAge = datedAges.length > 0 ? median(datedAges) : 0;
  const rows: PeerRow[] = [];
  for (const p of snapshot.protocols) {
    if (!isTradedPeer(p)) continue;
    const age = ageDays(snapshot.as_of, p.listed_at);
    rows.push({
      protocol: p,
      lt: Math.log(p.tvl_usd),
      g: clampN(p.change_7d ?? 0, -50, 100) / 100,
      la: age === null ? medLogAge : Math.log(1 + age),
      age,
      cat: p.category ?? NO_CATEGORY,
      nc: Math.log(1 + p.chains.length),
      band: tvlBandIndex(p.tvl_usd),
      pb: placeboValue(p.slug),
      y: Math.log(p.mcap_usd!),
    });
  }
  return rows;
}

/** A traded protocol: one whose record carries a market cap for its token. */
function isTradedPeer(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0;
}

/** The candidate terms a value model may carry, each scored by the tournament below. */
export type ValueTermId = 'offsets' | 'growth' | 'age' | 'tvlband' | 'chains' | 'placebo';

/** A candidate's shape: which terms it carries beside the intercept and log TVL. */
export interface CandidateSpec {
  offsets: boolean;
  growth: boolean;
  age: boolean;
  tvlband: boolean;
  chains: boolean;
  placebo: boolean;
}

/** The bare line: an intercept and log TVL, no terms. Every tournament starts here. */
export const NO_TERMS: CandidateSpec = { offsets: false, growth: false, age: false, tvlband: false, chains: false, placebo: false };

/** The terms the tournament puts to the tests, in the order the table prints them. */
export const VALUE_TERMS: Array<{ id: ValueTermId; label: string }> = [
  { id: 'offsets', label: 'category offsets' },
  { id: 'growth', label: '7-day growth term' },
  { id: 'age', label: 'tokenless-age term' },
  { id: 'tvlband', label: 'TVL-band effects' },
  { id: 'chains', label: 'chain-count term' },
  { id: 'placebo', label: 'placebo: seeded random column (control)' },
];

/** A spec with one more term switched on. */
function specWith(spec: CandidateSpec, term: ValueTermId): CandidateSpec {
  return { ...spec, [term]: true };
}

/** One row of a candidate's design matrix: an intercept, log TVL, then the terms it carries, in a fixed order. */
function designRow(spec: CandidateSpec, r: PeerRow): number[] {
  const v = [1, r.lt];
  if (spec.growth) v.push(r.g);
  if (spec.age) v.push(r.la);
  if (spec.tvlband) v.push(r.band === 1 ? 1 : 0, r.band === 2 ? 1 : 0, r.band === 3 ? 1 : 0);
  if (spec.chains) v.push(r.nc);
  if (spec.placebo) v.push(r.pb);
  return v;
}

/** A fitted candidate: its coefficients, and the category offsets its residuals earned. */
export interface FittedForm {
  spec: CandidateSpec;
  beta: number[];
  offsets: Map<string, { offset: number; peers: number }>;
}

/** Fit one candidate on training rows: least squares first, then shrunk median-residual offsets. */
export function fitForm(spec: CandidateSpec, rows: PeerRow[], fit: FitConfig = FIT): FittedForm {
  const beta = ols(rows.map((r) => designRow(spec, r)), rows.map((r) => r.y));
  const offsets = new Map<string, { offset: number; peers: number }>();
  if (spec.offsets) {
    const resid = new Map<string, number[]>();
    for (const r of rows) {
      const list = resid.get(r.cat);
      const e = r.y - dot(designRow(spec, r), beta);
      if (list === undefined) resid.set(r.cat, [e]);
      else list.push(e);
    }
    for (const [cat, es] of resid) {
      if (es.length < fit.min_category_peers) continue;
      es.sort((x, y) => x - y);
      offsets.set(cat, { offset: round4(median(es) * (es.length / (es.length + fit.offset_shrinkage))), peers: es.length });
    }
  }
  return { spec, beta, offsets };
}

/** A fitted candidate's prediction of one row's log market cap. */
export function predictForm(form: FittedForm, r: PeerRow): number {
  return dot(designRow(form.spec, r), form.beta) + (form.offsets.get(r.cat)?.offset ?? 0);
}

/**
 * The v1 model, frozen as the validation's baseline: per-category median multiples with a
 * global fallback, the stated growth factor and the stated age factor, fitted on the
 * training rows it is given, exactly as version 1 fitted them on the whole snapshot.
 */
function fitFlat(train: PeerRow[]): (r: PeerRow) => number {
  const ratiosByCategory = new Map<string, number[]>();
  const all: number[] = [];
  for (const r of train) {
    const ratio = Math.exp(r.y - r.lt);
    all.push(ratio);
    const list = ratiosByCategory.get(r.cat);
    if (list === undefined) ratiosByCategory.set(r.cat, [ratio]);
    else list.push(ratio);
  }
  all.sort((x, y) => x - y);
  const clampM = (m: number): number => clampN(m, 0.01, 3);
  const globalMultiple = clampM(median(all));
  const byCategory = new Map<string, number>();
  for (const [cat, ratios] of ratiosByCategory) {
    ratios.sort((x, y) => x - y);
    byCategory.set(cat, ratios.length >= 3 ? clampM(median(ratios)) : globalMultiple);
  }
  return (r) => {
    const m = byCategory.get(r.cat) ?? globalMultiple;
    const growthFactor = 1 + (clampN(r.g * 100, -50, 100) / 100) * 0.5;
    const ageFactor = r.age === null ? 1 : 0.7 + 0.6 * (Math.log(1 + r.age) / Math.log(1 + 1825));
    return r.lt + Math.log(m * growthFactor * ageFactor);
  };
}

/** A candidate form, or the frozen v1 baseline: what the two tests can score. */
type Scorable = CandidateSpec | 'flat';

/** The predictor a scorable form carries, fitted on the rows it is given. */
function predictorFor(form: Scorable, train: PeerRow[], fit: FitConfig): (r: PeerRow) => number {
  if (form === 'flat') return fitFlat(train);
  const f = fitForm(form, train, fit);
  return (r) => predictForm(f, r);
}

/** Fisher-Yates over indices, driven by the given stream: the split every candidate shares. */
function shuffledIdx(n: number, rand: () => number): number[] {
  const idx = Array.from({ length: n }, (_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = idx[i]!; idx[i] = idx[j]!; idx[j] = t;
  }
  return idx;
}

/**
 * Test A, the repeated held-out split: seeded shuffles cut the peers into a training share
 * and a held-out share; the form is fitted on the training rows alone and scored on the
 * held-out rows by median absolute log error, averaged over the repeats. The stream is
 * re-seeded for every form, so every candidate faces the same splits.
 */
function heldOutError(form: Scorable, rows: PeerRow[], fit: FitConfig): number {
  const rand = mulberry32(fit.validation_seed);
  const meds: number[] = [];
  for (let rep = 0; rep < fit.validation_repeats; rep++) {
    const idx = shuffledIdx(rows.length, rand);
    const cut = Math.floor(idx.length * fit.validation_train_share);
    const train = idx.slice(0, cut).map((i) => rows[i]!);
    const test = idx.slice(cut).map((i) => rows[i]!);
    const predict = predictorFor(form, train, fit);
    const errs = test.map((r) => Math.abs(predict(r) - r.y)).sort((x, y) => x - y);
    meds.push(median(errs));
  }
  return meds.reduce((a, b) => a + b, 0) / meds.length;
}

/**
 * Test B, leave-one-out: every peer is held out in turn, the form is refitted on the rest,
 * and the score is the median absolute log error over all peers. No split is drawn, so a
 * term cannot pass by fitting the luck of one shuffle: the two tests are structurally
 * different, and a term must lower both.
 */
function looError(form: Scorable, rows: PeerRow[], fit: FitConfig): number {
  const errs: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const train = rows.filter((_, j) => j !== i);
    errs.push(Math.abs(predictorFor(form, train, fit)(rows[i]!) - rows[i]!.y));
  }
  errs.sort((x, y) => x - y);
  return median(errs);
}

/** One term's tournament record: its two scores as measured when it was decided, and its fate. */
export interface ValueTermRow {
  term: ValueTermId;
  label: string;
  /** The model with this term added, scored on the repeated held-out split. */
  held_out: number;
  /** The model with this term added, scored leave-one-out. */
  loo: number;
  kept: boolean;
}

/** The value tournament's outcome: the bare line's scores, the shipped model's, and the v1 baseline's. */
export interface ValueTournament {
  base_held_out: number;
  base_loo: number;
  final_held_out: number;
  final_loo: number;
  flat_held_out: number;
  flat_loo: number;
  terms: ValueTermRow[];
  kept_terms: ValueTermId[];
}

/**
 * The term-selection tournament, greedy and strict: starting from the bare line, each
 * round scores every remaining term added to the model as it stands, on both tests. A term
 * is eligible only when it lowers BOTH errors; the eligible term with the largest combined
 * relative gain joins the model, and the rounds repeat until no term is eligible. A term's
 * published scores are the ones measured in the round that decided it, against the model
 * as it then stood. The placebo sits in the same rounds as every other term.
 */
export function valueTournament(rows: PeerRow[], fit: FitConfig = FIT): { tournament: ValueTournament; spec: CandidateSpec } {
  let spec: CandidateSpec = { ...NO_TERMS };
  let baseA = heldOutError(spec, rows, fit);
  let baseB = looError(spec, rows, fit);
  const base = { held_out: round4(baseA), loo: round4(baseB) };
  const decided = new Map<ValueTermId, ValueTermRow>();
  const remaining = new Set<ValueTermId>(VALUE_TERMS.map((t) => t.id));
  for (;;) {
    let best: { id: ValueTermId; a: number; b: number; gain: number } | null = null;
    for (const t of VALUE_TERMS) {
      if (!remaining.has(t.id)) continue;
      const s2 = specWith(spec, t.id);
      const a = heldOutError(s2, rows, fit);
      const b = looError(s2, rows, fit);
      decided.set(t.id, { term: t.id, label: t.label, held_out: round4(a), loo: round4(b), kept: false });
      if (a < baseA && b < baseB) {
        const gain = (baseA - a) / baseA + (baseB - b) / baseB;
        if (best === null || gain > best.gain) best = { id: t.id, a, b, gain };
      }
    }
    if (best === null) break;
    decided.get(best.id)!.kept = true;
    spec = specWith(spec, best.id);
    baseA = best.a;
    baseB = best.b;
    remaining.delete(best.id);
    if (remaining.size === 0) break;
  }
  const tournament: ValueTournament = {
    base_held_out: base.held_out,
    base_loo: base.loo,
    final_held_out: round4(baseA),
    final_loo: round4(baseB),
    flat_held_out: round4(heldOutError('flat', rows, fit)),
    flat_loo: round4(looError('flat', rows, fit)),
    terms: VALUE_TERMS.map((t) => decided.get(t.id)!),
    kept_terms: VALUE_TERMS.filter((t) => decided.get(t.id)!.kept).map((t) => t.id),
  };
  return { tournament, spec };
}

/** One category's fitted offset, or its absence: the global fit prices the category alone. */
export interface CategoryOffset {
  category: string;
  peers: number;
  offset: number;
  basis: 'category offset' | 'global fit';
}

/** The board's value model: the tournament's surviving terms, fitted on every traded peer. */
export interface ValueModel {
  form: FittedForm;
  spec: CandidateSpec;
  tournament: ValueTournament;
  peers: number;
  intercept: number;
  slope: number;
  growth_coef: number | null;
  age_coef: number | null;
  /** The three TVL-band dummy coefficients (bands $50M+, $250M+, $1B+), or null when the term was rejected. */
  tvlband_coefs: [number, number, number] | null;
  chains_coef: number | null;
  placebo_coef: number | null;
  /** The dated peers' median log age: what an undated protocol is scored at, if the age term is in. */
  median_log_age: number;
  /** Every category the peers carry, with its fitted offset (0 when none was earned). */
  categories: CategoryOffset[];
}

/** Run the term tournament on the snapshot's peers, then fit the surviving terms on all of them. */
export function fitValueModel(snapshot: Snapshot, fit: FitConfig = FIT): { model: ValueModel; rows: PeerRow[] } {
  const rows = peerRows(snapshot);
  const { tournament, spec } = valueTournament(rows, fit);
  const form = fitForm(spec, rows, fit);
  const byCategory = new Map<string, CategoryOffset>();
  for (const r of rows) {
    const found = form.offsets.get(r.cat);
    const peersInCat = rows.filter((x) => x.cat === r.cat).length;
    if (!byCategory.has(r.cat)) {
      byCategory.set(r.cat, {
        category: r.cat,
        peers: peersInCat,
        offset: found?.offset ?? 0,
        basis: found !== undefined ? 'category offset' : 'global fit',
      });
    }
  }
  const categories = [...byCategory.values()].sort((a, b) => (a.category < b.category ? -1 : a.category > b.category ? 1 : 0));
  // The design order is fixed: intercept, log TVL, then growth, age, the three band
  // dummies, chains, placebo — walk it to read each surviving term's coefficient.
  let gi = 2;
  const growthCoef = spec.growth ? form.beta[gi++]! : null;
  const ageCoef = spec.age ? form.beta[gi++]! : null;
  const tvlbandCoefs: [number, number, number] | null = spec.tvlband
    ? [round4(form.beta[gi]!), round4(form.beta[gi + 1]!), round4(form.beta[gi + 2]!)] : null;
  if (spec.tvlband) gi += 3;
  const chainsCoef = spec.chains ? form.beta[gi++]! : null;
  const placeboCoef = spec.placebo ? form.beta[gi++]! : null;
  const datedLa = rows.filter((r) => r.age !== null).map((r) => r.la).sort((x, y) => x - y);
  const model: ValueModel = {
    form,
    spec,
    tournament,
    peers: rows.length,
    intercept: round4(form.beta[0]!),
    slope: round4(form.beta[1]!),
    growth_coef: growthCoef === null ? null : round4(growthCoef),
    age_coef: ageCoef === null ? null : round4(ageCoef),
    tvlband_coefs: tvlbandCoefs,
    chains_coef: chainsCoef === null ? null : round4(chainsCoef),
    placebo_coef: placeboCoef === null ? null : round4(placeboCoef),
    median_log_age: datedLa.length > 0 ? round4(median(datedLa)) : 0,
    categories,
  };
  return { model, rows };
}

/** One band of the launch-odds base rate: how many protocols sit in it, and how many carry a token. */
export interface OddsBand {
  label: string;
  n: number;
  with_token: number;
  /** The Laplace-smoothed share that carry a token: (with_token + 1) / (n + 2). */
  share: number;
}

/** The launch odds: the snapshot's own base rates, by tokenless-age band and by TVL band. */
export interface LaunchOdds {
  global_share: number;
  age_bands: OddsBand[];
  tvl_bands: OddsBand[];
}

const AGE_BANDS: Array<[number, number, string]> = [
  [0, 180, 'under 6 months'],
  [180, 365, '6-12 months'],
  [365, 730, '1-2 years'],
  [730, 1095, '2-3 years'],
  [1095, Number.POSITIVE_INFINITY, '3 years or more'],
];

const TVL_BANDS: Array<[number, number, string]> = [
  [0, 25_000_000, 'under $25M'],
  [25_000_000, 50_000_000, '$25M-$50M'],
  [50_000_000, 250_000_000, '$50M-$250M'],
  [250_000_000, 1_000_000_000, '$250M-$1B'],
  [1_000_000_000, Number.POSITIVE_INFINITY, '$1B and up'],
];

/** Measure the base rates from every protocol in the snapshot, traded and pre-token alike. */
export function launchOdds(snapshot: Snapshot): LaunchOdds {
  const band = (defs: Array<[number, number, string]>, value: (p: SnapshotProtocol) => number | null): OddsBand[] =>
    defs.map(([lo, hi, label]) => {
      let n = 0;
      let withToken = 0;
      for (const p of snapshot.protocols) {
        const v = value(p);
        if (v === null || v < lo || v >= hi) continue;
        n++;
        if (!isPreToken(p)) withToken++;
      }
      return { label, n, with_token: withToken, share: round4((withToken + 1) / (n + 2)) };
    });
  const withToken = snapshot.protocols.filter((p) => !isPreToken(p)).length;
  return {
    global_share: round4((withToken + 1) / (snapshot.protocols.length + 2)),
    age_bands: band(AGE_BANDS, (p) => ageDays(snapshot.as_of, p.listed_at)),
    tvl_bands: band(TVL_BANDS, (p) => p.tvl_usd),
  };
}

/** The age band a protocol sits in, by label; undated protocols form their own band. */
function ageBandOf(p: SnapshotProtocol, asOf: string): string {
  const age = ageDays(asOf, p.listed_at);
  if (age === null) return 'undated';
  return AGE_BANDS.find(([lo, hi]) => age >= lo && age < hi)![2];
}

/** The TVL band a protocol sits in, by label. */
function tvlBandOf(p: SnapshotProtocol): string {
  return TVL_BANDS.find(([lo, hi]) => p.tvl_usd >= lo && p.tvl_usd < hi)![2];
}

/** The growth band a protocol sits in: down, flat, up, or no 7-day record at all. */
function growthBandOf(p: SnapshotProtocol): string {
  if (p.change_7d === null) return 'no 7d record';
  if (p.change_7d > 1) return 'up more than 1%';
  if (p.change_7d < -1) return 'down more than 1%';
  return 'flat within 1%';
}

/** The chain-count band a protocol sits in. */
function chainBandOf(p: SnapshotProtocol): string {
  if (p.chains.length <= 1) return 'one chain or fewer';
  if (p.chains.length === 2) return 'two chains';
  return 'three chains or more';
}

/** The placebo band: four pseudo-bands dealt by the slug hash, carrying no information. */
function placeboBandOf(p: SnapshotProtocol): string {
  return `placebo band ${1 + (slugHash(p.slug) % 4)}`;
}

/** One candidate way of slicing the snapshot into base-rate bands for the launch odds. */
export interface OddsBanding {
  id: string;
  label: string;
  band: (p: SnapshotProtocol, asOf: string) => string;
}

/** The bandings the odds tournament puts to the tests, in the order the table prints them. */
export const ODDS_BANDINGS: OddsBanding[] = [
  { id: 'age', label: 'tokenless-age bands', band: ageBandOf },
  { id: 'tvl', label: 'TVL bands', band: tvlBandOf },
  { id: 'category', label: 'category bands', band: (p) => p.category ?? NO_CATEGORY },
  { id: 'chains', label: 'chain-count bands', band: chainBandOf },
  { id: 'growth', label: '7-day growth bands', band: growthBandOf },
  { id: 'placebo', label: 'placebo: slug-hash bands (control)', band: placeboBandOf },
];

/** Band counts over a protocol set: how many sit in each band, and how many carry a token. */
function bandCounts(protocols: SnapshotProtocol[], banding: OddsBanding, asOf: string): Map<string, { n: number; k: number }> {
  const counts = new Map<string, { n: number; k: number }>();
  for (const p of protocols) {
    const b = banding.band(p, asOf);
    const c = counts.get(b) ?? { n: 0, k: 0 };
    c.n++;
    if (!isPreToken(p)) c.k++;
    counts.set(b, c);
  }
  return counts;
}

/** A band's Laplace-smoothed share; a band the training set never saw falls back to the global share. */
function shareOf(counts: Map<string, { n: number; k: number }>, band: string, globalShare: number): number {
  const c = counts.get(band);
  if (c === undefined) return globalShare;
  return (c.k + 1) / (c.n + 2);
}

/** The predictor a kept-banding set carries: the mean of its band shares, or the global share when empty. */
function oddsPredictor(train: SnapshotProtocol[], asOf: string, kept: string[]): (p: SnapshotProtocol) => number {
  const withToken = train.filter((p) => !isPreToken(p)).length;
  const global = (withToken + 1) / (train.length + 2);
  const parts = ODDS_BANDINGS.filter((b) => kept.includes(b.id))
    .map((b) => ({ banding: b, counts: bandCounts(train, b, asOf) }));
  return (p) => {
    if (parts.length === 0) return global;
    let sum = 0;
    for (const part of parts) sum += shareOf(part.counts, part.banding.band(p, asOf), global);
    return sum / parts.length;
  };
}

/** Test A for the odds: seeded repeated 80/20 splits over every protocol, scored by Brier. */
function oddsHeldOut(kept: string[], snapshot: Snapshot, fit: FitConfig): number {
  const all = snapshot.protocols;
  const rand = mulberry32(fit.odds_seed);
  const scores: number[] = [];
  for (let rep = 0; rep < fit.validation_repeats; rep++) {
    const idx = shuffledIdx(all.length, rand);
    const cut = Math.floor(idx.length * fit.validation_train_share);
    const train = idx.slice(0, cut).map((i) => all[i]!);
    const test = idx.slice(cut).map((i) => all[i]!);
    const predict = oddsPredictor(train, snapshot.as_of, kept);
    let sum = 0;
    for (const p of test) {
      const d = predict(p) - (isPreToken(p) ? 0 : 1);
      sum += d * d;
    }
    scores.push(sum / test.length);
  }
  return scores.reduce((a, b) => a + b, 0) / scores.length;
}

/** Test B for the odds: leave-one-out over every protocol, each scored against the rest. */
function oddsLoo(kept: string[], snapshot: Snapshot): number {
  const all = snapshot.protocols;
  const totalK = all.filter((p) => !isPreToken(p)).length;
  const parts = ODDS_BANDINGS.filter((b) => kept.includes(b.id))
    .map((b) => ({ banding: b, counts: bandCounts(all, b, snapshot.as_of) }));
  let sum = 0;
  for (const p of all) {
    const y = isPreToken(p) ? 0 : 1;
    const global = (totalK - y + 1) / (all.length - 1 + 2);
    let pred = global;
    if (parts.length > 0) {
      let s = 0;
      for (const part of parts) {
        const c = part.counts.get(part.banding.band(p, snapshot.as_of))!;
        s += (c.k - y + 1) / (c.n - 1 + 2);
      }
      pred = s / parts.length;
    }
    const d = pred - y;
    sum += d * d;
  }
  return sum / all.length;
}

/** One banding's tournament record: its two Brier scores as measured when decided, and its fate. */
export interface OddsTermRow {
  term: string;
  label: string;
  /** The odds model with this banding added, Brier score on the repeated held-out split. */
  brier_held_out: number;
  /** The odds model with this banding added, Brier score leave-one-out. */
  brier_loo: number;
  kept: boolean;
}

/** The odds tournament's outcome: the global-only scores, the shipped model's, and v2's age+TVL pair's. */
export interface OddsTournament {
  base_held_out: number;
  base_loo: number;
  final_held_out: number;
  final_loo: number;
  v2_held_out: number;
  v2_loo: number;
  terms: OddsTermRow[];
  kept_terms: string[];
}

/** The shipped launch-odds model: the bandings that survived, their full-snapshot counts, and the tournament. */
export interface OddsModel {
  kept: string[];
  /** The snapshot-wide Laplace-smoothed share that carry a token. */
  global_share: number;
  counts: Map<string, Map<string, { n: number; k: number }>>;
  tournament: OddsTournament;
}

/**
 * The odds tournament, the value tournament's twin: greedy from the global share alone, a
 * banding joins only when it lowers the Brier score on BOTH the seeded held-out splits and
 * the leave-one-out pass, and the placebo banding competes on the same terms. Version 2's
 * fixed age-and-TVL average is scored as a reference row, not assumed.
 */
export function buildOddsModel(snapshot: Snapshot, fit: FitConfig = FIT): OddsModel {
  let kept: string[] = [];
  let baseA = oddsHeldOut(kept, snapshot, fit);
  let baseB = oddsLoo(kept, snapshot);
  const base = { held_out: round4(baseA), loo: round4(baseB) };
  const decided = new Map<string, OddsTermRow>();
  const remaining = new Set<string>(ODDS_BANDINGS.map((b) => b.id));
  for (;;) {
    let best: { id: string; a: number; b: number; gain: number } | null = null;
    for (const banding of ODDS_BANDINGS) {
      if (!remaining.has(banding.id)) continue;
      const trial = [...kept, banding.id];
      const a = oddsHeldOut(trial, snapshot, fit);
      const b = oddsLoo(trial, snapshot);
      decided.set(banding.id, { term: banding.id, label: banding.label, brier_held_out: round4(a), brier_loo: round4(b), kept: false });
      if (a < baseA && b < baseB) {
        const gain = (baseA - a) / baseA + (baseB - b) / baseB;
        if (best === null || gain > best.gain) best = { id: banding.id, a, b, gain };
      }
    }
    if (best === null) break;
    decided.get(best.id)!.kept = true;
    kept = [...kept, best.id];
    baseA = best.a;
    baseB = best.b;
    remaining.delete(best.id);
    if (remaining.size === 0) break;
  }
  const counts = new Map<string, Map<string, { n: number; k: number }>>();
  for (const banding of ODDS_BANDINGS) counts.set(banding.id, bandCounts(snapshot.protocols, banding, snapshot.as_of));
  const withToken = snapshot.protocols.filter((p) => !isPreToken(p)).length;
  return {
    kept,
    global_share: round4((withToken + 1) / (snapshot.protocols.length + 2)),
    counts,
    tournament: {
      base_held_out: base.held_out,
      base_loo: base.loo,
      final_held_out: round4(baseA),
      final_loo: round4(baseB),
      v2_held_out: round4(oddsHeldOut(['age', 'tvl'], snapshot, fit)),
      v2_loo: round4(oddsLoo(['age', 'tvl'], snapshot)),
      terms: ODDS_BANDINGS.map((b) => decided.get(b.id)!),
      kept_terms: kept,
    },
  };
}

/** One kept banding's contribution to a protocol's odds: its band and that band's base rate. */
export interface OddsPart {
  term: string;
  label: string;
  band: string;
  share: number;
}

/**
 * One protocol's launch odds: the mean of its kept bandings' base rates (the global share
 * when no banding earned its place), with every part named for the detail view.
 */
export function oddsFor(p: SnapshotProtocol, asOf: string, model: OddsModel): { odds: number; parts: OddsPart[] } {
  const parts: OddsPart[] = [];
  for (const banding of ODDS_BANDINGS) {
    if (!model.kept.includes(banding.id)) continue;
    const band = banding.band(p, asOf);
    parts.push({ term: banding.id, label: banding.label, band, share: round4(shareOf(model.counts.get(banding.id)!, band, model.global_share)) });
  }
  const odds = parts.length === 0 ? model.global_share : round4(parts.reduce((a, x) => a + x.share, 0) / parts.length);
  return { odds, parts };
}

/** The parts of one protocol's score, exactly as the dashboard's detail view shows them. */
export interface ScoreParts {
  /** What the fitted model says a launch would be worth, before the odds are applied. */
  fitted_value: number;
  /** The fitted value per TVL dollar: the multiple the fit implies at this protocol's size. */
  effective_multiple: number;
  multiple_basis: 'fitted category offset' | 'fitted global fit';
  category_peers: number;
  growth_pct: number;
  /** The shipped fit's growth factor for this row: 1 when the growth term earned no place. */
  growth_factor: number;
  odds: number;
  /** Each kept banding's contribution to the odds, named for the detail view. */
  odds_parts: OddsPart[];
  age_days: number | null;
  implied: number;
}

/** One protocol's implied launch value and every factor that produced it. */
export function scoreProtocol(p: SnapshotProtocol, asOf: string, model: ValueModel, odds: OddsModel): ScoreParts {
  const age = ageDays(asOf, p.listed_at);
  const row: PeerRow = {
    protocol: p,
    lt: Math.log(Math.max(1, p.tvl_usd)),
    g: clampN(p.change_7d ?? 0, -50, 100) / 100,
    la: age === null ? model.median_log_age : Math.log(1 + age),
    age,
    cat: p.category ?? NO_CATEGORY,
    nc: Math.log(1 + p.chains.length),
    band: tvlBandIndex(p.tvl_usd),
    pb: placeboValue(p.slug),
    y: 0,
  };
  const fitted = Math.exp(predictForm(model.form, row));
  const cat = model.categories.find((c) => c.category === row.cat);
  const o = oddsFor(p, asOf, odds);
  const growthFactor = model.growth_coef === null ? 1 : round4(Math.exp(model.growth_coef * row.g));
  const implied = Math.max(1, Math.round(fitted * o.odds));
  return {
    fitted_value: fitted,
    effective_multiple: round4(fitted / Math.max(1, p.tvl_usd)),
    multiple_basis: cat?.basis === 'category offset' ? 'fitted category offset' : 'fitted global fit',
    category_peers: cat?.peers ?? 0,
    growth_pct: clampN(p.change_7d ?? 0, -50, 100),
    growth_factor: growthFactor,
    odds: o.odds,
    odds_parts: o.parts,
    age_days: age,
    implied,
  };
}

/** Whether a protocol records no token: no CoinGecko id and no symbol in its record. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.gecko_id === null && p.symbol === null;
}

/** DefiLlama's version-marker rule: a name ending in a release is another protocol's pool. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Whole words that mark a wrapped or staked product of a token that already trades. */
const WRAPPED_WORDS = /\b(wrapped|staked|staking)\b/i;

/** Exchange names a product may begin with when it is an exchange's own wrapper. */
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

/** Categories that are wrapped, staked, bridged or exchange products by construction. */
const PRODUCT_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/**
 * Whether a protocol is a wrapped, staked, bridged or versioned product of another protocol
 * (or an exchange's own product): such a protocol's launch is its parent's token, not its own.
 */
export function isProductOfAnother(p: SnapshotProtocol): boolean {
  if (p.category !== null && PRODUCT_CATEGORIES.has(p.category)) return true;
  if (VERSIONED.test(p.name)) return true;
  if (WRAPPED_WORDS.test(p.name)) return true;
  return EXCHANGE_PREFIXES.some((name) => p.name.startsWith(name));
}

/** The working parts of one farm plan, all read off the protocol's own record. */
interface FarmContext {
  name: string;
  chain: string;
  chain2: string;
  capital: number;
  hold: number;
  gas: number;
}

/** Typical cost in dollars of one deposit-sized transaction on a chain, for plan estimates. */
const CHAIN_GAS: Record<string, number> = {
  Ethereum: 12, Arbitrum: 0.4, Base: 0.25, Optimism: 0.35, Polygon: 0.05, Solana: 0.05,
  Avalanche: 0.6, Binance: 0.3, Tron: 1.2, Bitcoin: 2.5, 'Hyperliquid L1': 0.05, Monad: 0.1,
};

/** How much capital one qualifying position needs, scaled to the protocol's own TVL. */
function capitalFor(tvl: number): number {
  if (tvl >= 1_000_000_000) return 250;
  if (tvl >= 250_000_000) return 150;
  if (tvl >= 50_000_000) return 100;
  return 50;
}

/** How long a position should run, from the protocol's tokenless age: younger, longer. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  if (age < 730) return 30;
  return 21;
}

/** The plan family a category belongs to: each family farms a different kind of protocol. */
function farmFamily(category: string | null): string {
  const c = (category ?? '').toLowerCase();
  if (c.includes('dex')) return 'dex';
  if (c.includes('cdp')) return 'cdp';
  if (c.includes('lend') || c.includes('collateral')) return 'lending';
  if (c.includes('deriv') || c.includes('option') || c.includes('synthetic')) return 'derivatives';
  if (c.includes('rwa') || c.includes('index') || c.includes('allocator') || c.includes('curator') || c.includes('stable') || c.includes('basis')) return 'allocator';
  if (c.includes('yield') || c.includes('farm') || c.includes('staking') || c.includes('restaking') || c.includes('liquidity')) return 'yield';
  if (c === 'chain') return 'chain';
  if (c.includes('launchpad')) return 'launchpad';
  if (c.includes('prediction')) return 'prediction';
  if (c.includes('privacy')) return 'privacy';
  if (c.includes('payment') || c.includes('card')) return 'payments';
  if (c.includes('insurance')) return 'insurance';
  if (c.includes('marketplace')) return 'marketplace';
  if (c.includes('ai')) return 'ai';
  return 'generic';
}

/** The five steps of one family's plan, each a function of the protocol's own record. */
const FARM_PLANS: Record<string, Array<(x: FarmContext) => string>> = {
  dex: [
    (x) => `Fund a fresh wallet on ${x.chain} with about $${x.capital + 20} in USDC and the chain's gas token. Cost: roughly $${x.gas} in gas plus any bridge fee. Time: about 15 minutes.`,
    (x) => `Open ${x.name} on ${x.chain} and add $${x.capital} to its deepest USDC pool; keep the LP position open rather than withdrawing after the first session. Cost: about $${x.gas} in gas. Time: 10 minutes.`,
    (x) => `Make two swaps a week inside ${x.name} (USDC to a major asset and back, $25 or more each) so the wallet shows real trading volume, not one deposit. Cost: pool fees plus about $${x.gas} gas a week. Time: 5 minutes a week.`,
    (x) => `Claim any fee or reward balance the pool accrues each week and restake it into the same position instead of cashing out. Cost: about $${x.gas} a claim. Time: 5 minutes a week.`,
    (x) => `Hold the LP position for at least ${x.hold} days and keep the wallet, dates and transaction hashes in a farm log. Cost: the $${x.capital} stays deployed. Time: ${x.hold} days.`,
  ],
  lending: [
    (x) => `Fund a fresh wallet on ${x.chain} with about $${x.capital + 20} in USDC and the chain's gas token. Cost: roughly $${x.gas} in gas plus any bridge fee. Time: about 15 minutes.`,
    (x) => `Supply $${x.capital} of USDC to ${x.name}'s main market on ${x.chain} and enable it as collateral. Cost: about $${x.gas} in gas. Time: 10 minutes.`,
    (x) => `Borrow about 30% of the supplied value in a second asset and repay it within the week, so the wallet records both sides of the market. Cost: a few days of borrow interest, usually under $1. Time: 10 minutes.`,
    (x) => `Add a small top-up deposit every week (about $${Math.max(10, Math.round(x.capital / 10))}) to keep the position active across snapshots. Cost: about $${x.gas} a week. Time: 5 minutes a week.`,
    (x) => `Hold the supplied position for at least ${x.hold} days, then check ${x.name}'s own rewards page before withdrawing anything. Cost: the $${x.capital} stays supplied. Time: ${x.hold} days.`,
  ],
  cdp: [
    (x) => `Fund a fresh wallet on ${x.chain} with about $${x.capital + 20} in ETH or a liquid staking token plus gas money. Cost: roughly $${x.gas} in gas plus any bridge fee. Time: about 15 minutes.`,
    (x) => `Open a vault in ${x.name} on ${x.chain} with $${x.capital} of collateral and mint about 40% of its value in the protocol's stablecoin. Cost: about $${x.gas} in gas. Time: 15 minutes.`,
    (x) => `Use the minted stablecoin inside the same ecosystem (a swap or a deposit on ${x.chain2}) so the debt is backed by visible activity, not idle minting. Cost: about $${x.gas}. Time: 10 minutes.`,
    (x) => `Top up the collateral whenever the vault's health factor drifts toward liquidation, checking it weekly. Cost: gas only, about $${x.gas} a check-in. Time: 5 minutes a week.`,
    (x) => `Keep the vault open for at least ${x.hold} days before repaying; a vault that survives several snapshots is the activity that counts. Cost: the stability fee on the minted amount. Time: ${x.hold} days.`,
  ],
  derivatives: [
    (x) => `Fund a fresh wallet on ${x.chain} with about $${x.capital + 20} in USDC margin plus the chain's gas token. Cost: roughly $${x.gas} in gas plus any bridge fee. Time: about 15 minutes.`,
    (x) => `Deposit $${x.capital} as margin on ${x.name} and open one small hedged position (long and short legs of about $50 each) to learn its liquidation rules. Cost: trading fees of roughly 0.1% a leg. Time: 20 minutes.`,
    (x) => `Trade two sessions a week with modest size, keeping total open interest under the deposited margin; consistency matters more than volume spikes. Cost: about $1-3 in fees a week. Time: 15 minutes a week.`,
    (x) => `Stake or lock any margin rebate, fee share or vault share ${x.name} offers depositors, if one is live, and leave it untouched. Cost: about $${x.gas}. Time: 5 minutes.`,
    (x) => `Keep the margin account active for at least ${x.hold} days and log every session; dormant margin earns nothing in most points designs. Cost: the $${x.capital} stays as margin. Time: ${x.hold} days.`,
  ],
  allocator: [
    (x) => `Fund a fresh wallet on ${x.chain} with about $${x.capital + 20} in USDC and the chain's gas token. Cost: roughly $${x.gas} in gas plus any bridge fee. Time: about 15 minutes.`,
    (x) => `Deposit $${x.capital} into ${x.name}'s flagship vault or index on ${x.chain} and keep the vault shares in the same wallet. Cost: about $${x.gas} in gas. Time: 10 minutes.`,
    (x) => `Split a second, smaller deposit (about $${Math.max(10, Math.round(x.capital / 5))}) into a different strategy of ${x.name} if one exists, so the wallet touches more than one product. Cost: about $${x.gas}. Time: 10 minutes.`,
    (x) => `Reinvest harvested yield monthly instead of withdrawing it, and screenshot the share balance for your farm log. Cost: about $${x.gas} a month. Time: 5 minutes a month.`,
    (x) => `Hold the vault shares for at least ${x.hold} days; allocator points designs reward time-weighted balances above quick in-and-out deposits. Cost: the $${x.capital} stays invested. Time: ${x.hold} days.`,
  ],
};

FARM_PLANS.yield = [
  (x) => `Fund a fresh wallet on ${x.chain} with about $${x.capital + 20} in the asset ${x.name} accepts, plus the chain's gas token. Cost: roughly $${x.gas} in gas plus any bridge fee. Time: about 15 minutes.`,
  (x) => `Deposit $${x.capital} into ${x.name}'s main vault or pool on ${x.chain} and keep the receipt or share token unstaked unless the protocol asks otherwise. Cost: about $${x.gas} in gas. Time: 10 minutes.`,
  (x) => `Compound the yield back into the same position once a week rather than selling it, so the balance grows on-chain. Cost: about $${x.gas} a week. Time: 5 minutes a week.`,
  (x) => `If ${x.name} runs on ${x.chain2} as well, open a dust position there too (about $15) so the wallet is visible on both deployments. Cost: about $${x.gas}. Time: 10 minutes.`,
  (x) => `Hold the position for at least ${x.hold} days and record the entry date; yield points almost always weight holding time. Cost: the $${x.capital} stays deposited. Time: ${x.hold} days.`,
];
FARM_PLANS.chain = [
  (x) => `Create a wallet native to ${x.name}'s chain and fund it with about $${x.capital} in the chain's gas asset from an exchange withdrawal. Cost: the exchange's withdrawal fee, usually $1-5. Time: about 20 minutes.`,
  (x) => `Bridge a second $${Math.max(25, Math.round(x.capital / 2))} onto the chain through its canonical route so the wallet has both a native and a bridged balance. Cost: bridge fee plus about $${x.gas} in gas. Time: 15 minutes.`,
  (x) => `Make three ordinary transactions a week on the chain (a swap, a transfer between your own wallets, a small contract call). Cost: about $${x.gas} a transaction. Time: 10 minutes a week.`,
  (x) => `Use one flagship application on the chain each week and keep the receipts; chain-level campaigns count distinct applications, not raw transaction count. Cost: the app's own fees. Time: 15 minutes a week.`,
  (x) => `Stay active for at least ${x.hold} days spread across several weeks; one busy day is filtered out of most chain snapshots. Cost: the $${x.capital} stays on the chain. Time: ${x.hold} days.`,
];
FARM_PLANS.launchpad = [
  (x) => `Fund a fresh wallet on ${x.chain} with about $${x.capital + 20} in the chain's gas token and a stablecoin. Cost: roughly $${x.gas} in gas plus any bridge fee. Time: about 15 minutes.`,
  (x) => `Complete ${x.name}'s own registration or allowlist steps from its official page only, and link the funded wallet. Cost: usually gas only, about $${x.gas}. Time: 15 minutes.`,
  (x) => `Commit about $${Math.round(x.capital / 2)} to the next suitable launch on ${x.name} rather than spreading dust across every sale. Cost: the committed amount until the sale settles. Time: 10 minutes.`,
  (x) => `Hold whatever the launch distributes for at least two weeks instead of flipping it on day one; holder snapshots are a common second filter. Cost: nothing but patience. Time: 14 days.`,
  (x) => `Repeat across at least ${x.hold} days of launches and keep a log of each commitment and refund. Cost: gas per launch, about $${x.gas} each. Time: ${x.hold} days.`,
];
FARM_PLANS.prediction = [
  (x) => `Fund a fresh wallet on ${x.chain} with about $${x.capital} in USDC and the chain's gas token. Cost: roughly $${x.gas} in gas plus any bridge fee. Time: about 15 minutes.`,
  (x) => `Open ${x.name} and take a first position of about $25 in a liquid, long-dated market you can actually follow. Cost: the $25 position plus the market's spread. Time: 15 minutes.`,
  (x) => `Provide liquidity to one market's order book or pool if ${x.name} supports it, with about $${Math.round(x.capital / 2)} split across both sides. Cost: the posted liquidity until you withdraw it. Time: 15 minutes.`,
  (x) => `Trade at least twice a week in different markets so the wallet's history is broad, not a single bet. Cost: spreads and fees of roughly $1 a week. Time: 10 minutes a week.`,
  (x) => `Keep the account active for at least ${x.hold} days and let positions settle naturally; settled history is what most reward designs count. Cost: the $${x.capital} stays in play. Time: ${x.hold} days.`,
];
FARM_PLANS.privacy = [
  (x) => `Fund a fresh wallet on ${x.chain} with about $${x.capital} in the chain's main asset, keeping a separate wallet for private activity. Cost: roughly $${x.gas} in gas. Time: about 15 minutes.`,
  (x) => `Make a first shielded deposit of about $${Math.round(x.capital / 2)} into ${x.name} from the funded wallet and store the viewing or note key offline. Cost: about $${x.gas} in gas. Time: 15 minutes.`,
  (x) => `Make one private transfer between two of your own wallets each week to build genuine usage history. Cost: about $${x.gas} a week. Time: 10 minutes a week.`,
  (x) => `Unshield a small amount back to the public side once, so the wallet shows a full deposit-transfer-withdraw cycle. Cost: about $${x.gas}. Time: 10 minutes.`,
  (x) => `Keep funds shielded for at least ${x.hold} days in total; privacy pools reward balances that stay, not pass-through volume. Cost: the deposited amount stays shielded. Time: ${x.hold} days.`,
];
FARM_PLANS.payments = [
  (x) => `Create an account with ${x.name} from its official app and complete its identity checks with your own documents. Cost: no fee. Time: about 20 minutes.`,
  (x) => `Load about $${x.capital} onto the account or card from your bank, keeping the funding source in your own name. Cost: the provider's top-up fee, if any. Time: 10 minutes.`,
  (x) => `Route two ordinary payments a week (bills, transfers or card spending) through ${x.name} instead of your usual rail. Cost: your normal spending, no extra. Time: 5 minutes a week.`,
  (x) => `Hold a standing balance of at least $${Math.round(x.capital / 2)} on the account rather than sweeping it to zero after each payment. Cost: the balance stays available. Time: ongoing.`,
  (x) => `Keep the account active for at least ${x.hold} days and save the statements; payment apps reward months of ordinary use. Cost: nothing extra. Time: ${x.hold} days.`,
];
FARM_PLANS.insurance = [
  (x) => `Fund a fresh wallet on ${x.chain} with about $${x.capital + 20} in USDC and the chain's gas token. Cost: roughly $${x.gas} in gas plus any bridge fee. Time: about 15 minutes.`,
  (x) => `Underwrite about $${x.capital} into ${x.name}'s main cover pool on ${x.chain}, choosing the pool with the longest track record. Cost: about $${x.gas} in gas; the capital is locked for the pool's notice period. Time: 15 minutes.`,
  (x) => `Buy one small cover policy (about $25 of cover value) for a position you actually hold, so the wallet is both underwriter and customer. Cost: the policy premium. Time: 10 minutes.`,
  (x) => `Restake or renew the underwriting position when its term rolls instead of withdrawing at the first unlock. Cost: about $${x.gas} a roll. Time: 5 minutes a roll.`,
  (x) => `Stay underwritten for at least ${x.hold} days in total; insurance rewards are usually paid on time-at-risk. Cost: the $${x.capital} stays at risk. Time: ${x.hold} days.`,
];
FARM_PLANS.marketplace = [
  (x) => `Fund a fresh wallet on ${x.chain} with about $${x.capital} in the chain's main asset and a stablecoin. Cost: roughly $${x.gas} in gas plus any bridge fee. Time: about 15 minutes.`,
  (x) => `Make a first purchase of about $25 on ${x.name} in a collection or market with steady volume, and keep the asset. Cost: the $25 purchase plus marketplace fees. Time: 15 minutes.`,
  (x) => `List one of your own assets for sale at a fair price and leave the listing live for at least a week. Cost: listing gas, about $${x.gas}. Time: 10 minutes.`,
  (x) => `Trade once a week (a small buy or a sale) so the wallet's history spans several snapshots. Cost: fees of roughly $1-2 a week. Time: 10 minutes a week.`,
  (x) => `Stay active for at least ${x.hold} days and keep a log of every trade; marketplaces weight account age and settled trades. Cost: the $${x.capital} stays in play. Time: ${x.hold} days.`,
];
FARM_PLANS.ai = [
  (x) => `Create an account or wallet for ${x.name} from its official page and fund it with about $${x.capital} in the asset it charges in. Cost: roughly $${x.gas} in gas or the first top-up fee. Time: about 15 minutes.`,
  (x) => `Use ${x.name}'s core feature for a real task of yours (a run, a query or a job) rather than idle clicking, at least twice a week. Cost: usage fees of roughly $2-5 a week. Time: 20 minutes a week.`,
  (x) => `If ${x.name} rewards operators or stakers, stake about $${Math.round(x.capital / 2)} in its staking contract and leave it untouched. Cost: about $${x.gas} in gas. Time: 10 minutes.`,
  (x) => `Connect the same wallet to any companion app ${x.name} lists, so your usage is visible in more than one place. Cost: gas only, about $${x.gas}. Time: 10 minutes.`,
  (x) => `Keep the routine going for at least ${x.hold} days; usage-based rewards count sustained weeks, not a single burst. Cost: the weekly usage fees. Time: ${x.hold} days.`,
];
FARM_PLANS.generic = [
  (x) => `Fund a fresh wallet on ${x.chain} with about $${x.capital + 20} in USDC and the chain's gas token, keeping its seed phrase offline. Cost: roughly $${x.gas} in gas plus any bridge fee. Time: about 15 minutes.`,
  (x) => `Deposit $${x.capital} into ${x.name}'s main product on ${x.chain} and keep the position open after the first session. Cost: about $${x.gas} in gas. Time: 10 minutes.`,
  (x) => `Make one more qualifying action each week inside ${x.name} (a deposit top-up, a claim, a vote or a swap) so the wallet stays active. Cost: about $${x.gas} a week. Time: 10 minutes a week.`,
  (x) => `Open ${x.name}'s own points or rewards page weekly and follow only the tasks it lists there, never third-party links. Cost: nothing to check. Time: 5 minutes a week.`,
  (x) => `Hold the position for at least ${x.hold} days and keep a farm log of the wallet, dates and transactions. Cost: the $${x.capital} stays deployed. Time: ${x.hold} days.`,
];

/** One protocol's farm plan: five concrete steps drawn from its category, chains, TVL and age. */
export function farmSteps(p: SnapshotProtocol, age: number | null): string[] {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'Ethereum';
  const chain2 = p.chains.length > 1 ? p.chains[1]! : chain;
  const ctx: FarmContext = {
    name: p.name,
    chain,
    chain2,
    capital: capitalFor(p.tvl_usd),
    hold: holdDaysFor(age),
    gas: CHAIN_GAS[chain] ?? 1,
  };
  const plan = FARM_PLANS[farmFamily(p.category)] ?? FARM_PLANS.generic!;
  return plan.map((step) => step(ctx));
}

/** One plan's farm economics: what it costs a wallet, in dollars and in time, and what it nets. */
export interface FarmEconomics {
  /** The plan's hold, in whole weeks. */
  weeks: number;
  /** Gas for the weekly touches plus entry and exit, and the fee drag on the capital. */
  cost_usd: number;
  /** The farmer's own hours across the plan's life. */
  hours: number;
  /** The expected launch share per wallet, under the radar's stated accounting. */
  expected_usd: number;
  expected_minus_cost: number;
  /** The capital the plan deploys, held for its whole life. */
  capital_usd: number;
  /** The hold in days: the capital is out of the farmer's hands for this long. */
  hold_days: number;
  /** The T-bill line in dollars: what the deployed capital would have earned risk-free. */
  tbill_usd: number;
  /** The net per hour of the farmer's own time: (expected − cost) ÷ hours. */
  net_per_hour: number;
  /** The benchmark per hour: the T-bill line spread over the same hours. */
  bench_per_hour: number;
  /** The community allocation share at which this row turns FARM, as a fraction of implied value. */
  break_even_share: number;
  verdict: 'FARM' | 'THIN' | 'SKIP';
}

/**
 * The netting arithmetic behind one plan's verdict. Version 3 nets per hour: the expected
 * share minus the plan's cost, divided by the farmer's hours, set against the T-bill line —
 * the deployed capital's risk-free earnings over the plan's life, per hour. FARM clears the
 * line farm_multiple times over, THIN clears it, SKIP does not. The break-even share is the
 * community allocation at which the row would exactly turn FARM.
 */
export function farmEconomics(p: SnapshotProtocol, age: number | null, implied: number, acc: FarmAccounting = FARM_ACCOUNTING): FarmEconomics {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'Ethereum';
  const gas = CHAIN_GAS[chain] ?? 1;
  const hold = holdDaysFor(age);
  const weeks = Math.max(1, Math.ceil(hold / 7));
  const capital = capitalFor(p.tvl_usd);
  const cost = Math.round(gas * (weeks + 3) + capital * acc.fee_rate);
  const hours = round4(0.5 + 0.25 * weeks);
  const expected = Math.round((implied * acc.drop_share) / acc.qualifying_wallets);
  const tbill = capital * acc.tbill_annual * ((weeks * 7) / 365.25);
  const netPerHour = (expected - cost) / hours;
  const benchPerHour = tbill / hours;
  const verdict: FarmEconomics['verdict'] = netPerHour >= acc.farm_multiple * benchPerHour ? 'FARM' : netPerHour > benchPerHour ? 'THIN' : 'SKIP';
  const breakEven = ((cost + acc.farm_multiple * tbill) * acc.qualifying_wallets) / Math.max(1, implied);
  return {
    weeks,
    cost_usd: cost,
    hours,
    expected_usd: expected,
    expected_minus_cost: expected - cost,
    capital_usd: capital,
    hold_days: weeks * 7,
    tbill_usd: round4(tbill),
    net_per_hour: round4(netPerHour),
    bench_per_hour: round4(benchPerHour),
    break_even_share: round4(breakEven),
    verdict,
  };
}

/** The verdict as a farm step: the per-hour netting, printed inside the board's own plan. */
function verdictStep(e: FarmEconomics, acc: FarmAccounting = FARM_ACCOUNTING): string {
  const wallets = acc.qualifying_wallets.toLocaleString('en-US');
  const sign = e.net_per_hour >= 0 ? '+' : '-';
  const be = (e.break_even_share * 100).toFixed(2);
  return (
    `Verdict ${e.verdict}: the plan costs about $${e.cost_usd.toLocaleString('en-US')} all-in over ${e.weeks} weeks and ${e.hours} hours of your time; ` +
    `the expected share is $${e.expected_usd.toLocaleString('en-US')}, a net of ${sign}$${Math.abs(e.net_per_hour).toFixed(2)} an hour against the T-bill line of ` +
    `$${e.bench_per_hour.toFixed(2)} an hour (${(acc.tbill_annual * 100).toFixed(1)}% a year on the $${e.capital_usd.toLocaleString('en-US')} deployed). ` +
    `It turns FARM at a ${be}% community allocation across ${wallets} qualifying wallets.`
  );
}

/** One row of board.json: the ranked claim, its model breakdown and its farm plan. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  on_watchlist: boolean;
  token_status: 'pre-token';
  implied_value_usd: number;
  model: {
    /** The fitted value per TVL dollar: the multiple the fit implies at this protocol's size. */
    category_multiple: number;
    multiple_basis: 'fitted category offset' | 'fitted global fit';
    category_peers: number;
    growth_pct: number;
    /** The winning fit's growth factor for this row: 1 when the growth term earned no place. */
    growth_factor: number;
    /** The launch-odds multiplier: the share of the fitted value the row is priced at. */
    age_factor: number;
  };
  farm_steps: string[];
}

/** The dashboard's view of one board row: everything the page renders for it. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  on_watchlist: boolean;
  implied_value_usd: number;
  fitted_value_usd: number;
  multiple: number;
  multiple_basis: 'fitted category offset' | 'fitted global fit';
  category_peers: number;
  growth_factor: number;
  odds: number;
  odds_parts: OddsPart[];
  verdict: 'FARM' | 'THIN' | 'SKIP';
  cost_usd: number;
  weeks: number;
  hours: number;
  expected_usd: number;
  net_usd: number;
  capital_usd: number;
  tbill_usd: number;
  net_per_hour: number;
  bench_per_hour: number;
  break_even_share: number;
  /** The bootstrap rank range: the 5th and 95th percentile ranks over the seeded re-rankings. */
  rank_lo: number;
  rank_hi: number;
  farm_steps: string[];
}

/** An already-trading protocol: the market's own value, kept apart from the ranked board. */
export interface LiveRow {
  slug: string;
  name: string;
  symbol: string | null;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number;
  change_7d: number | null;
  mcap_tvl: number;
}

/** One category on the model page: its fitted offset, and the multiple it implies at the reference size. */
export interface CategoryFit {
  category: string;
  peers: number;
  offset: number;
  basis: 'category offset' | 'global fit';
  /** The multiple the fit implies at $100M TVL: exp(intercept + offset) x $100M^(slope-1). */
  multiple_at_ref: number;
}

/** The census: every protocol in the snapshot, counted once, by where the radar puts it. */
export interface Census {
  total: number;
  ranked: number;
  already_trading: number;
  excluded_product_category: number;
  excluded_versioned: number;
  excluded_wrapped: number;
  excluded_exchange_prefix: number;
  /** Watchlist rows ranked even though a product rule flags them. */
  watchlist_ranked_despite_product: number;
}

/** One self-check on the cover's integrity strip: what was verified, the number, and the outcome. */
export interface IntegrityCheck {
  id: string;
  label: string;
  detail: string;
  pass: boolean;
}

/** Everything the dashboard renders: the board, the live set, the fit and the census. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  fit: {
    peers: number;
    intercept: number;
    slope: number;
    growth_coef: number | null;
    age_coef: number | null;
    tvlband_coefs: [number, number, number] | null;
    chains_coef: number | null;
    placebo_coef: number | null;
    /** The value terms the tournament kept, in table order. */
    kept_terms: ValueTermId[];
    base_held_out: number;
    base_loo: number;
    final_held_out: number;
    final_loo: number;
    flat_held_out: number;
    flat_loo: number;
  };
  value_terms: ValueTermRow[];
  odds_terms: OddsTermRow[];
  odds_summary: {
    /** The bandings the odds tournament kept, in selection order. */
    kept_terms: string[];
    global_share: number;
    base_held_out: number;
    base_loo: number;
    final_held_out: number;
    final_loo: number;
    v2_held_out: number;
    v2_loo: number;
  };
  odds: LaunchOdds;
  farm_accounting: FarmAccounting;
  bootstrap: { repeats: number; seed: number };
  integrity: IntegrityCheck[];
  census: Census;
  categories: CategoryFit[];
  watchlist_size: number;
  board_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

/** Which product rule flags a protocol, in the census's priority order; null when none does. */
function productReason(p: SnapshotProtocol): 'category' | 'versioned' | 'wrapped' | 'exchange' | null {
  if (p.category !== null && PRODUCT_CATEGORIES.has(p.category)) return 'category';
  if (VERSIONED.test(p.name)) return 'versioned';
  if (WRAPPED_WORDS.test(p.name)) return 'wrapped';
  if (EXCHANGE_PREFIXES.some((x) => p.name.startsWith(`${x} `))) return 'exchange';
  return null;
}

/**
 * The ranked board and the census that accounts for the whole snapshot: every watchlist
 * slug, plus every pre-token protocol that is not a wrapped, staked, bridged or versioned
 * product of another, strongest implied value first. Each plan carries its verdict step.
 */
export function buildBoard(snapshot: Snapshot, model: ValueModel, odds: OddsModel, acc: FarmAccounting = FARM_ACCOUNTING): { board: BoardRow[]; census: Census } {
  const watchlist = new Set(snapshot.watchlist);
  const chosen: SnapshotProtocol[] = [];
  const census: Census = {
    total: snapshot.protocols.length,
    ranked: 0,
    already_trading: 0,
    excluded_product_category: 0,
    excluded_versioned: 0,
    excluded_wrapped: 0,
    excluded_exchange_prefix: 0,
    watchlist_ranked_despite_product: 0,
  };
  for (const p of snapshot.protocols) {
    if (!isPreToken(p)) {
      census.already_trading++;
      continue;
    }
    const reason = productReason(p);
    if (watchlist.has(p.slug)) {
      chosen.push(p);
      if (reason !== null) census.watchlist_ranked_despite_product++;
      continue;
    }
    if (reason === null) {
      chosen.push(p);
      continue;
    }
    if (reason === 'category') census.excluded_product_category++;
    else if (reason === 'versioned') census.excluded_versioned++;
    else if (reason === 'wrapped') census.excluded_wrapped++;
    else census.excluded_exchange_prefix++;
  }
  const scored = chosen.map((p) => ({ p, score: scoreProtocol(p, snapshot.as_of, model, odds) }));
  scored.sort((a, b) => b.score.implied - a.score.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  const board = scored.map((s, i) => {
    const econ = farmEconomics(s.p, s.score.age_days, s.score.implied, acc);
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      listed_at: s.p.listed_at,
      age_days: s.score.age_days,
      on_watchlist: watchlist.has(s.p.slug),
      token_status: 'pre-token' as const,
      implied_value_usd: s.score.implied,
      model: {
        category_multiple: s.score.effective_multiple,
        multiple_basis: s.score.multiple_basis,
        category_peers: s.score.category_peers,
        growth_pct: s.score.growth_pct,
        growth_factor: s.score.growth_factor,
        age_factor: s.score.odds,
      },
      farm_steps: [...farmSteps(s.p, s.score.age_days), verdictStep(econ, acc)],
    };
  });
  census.ranked = board.length;
  return { board, census };
}

/** The already-trading comparison set, by market cap: the peers the multiples come from. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.category !== 'CEX')
    .sort((a, b) => b.mcap_usd! - a.mcap_usd! || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      symbol: p.symbol,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd!,
      change_7d: p.change_7d,
      mcap_tvl: p.tvl_usd > 0 ? round4(p.mcap_usd! / p.tvl_usd) : 0,
    }));
}

/**
 * The rank ranges: a seeded bootstrap over the peer fit's residuals. Each replicate adds a
 * resampled residual to every row's log fitted value, re-prices it at the row's own odds,
 * and re-ranks the board; a row's range is the 5th to 95th percentile of its ranks over
 * the replicates. The odds are held fixed: the range prices fit uncertainty, not odds
 * uncertainty. Fixed seed, so the ranges are the same on every build.
 */
export function bootstrapRankRanges(
  items: Array<{ slug: string; fitted_value: number; odds: number }>,
  residuals: number[],
  fit: FitConfig = FIT,
): Map<string, { lo: number; hi: number }> {
  const rand = mulberry32(fit.bootstrap_seed);
  const seen = new Map<string, number[]>(items.map((i) => [i.slug, []]));
  const base = items.map((i) => ({ slug: i.slug, logFitted: Math.log(Math.max(1, i.fitted_value)), odds: i.odds }));
  for (let b = 0; b < fit.bootstrap_repeats; b++) {
    const perturbed = base.map((r) => ({
      slug: r.slug,
      v: Math.max(1, Math.round(Math.exp(r.logFitted + residuals[Math.floor(rand() * residuals.length)]!) * r.odds)),
    }));
    perturbed.sort((x, y) => y.v - x.v || (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0));
    perturbed.forEach((r, i) => seen.get(r.slug)!.push(i + 1));
  }
  const out = new Map<string, { lo: number; hi: number }>();
  for (const [slug, ranks] of seen) {
    ranks.sort((x, y) => x - y);
    out.set(slug, {
      lo: ranks[Math.floor(0.05 * fit.bootstrap_repeats)]!,
      hi: ranks[Math.min(fit.bootstrap_repeats - 1, Math.floor(0.95 * fit.bootstrap_repeats))]!,
    });
  }
  return out;
}

/**
 * One row's implied value, re-derived from the published formula by a second, separate
 * path: the design row is assembled by hand in the documented term order and dotted with
 * the fitted coefficients, and the odds are recounted from the snapshot for the kept
 * bandings — nothing here calls the scorer the board was built with.
 */
export function rederiveImplied(p: SnapshotProtocol, snapshot: Snapshot, model: ValueModel, odds: OddsModel): number {
  const age = ageDays(snapshot.as_of, p.listed_at);
  const v: number[] = [1, Math.log(Math.max(1, p.tvl_usd))];
  if (model.spec.growth) v.push(clampN(p.change_7d ?? 0, -50, 100) / 100);
  if (model.spec.age) v.push(age === null ? model.form.medianLogAge : Math.log(1 + age));
  if (model.spec.tvlband) {
    const band = tvlBandIndex(p.tvl_usd);
    v.push(band === 1 ? 1 : 0, band === 2 ? 1 : 0, band === 3 ? 1 : 0);
  }
  if (model.spec.chains) v.push(Math.log(1 + p.chains.length));
  if (model.spec.placebo) v.push(placeboValue(p.slug));
  let logFitted = 0;
  for (let i = 0; i < v.length; i++) logFitted += v[i]! * model.form.beta[i]!;
  const offset = model.form.offsets.get(p.category ?? NO_CATEGORY);
  if (offset !== undefined) logFitted += offset.offset;
  let o = odds.global_share;
  if (odds.kept.length > 0) {
    let sum = 0;
    for (const id of odds.kept) {
      const banding = ODDS_BANDINGS.find((b) => b.id === id)!;
      const band = banding.band(p, snapshot.as_of);
      let n = 0;
      let k = 0;
      for (const q of snapshot.protocols) {
        if (banding.band(q, snapshot.as_of) !== band) continue;
        n++;
        if (!isPreToken(q)) k++;
      }
      sum += round4(n === 0 ? odds.global_share : (k + 1) / (n + 2));
    }
    o = round4(sum / odds.kept.length);
  }
  return Math.max(1, Math.round(Math.exp(logFitted) * o));
}

/**
 * The integrity strip's checks, run by the build on its own outputs: the census accounts
 * for the whole snapshot, the watchlist is covered, ranks run 1..N, implied values are
 * positive whole dollars and non-increasing with rank, farm steps sit inside the gate's
 * counts and lengths, and three named rows re-derive from the published formula to the
 * exact dollar the board prints.
 */
export function integrityChecks(snapshot: Snapshot, board: BoardRow[], census: Census, model: ValueModel, odds: OddsModel): IntegrityCheck[] {
  const checks: IntegrityCheck[] = [];
  const excluded = census.excluded_product_category + census.excluded_versioned + census.excluded_wrapped + census.excluded_exchange_prefix;
  const accounted = census.ranked + census.already_trading + excluded;
  checks.push({
    id: 'census',
    label: 'Census accounting',
    detail: `${census.ranked} ranked + ${census.already_trading} already trading + ${excluded} excluded = ${accounted} of ${census.total} protocols`,
    pass: accounted === census.total && census.total === snapshot.protocols.length,
  });
  const onBoard = new Set(board.map((r) => r.slug));
  const covered = snapshot.watchlist.filter((s) => onBoard.has(s)).length;
  checks.push({
    id: 'watchlist',
    label: 'Watchlist coverage',
    detail: `${covered} of ${snapshot.watchlist.length} watchlist slugs on the board`,
    pass: covered === snapshot.watchlist.length,
  });
  checks.push({
    id: 'ranks',
    label: 'Ranks run 1..N',
    detail: `ranks 1..${board.length}, no gaps, no repeats`,
    pass: board.every((r, i) => r.rank === i + 1),
  });
  let valuesOk = board.length > 0;
  for (let i = 0; i < board.length; i++) {
    const v = board[i]!.implied_value_usd;
    if (!Number.isSafeInteger(v) || v <= 0) valuesOk = false;
    if (i > 0 && v > board[i - 1]!.implied_value_usd) valuesOk = false;
  }
  checks.push({
    id: 'values',
    label: 'Implied values sound',
    detail: `positive whole dollars, non-increasing: $${board[0]!.implied_value_usd.toLocaleString('en-US')} at rank 1 down to $${board[board.length - 1]!.implied_value_usd.toLocaleString('en-US')} at rank ${board.length}`,
    pass: valuesOk,
  });
  let minSteps = Infinity;
  let maxSteps = 0;
  let minLen = Infinity;
  let maxLen = 0;
  for (const r of board) {
    minSteps = Math.min(minSteps, r.farm_steps.length);
    maxSteps = Math.max(maxSteps, r.farm_steps.length);
    for (const s of r.farm_steps) {
      const len = s.trim().length;
      minLen = Math.min(minLen, len);
      maxLen = Math.max(maxLen, len);
    }
  }
  checks.push({
    id: 'farm-steps',
    label: 'Farm steps in range',
    detail: `${minSteps}-${maxSteps} steps per plan, ${minLen}-${maxLen} trimmed characters each (gate: 3-12 steps, 20-600 chars)`,
    pass: minSteps >= 3 && maxSteps <= 12 && minLen >= 20 && maxLen <= 600,
  });
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const picks = [board[0]!, board[Math.floor(board.length / 2)]!, board[board.length - 1]!];
  const parts: string[] = [];
  let spotOk = true;
  for (const r of picks) {
    const again = rederiveImplied(bySlug.get(r.slug)!, snapshot, model, odds);
    if (again !== r.implied_value_usd) spotOk = false;
    parts.push(`${r.slug} $${again.toLocaleString('en-US')}`);
  }
  checks.push({
    id: 'rederive',
    label: 'Formula re-derivation',
    detail: `3 rows recomputed from the published formula match the board: ${parts.join(' · ')}`,
    pass: spotOk,
  });
  return checks;
}

/** The board, the live set, the fitted model and the census, as one radar dataset. */
export function buildRadar(snapshot: Snapshot, fit: FitConfig = FIT, acc: FarmAccounting = FARM_ACCOUNTING): { board: BoardRow[]; radar: RadarData } {
  const { model, rows: peerRowList } = fitValueModel(snapshot, fit);
  const oddsModel = buildOddsModel(snapshot, fit);
  const odds = launchOdds(snapshot);
  const { board, census } = buildBoard(snapshot, model, oddsModel, acc);
  const live = liveRows(snapshot);
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const residuals = peerRowList.map((r) => r.y - predictForm(model.form, r));
  const scores = new Map(board.map((r) => {
    const p = bySlug.get(r.slug)!;
    return [r.slug, scoreProtocol(p, snapshot.as_of, model, oddsModel)] as const;
  }));
  const ranges = bootstrapRankRanges(
    board.map((r) => ({ slug: r.slug, fitted_value: scores.get(r.slug)!.fitted_value, odds: scores.get(r.slug)!.odds })),
    residuals,
    fit,
  );
  const integrity = integrityChecks(snapshot, board, census, model, oddsModel);
  const refTvl = 100_000_000;
  const categories: CategoryFit[] = model.categories.map((c) => ({
    category: c.category,
    peers: c.peers,
    offset: c.offset,
    basis: c.basis,
    multiple_at_ref: round4(Math.exp(model.intercept + c.offset) * refTvl ** (model.slope - 1)),
  }));
  const vt = model.tournament;
  const ot = oddsModel.tournament;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    fit: {
      peers: model.peers,
      intercept: model.intercept,
      slope: model.slope,
      growth_coef: model.growth_coef,
      age_coef: model.age_coef,
      tvlband_coefs: model.tvlband_coefs,
      chains_coef: model.chains_coef,
      placebo_coef: model.placebo_coef,
      kept_terms: vt.kept_terms,
      base_held_out: vt.base_held_out,
      base_loo: vt.base_loo,
      final_held_out: vt.final_held_out,
      final_loo: vt.final_loo,
      flat_held_out: vt.flat_held_out,
      flat_loo: vt.flat_loo,
    },
    value_terms: vt.terms,
    odds_terms: ot.terms,
    odds_summary: {
      kept_terms: ot.kept_terms,
      global_share: oddsModel.global_share,
      base_held_out: ot.base_held_out,
      base_loo: ot.base_loo,
      final_held_out: ot.final_held_out,
      final_loo: ot.final_loo,
      v2_held_out: ot.v2_held_out,
      v2_loo: ot.v2_loo,
    },
    odds,
    farm_accounting: acc,
    bootstrap: { repeats: fit.bootstrap_repeats, seed: fit.bootstrap_seed },
    integrity,
    census,
    categories,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    live_size: live.length,
    rows: board.map((r) => {
      const p = bySlug.get(r.slug)!;
      const score = scores.get(r.slug)!;
      const econ = farmEconomics(p, r.age_days, r.implied_value_usd, acc);
      const range = ranges.get(r.slug)!;
      return {
        rank: r.rank,
        slug: r.slug,
        name: r.name,
        category: r.category,
        chains: r.chains,
        tvl_usd: r.tvl_usd,
        change_7d: r.change_7d,
        listed_at: r.listed_at,
        age_days: r.age_days,
        on_watchlist: r.on_watchlist,
        implied_value_usd: r.implied_value_usd,
        fitted_value_usd: Math.round(score.fitted_value),
        multiple: r.model.category_multiple,
        multiple_basis: r.model.multiple_basis,
        category_peers: r.model.category_peers,
        growth_factor: r.model.growth_factor,
        odds: score.odds,
        odds_parts: score.odds_parts,
        verdict: econ.verdict,
        cost_usd: econ.cost_usd,
        weeks: econ.weeks,
        hours: econ.hours,
        expected_usd: econ.expected_usd,
        net_usd: econ.expected_minus_cost,
        capital_usd: econ.capital_usd,
        tbill_usd: econ.tbill_usd,
        net_per_hour: econ.net_per_hour,
        bench_per_hour: econ.bench_per_hour,
        break_even_share: econ.break_even_share,
        rank_lo: range.lo,
        rank_hi: range.hi,
        farm_steps: r.farm_steps,
      };
    }),
    live,
  };
  return { board, radar };
}

/** Why a board is not one the gate will take, or null: the gate's own rules, checked early. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `the board holds ${board.length} rows, outside 100..4000`;
  const snapshotSlugs = new Set(snapshot.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  for (const r of board) {
    if (!snapshotSlugs.has(r.slug)) return `${r.slug} is not a protocol in the snapshot`;
    if (seen.has(r.slug)) return `${r.slug} appears twice`;
    seen.add(r.slug);
    if (typeof r.name !== 'string' || r.name.length === 0) return `${r.slug} has no name`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug} has a farm step of ${t.length} trimmed characters`;
    }
  }
  const missing = snapshot.watchlist.filter((s) => !seen.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  const byRank = [...board].sort((a, b) => a.rank - b.rank);
  for (let i = 1; i < byRank.length; i++) {
    if (byRank[i]!.implied_value_usd > byRank[i - 1]!.implied_value_usd) return `rank ${i + 1} outranks rank ${i} on implied value`;
  }
  if (board.length >= 2 && byRank[0]!.implied_value_usd === byRank[byRank.length - 1]!.implied_value_usd) {
    return 'every row shares one implied value: a board that ranks nothing by value is not a ranking';
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch, no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
