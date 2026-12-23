// The planning pipeline: candidates → score → advisories → rank → conditions.
// Providers are injected, so the same code runs on the server, in tests with
// fixtures, and (later) on device.

import { cumulativeKm, distKm, encodePolyline, paddedBBox, pointInGeometry, resample, type LatLon } from './geo.ts';
import { FEATURE_FAMILY, type ScenicFeature } from './features.ts';
import { candidateWaypointSets, clusterSpots, corridorBBox, detourProbes, scenicSections, type Spot } from './candidates.ts';
import { bendiness, bestStretch, describe, reliefStats, scoreRoute, SCORE_MODEL, type RouteGeometry, type ScoredRoute, type SegmentSample } from './score.ts';
import { rankRoutes, retraced } from './rank.ts';
import { assessConditions, weatherSamplePoints, type HourlyForecast } from './conditions.ts';
import { isBlocked, routeAdvisories, type Advisory, type Zone } from './advisories.ts';
import { appleMapsUrl, googleMapsUrl, shapingPoints } from './exports.ts';
import { compareRoutes } from './compare.ts';
import { suggestStops, type StopPlace, type StopSource } from './stops.ts';
import type { Interest, PlanRequest, PlanResponse, Preferences, RouteOption, RouteStyle, Vehicle } from './contracts.ts';

/** What each route style means: time budget as a share of the fastest drive, and what a minute costs in ranking. */
/** Longer than this as the crow flies is not one day's scenic drive (and usually a wrong start point). */
export const MAX_DIRECT_KM = 900;

/** Straight-line km from which a plan is searched in short hops instead of end to end. */
export const LONG_KM = 150;
/** From here on, country roads all the way may not fit the time, so also try one scenic section off the fast road. */
export const SECTION_KM = 60;
/** Rough extra minutes per straight km when a whole trip avoids the fast roads. */
const ALL_SCENIC_MIN_PER_KM = 0.9;

/** Km along the line where it comes closest to p. */
function kmAlong(line: LatLon[], p: LatLon): number {
  const cum = cumulativeKm(line);
  let best = Infinity, at = 0;
  line.forEach((q, i) => { const d = distKm(q, p); if (d < best) { best = d; at = cum[i]; } });
  return at;
}

/** The longest straight stretch between consecutive points: what decides how slow a search is. */
const longestHopKm = (points: LatLon[]) => Math.max(0, ...points.slice(1).map((b, i) => distKm(points[i], b)));

export interface StyleRules {
  /** Time budget: this share of the fastest drive, within min..max minutes. */
  share: number; min: number; max: number;
  /** Over-budget slack when the driver set no limit (0.1 = 10%). */
  slack: number;
  /** What one extra minute costs in ranking points. */
  pointsPerMinute: number;
  /** Points per km of scenery beyond what the fastest road already has: the amount of beauty, not only its average. */
  pointsPerScenicKm: number;
  /** Twisty roads tire: points lost per °/km of heading change above `twistyFrom` (hairpin stacks, white lanes). */
  twistyFrom: number; pointsPerTwist: number;
  /** "Most beautiful" is a real detour: routes under this share of the budget only show when nothing longer fits. */
  minExtraShare: number;
  /** Which order the routes are shown in: beauty first, or the best trade-off (time counted) first. */
  order: 'beauty' | 'value';
  strengths: number[];
}

/**
 * Three clearly different drives (field test, Nov 2026: Relaxed and Most beautiful came out nearly the same):
 * - Relaxed: the calm, easy road. A small detour at most, gentle curves; time costs a lot.
 * - Scenic: the beautiful way, within reason.
 * - Most beautiful: the drive is the day. Goes the long way to take in more scenery, about double the drive.
 */
export const STYLES: Record<RouteStyle, StyleRules> = {
  relaxed: { share: 0.3, min: 15, max: 40, slack: 0.5, pointsPerMinute: 0.6, pointsPerScenicKm: 0, twistyFrom: 140, pointsPerTwist: 0.2, minExtraShare: 0, order: 'value', strengths: [1] },
  scenic: { share: 0.4, min: 20, max: 90, slack: 0.1, pointsPerMinute: 0.15, pointsPerScenicKm: 0.1, twistyFrom: 0, pointsPerTwist: 0, minExtraShare: 0, order: 'beauty', strengths: [1, 2, 3] },
  most_beautiful: { share: 1, min: 40, max: 150, slack: 0.1, pointsPerMinute: 0, pointsPerScenicKm: 0.5, twistyFrom: 0, pointsPerTwist: 0, minExtraShare: 0.4, order: 'value', strengths: [2, 3] },
};

/** Km of scenery on a route: length weighted by how scenic it is (0..1). */
export const scenicKm = (km: number, scenery: number) => (km * scenery) / 100;

/**
 * How good a route is for this style, before time is counted: the score, plus the scenery it adds over the
 * fastest road (Most beautiful), minus tiring twists (Relaxed). `bendsPerKm` is heading change in °/km.
 */
export function beautyFor(style: RouteStyle, score: number, km: number, scenery: number, baseScenicKm = 0, bendsPerKm = 0): number {
  const s = STYLES[style];
  return score + s.pointsPerScenicKm * Math.max(0, scenicKm(km, scenery) - baseScenicKm) - (s.pointsPerTwist ? s.pointsPerTwist * Math.max(0, bendsPerKm - s.twistyFrom) : 0);
}

/** Extra-time budget for a style, optionally capped by the driver. */
export function budgetMinutes(style: RouteStyle, fastestMinutes: number, cap?: number): number {
  const s = STYLES[style];
  const b = Math.round(Math.min(s.max, Math.max(s.min, fastestMinutes * s.share)));
  return cap == null ? b : Math.min(b, cap);
}

/**
 * Interests boost the places the driver loves. Used to choose detours and to rank routes; the score shown
 * stays the plain one, so picking "Lakes & coast" never makes every route look worse.
 */
export function applyInterests(features: ScenicFeature[], interests: Interest[], boost = 2): ScenicFeature[] {
  const fams = new Set<string>(interests.filter((i) => i !== 'quiet'));
  if (!fams.size) return features;
  return features.map((f) => (fams.has(FEATURE_FAMILY[f.type] === 'roads' ? 'views' : FEATURE_FAMILY[f.type]) ? { ...f, weight: f.weight * boost } : f));
}

/** Towing and big vehicles: never gravel, and only the gentler scenic strengths. */
function vehicleRules(vehicle: Vehicle, prefs: Preferences, strengths: number[]): { prefs: Preferences; strengths: number[] } {
  if (vehicle === 'car') return { prefs, strengths };
  const maxStrength = vehicle === 'caravan' ? 1 : 2;
  const s = [...new Set(strengths.map((x) => Math.min(x, maxStrength)))];
  return { prefs: { ...prefs, avoidUnpaved: true }, strengths: s.length ? s : [1] };
}

export interface RouteStep {
  atKm: number;
  text: string;
  /** GraphHopper sign: -3 sharp left … 0 straight … 3 sharp right, 4 arrive, 5 via, 6 roundabout. */
  sign: number;
  street: string;
  lat: number;
  lon: number;
}

export interface RoutedPath extends RouteGeometry {
  motorwayKmByCountry?: Record<string, number>;
  steps?: RouteStep[];
  /** The part between two km marks as a route of its own. Routers that can't do it leave it out. */
  slice?: (fromKm: number, toKm: number) => RoutedPath;
}

/** Drive one path after the other. Each must start where the one before ends. */
export function joinPaths(paths: RoutedPath[]): RoutedPath {
  const sum = (f: (p: RoutedPath) => number | undefined) => paths.reduce((s, p) => s + (f(p) ?? 0), 0);
  const byCountry: Record<string, number> = {};
  const line: LatLon[] = [];
  const steps: RouteStep[] = [];
  let unpavedAtKm: number | undefined;
  let before = 0;
  paths.forEach((p, i) => {
    for (const [c, km] of Object.entries(p.motorwayKmByCountry ?? {})) byCountry[c] = (byCountry[c] ?? 0) + km;
    line.push(...(i ? p.line.slice(1) : p.line));
    // Only the last path really arrives (sign 4).
    for (const s of p.steps ?? []) if (s.sign !== 4 || i === paths.length - 1) steps.push({ ...s, atKm: Math.round((before + s.atKm) * 100) / 100 });
    if (unpavedAtKm == null && p.unpavedAtKm != null) unpavedAtKm = before + p.unpavedAtKm;
    before += p.km;
  });
  return {
    line, km: before, minutes: sum((p) => p.minutes), motorwayKm: sum((p) => p.motorwayKm), unpavedKm: sum((p) => p.unpavedKm),
    ...(unpavedAtKm != null ? { unpavedAtKm } : {}), tollKm: sum((p) => p.tollKm), ferryKm: sum((p) => p.ferryKm), urbanKm: sum((p) => p.urbanKm),
    motorwayKmByCountry: byCountry, ...(steps.length ? { steps } : {}),
  };
}

export interface RouteOptions {
  profile: 'fastest' | 'scenic';
  /** 1 = gentle preference for small roads, 3 = strong. Scenic profile only. */
  strength?: number;
  avoidZones?: Zone[];
  prefs: Preferences;
  /** Caravans and campervans keep off narrow lanes. */
  vehicle?: Vehicle;
}

export interface Router {
  readonly name: string;
  readonly supportsScenic: boolean;
  readonly attribution?: string;
  route(points: LatLon[], opts: RouteOptions): Promise<RoutedPath>;
  alternatives?(points: LatLon[], opts: RouteOptions): Promise<RoutedPath[]>;
}

export interface FeatureSource {
  readonly attribution?: string;
  features(bbox: [number, number, number, number]): Promise<ScenicFeature[]>;
}

export interface ElevationSource {
  readonly attribution?: string;
  /** Metres for each point (null where unknown). */
  elevations(points: LatLon[]): Promise<(number | null)[]>;
}

export interface WeatherSource {
  readonly attribution?: string;
  /** Hourly forecast for each point. */
  hourly(points: LatLon[]): Promise<HourlyForecast[][]>;
}

export interface SegmentSource {
  readonly attribution?: string;
  sample(line: LatLon[]): Promise<SegmentSample[] | null>;
}

export interface Providers {
  router: Router;
  features: FeatureSource;
  elevation?: ElevationSource;
  weather?: WeatherSource;
  segments?: SegmentSource;
  zones?: (bbox: [number, number, number, number]) => Zone[] | Promise<Zone[]>;
  /** Cafés, agriturismi, wineries and viewpoints with parking, for "stops worth making". */
  stops?: StopSource;
}

/**
 * Optional extras a plan can include. All on by default; a plan tier can switch them off
 * (see docs/FEATURES.md) without touching the planner.
 */
export interface PlanFeatures {
  /** "Leave at 15:40 to reach Pienza in golden light." */
  goldenDeparture?: boolean;
  /** Viewpoints, coffee, lunch and wine stops along each route. */
  stops?: boolean;
}

export interface PlanOptions {
  now?: Date;
  id?: () => string;
  concurrency?: number;
  /**
   * Time for the scenic searches, in ms. When it runs out the plan goes on with what has been found, so a
   * long trip or a busy server still answers before the app gives up (45 s).
   */
  searchMs?: number;
  timeZone?: string;
  log?: (msg: string, extra?: unknown) => void;
  features?: PlanFeatures;
  /** Tuning hook: every scored candidate before ranking (scripts/compare-styles.ts). */
  onCandidates?: (c: { source: string; km: number; minutes: number; motorwayKm?: number; unpavedKm?: number; urbanKm?: number; score: number; fit: number; parts: ScoredRoute['parts']; line: LatLon[]; highlights: string[] }[]) => void;
}

interface Candidate {
  source: RouteOption['source'];
  path: RoutedPath;
  stops: Spot[];
}

/** Weather and sun verdict as a 0–100 "light" score. */
const LIGHT = { great: 95, good: 75, mixed: 45, poor: 15 } as const;

/** About 48 evenly spaced heights, gaps filled from neighbours; nothing when unknown. */
function profile(e: (number | null)[] | null): number[] | undefined {
  if (!e) return undefined;
  const known = e.map((v, i) => [i, v] as const).filter((x): x is readonly [number, number] => Number.isFinite(x[1]));
  if (known.length < 2) return undefined;
  const n = Math.min(48, e.length);
  return Array.from({ length: n }, (_, k) => {
    const at = (k / (n - 1)) * (e.length - 1);
    const near = known.reduce((b, x) => (Math.abs(x[0] - at) < Math.abs(b[0] - at) ? x : b));
    return Math.round(near[1]);
  });
}

interface Evaluated extends Candidate {
  minutes: number;
  /** Elevations sampled along the line, when known. */
  elev: (number | null)[] | null;
  line: LatLon[];
  scored: ScoredRoute;
  /** Score with the driver's interests boosted; used to choose, not shown. */
  fit: number;
  advisories: Advisory[];
}

export class PlanError extends Error {
  readonly status: number;
  constructor(message: string, status = 422) {
    super(message);
    this.status = status;
  }
}

/** The scenic searches get this long by default; see PlanOptions.searchMs. */
export const SEARCH_MS = 22000;

/** Rejects when `ms` pass first. The work itself is not cancelled; its result is ignored. */
function within<R>(work: Promise<R>, ms: number): Promise<R> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('out of search time')), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = { status: 'fulfilled', value: await fn(items[i], i) }; }
      catch (reason) { out[i] = { status: 'rejected', reason }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function labelFor(r: Evaluated, best: Evaluated, fastestMinutes: number): string {
  // The fastest road is never called scenic, even when nothing better fits the time.
  if (r.source === 'fastest') return 'Fastest';
  if (r === best) return 'Most scenic';
  if (r.minutes - fastestMinutes < 10) return 'Scenic and quick';
  if (r.scored.score >= best.scored.score - 5) return 'Also beautiful';
  return 'Balanced';
}

export async function planRoutes(req: PlanRequest, p: Providers, opts: PlanOptions = {}): Promise<PlanResponse> {
  const now = opts.now ?? new Date();
  const log = opts.log ?? (() => {});
  const planId = opts.id?.() ?? Math.random().toString(36).slice(2, 10);
  const warnings: string[] = [];
  const required: LatLon[] = [req.origin, ...req.stops, req.destination];
  // Under 200 m end to end there is no drive to plan; say so instead of returning a 0 km "route".
  if (required.slice(1).every((pt, i) => distKm(required[i], pt) < 0.2)) throw new PlanError('Start and destination are the same place.');
  const departure = req.departAt ? new Date(req.departAt) : now;
  // Back to where you started, through at least one stop: a round trip.
  const isLoop = req.stops.length > 0 && distKm(req.origin, req.destination) < 0.5;

  const style = STYLES[req.style];
  const rules = vehicleRules(req.vehicle, req.prefs, style.strengths);
  // Before the fastest route is known, estimate it from the straight line (about 1.1 min per km).
  const directKm = required.slice(1).reduce((s, b, i) => s + distKm(required[i], b), 0);
  if (directKm > MAX_DIRECT_KM) throw new PlanError("That's more than a day's drive. Plan it as a journey with several days.");
  const area = corridorBBox(required, budgetMinutes(req.style, directKm * 1.1, req.extraMinutes));
  const allZones = p.zones ? await p.zones(area) : [];
  // A ZTL around the start or destination can't be avoided: say so once, and don't flag every route.
  const endpoints = [req.origin, req.destination];
  const zones = allZones.filter((z) => !(z.properties.kind === 'ztl' && endpoints.some((e) => pointInGeometry(e, z.geometry))));
  for (const z of allZones) {
    if (zones.includes(z)) continue;
    const where = pointInGeometry(req.origin, z.geometry) ? 'You start' : 'Your destination is';
    warnings.push(`${where} inside the ${z.properties.name} ZTL (limited traffic zone): drive in only with a permit or a hotel registration, otherwise park outside.`);
  }
  const ztl = zones.filter((z) => z.properties.kind === 'ztl');
  const base = { prefs: rules.prefs, avoidZones: ztl, vehicle: req.vehicle };

  // 1. Fastest route: the budget anchor. Without it there is nothing to plan.
  let fastest: RoutedPath;
  try {
    fastest = await p.router.route(required, { ...base, profile: 'fastest' });
  } catch (e) {
    log('fastest route failed', e);
    // A self-hosted map covers only the regions imported so far; say so rather than "no route".
    if (/outside|out of bounds|cannot find point|point_not_found|not found within/i.test(String((e as Error)?.message ?? e)))
      throw new PlanError("One of these places is outside the area Panoramica covers so far. Try a trip within central Italy.");
    throw new PlanError('No route found between these places.');
  }

  const budget = budgetMinutes(req.style, fastest.minutes, req.extraMinutes);

  // 2. Scenic features in the corridor.
  let features: ScenicFeature[] = [];
  try {
    features = await p.features.features(area);
  } catch (e) {
    log('features failed', e);
    warnings.push('Scenic places could not be loaded; scores are based on roads and hills only.');
  }
  const loved = applyInterests(features, req.interests);
  // A place inside a ZTL can't be driven to, so it is no use as a place to route through.
  const spots = clusterSpots(loved).filter((s) => !ztl.some((z) => pointInGeometry(s, z.geometry)));

  // 3. Candidates.
  const jobs: { source: Candidate['source']; points: LatLon[]; stops: Spot[]; opts: RouteOptions; alt?: boolean; section?: { fromKm: number; toKm: number } }[] = [];
  // Long drives: the cost of a scenic search grows with the square of its length, so keep the searches short
  // and few at a time. Skip routes that avoid the fast roads all the way when they can't fit the time.
  const long = directKm > LONG_KM;
  const allTheWay = !long || !fastest.slice || directKm * ALL_SCENIC_MIN_PER_KM <= budget * 1.2;
  if (p.router.supportsScenic && fastest.slice && directKm > SECTION_KM && directKm * ALL_SCENIC_MIN_PER_KM > budget * 0.7) {
    const keepKm = req.stops.map((s) => kmAlong(fastest.line, s));
    for (const s of scenicSections(fastest.line, spots, budget, keepKm)) {
      const strength = Math.min(2, Math.max(...rules.strengths));
      jobs.push({ source: s.via ? 'via_spots' : 'scenic_model', points: [s.from, ...(s.via ? [s.via] : []), s.to], stops: s.via ? [s.via] : [], opts: { ...base, profile: 'scenic', strength }, section: s });
    }
  }
  const strengths = long ? [Math.max(...rules.strengths)] : rules.strengths;
  if (p.router.supportsScenic && allTheWay) {
    for (const strength of strengths) jobs.push({ source: 'scenic_model', points: required, stops: [], opts: { ...base, profile: 'scenic', strength } });
  }
  if (p.router.alternatives && !long) jobs.push({ source: 'alternative', points: required, stops: [], opts: { ...base, profile: p.router.supportsScenic ? 'scenic' : 'fastest', strength: 1 }, alt: true });

  // Spot detours per leg, with the time budget shared out by leg length.
  const legSets: Spot[][][] = [];
  const legLen = required.slice(1).map((b, i) => distKm(required[i], b));
  const totalDirect = legLen.reduce((a, b) => a + b, 0) || 1;
  for (let i = 1; i < required.length; i++) {
    const share = budget * (legLen[i - 1] / totalDirect);
    const sets = candidateWaypointSets(required[i - 1], required[i], spots, share, long ? 40 : 8).slice(1);
    if (long) {
      const hop = new Map(sets.map((s) => [s, longestHopKm([required[i - 1], ...s, required[i]])]));
      sets.sort((a, b) => hop.get(a)! - hop.get(b)!);
    }
    // No scenic places known for this leg: still explore side roads so hills and bends can win.
    legSets.push(sets.length ? sets : detourProbes(required[i - 1], required[i], share));
  }
  const maxVia = Math.max(0, ...legSets.map((s) => s.length));
  for (let k = 0; k < (allTheWay ? Math.min(maxVia, long ? 3 : 7) : 0); k++) {
    const points: LatLon[] = [required[0]];
    const stops: Spot[] = [];
    legSets.forEach((sets, i) => {
      const set = sets.length ? sets[Math.min(k, sets.length - 1)] : [];
      points.push(...set, required[i + 1]);
      stops.push(...set);
    });
    if (stops.length) jobs.push({ source: 'via_spots', points, stops, opts: { ...base, profile: p.router.supportsScenic ? 'scenic' : 'fastest', strength: 1 } });
  }

  if (long) jobs.sort((a, b) => longestHopKm(a.points) - longestHopKm(b.points));

  const searchUntil = Date.now() + (opts.searchMs ?? SEARCH_MS);
  const results = await pool(jobs, long ? Math.min(2, opts.concurrency ?? 2) : opts.concurrency ?? 4, async (j): Promise<Candidate[]> => {
    const left = searchUntil - Date.now();
    if (left <= 0) throw new Error('out of search time');
    if (j.alt) return (await within(p.router.alternatives!(j.points, j.opts), left)).map((path) => ({ source: j.source, path, stops: [] }));
    const search = async (points: LatLon[]) => within(p.router.route(points, j.opts), searchUntil - Date.now());
    if (!j.section) return [{ source: j.source, path: await search(j.points), stops: j.stops }];
    const { fromKm, toKm } = j.section;
    const whole = (middle: RoutedPath) => joinPaths([...(fromKm > 0 ? [fastest.slice!(0, fromKm)] : []), middle, fastest.slice!(toKm, Infinity)]);
    try {
      return [{ source: j.source, path: whole(await search(j.points)), stops: j.stops }];
    } catch (e) {
      if (!j.stops.length || searchUntil - Date.now() <= 0) throw e;
      // The place on the way can't be reached by car: the section itself is still worth driving.
      return [{ source: 'scenic_model', path: whole(await search([j.points[0], j.points[j.points.length - 1]])), stops: [] }];
    }
  });
  const candidates: Candidate[] = [{ source: 'fastest', path: fastest, stops: [] }];
  for (const r of results) if (r.status === 'fulfilled') candidates.push(...r.value); else log('candidate failed', r.reason);

  // 4. Score every candidate (elevation + segment samples fetched per route, in parallel).
  // Elevation for every candidate in one batched request (the free service is rate-limited per call).
  const elevPts = candidates.map((c) => resample(c.path.line, Math.max(0.5, c.path.km / 90)).slice(0, 100));
  let elevs: (number | null)[][] | null = null;
  if (p.elevation) {
    try {
      const flat = await p.elevation.elevations(elevPts.flat());
      let k = 0;
      elevs = elevPts.map((pts) => { const out = flat.slice(k, k + pts.length); k += pts.length; return out; });
    } catch (e) { log('elevation failed', e); }
  }
  const evaluated = (await pool(candidates, opts.concurrency ?? 4, async (c, ci): Promise<Evaluated> => {
    const relief = elevs ? reliefStats(elevs[ci]) : null;
    let segments: SegmentSample[] | null = null;
    if (p.segments) { try { segments = await p.segments.sample(c.path.line); } catch (e) { log('segments failed', e); } }
    const quiet = req.interests.includes('quiet');
    const scored = scoreRoute({ route: c.path, features, relief, segments, quiet });
    // What this driver would think of it: the same score with their loved places counted double.
    const fit = loved === features ? scored.score : scoreRoute({ route: c.path, features: loved, relief, segments, quiet }).score;
    const advisories = routeAdvisories({
      line: c.path.line, unpavedKm: c.path.unpavedKm, unpavedAtKm: c.path.unpavedAtKm, tollKm: c.path.tollKm, ferryKm: c.path.ferryKm,
      motorwayKmByCountry: c.path.motorwayKmByCountry, zones, date: departure, prefs: rules.prefs,
    });
    // A round trip that comes back the same way is half a drive: count it down.
    const loopFit = isLoop ? fit * (1 - 0.6 * retraced(c.path.line, req.origin)) : fit;
    return { ...c, minutes: c.path.minutes, line: c.path.line, elev: elevs ? elevs[ci] : null, scored, fit: loopFit, advisories };
  })).flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  if (p.elevation && reliefMissing(evaluated)) warnings.push('Elevation was unavailable; hill scores are estimated.');

  // 5. Drop blocked routes (ZTL, gravel with a rental car, closed pass) unless nothing else is left.
  let usable = evaluated.filter((r) => !isBlocked(r.advisories));
  if (!usable.length) {
    usable = evaluated;
    warnings.push('Every route has a restriction; check the advisories before you drive.');
  }

  opts.onCandidates?.(usable.map((r) => ({ source: r.source, km: r.path.km, minutes: r.minutes, motorwayKm: r.path.motorwayKm, unpavedKm: r.path.unpavedKm, urbanKm: r.path.urbanKm, score: r.scored.score, fit: r.fit, parts: r.scored.parts, line: r.line, highlights: r.scored.highlights.map((h) => h.name) })));
  const fastestMinutes = fastest.minutes;
  // An explicit time limit is a promise: no slack over it. The style budget may stretch by 10%.
  const slack = req.extraMinutes != null ? 0 : style.slack;
  const plain = evaluated.find((r) => r.source === 'fastest');
  const baseScenicKm = plain ? scenicKm(plain.path.km, plain.scored.parts.scenery) : 0;
  const twists = new Map(usable.map((r) => [r, style.pointsPerTwist ? bendiness(r.line) : 0]));
  const value = (r: Evaluated, score: number) => beautyFor(req.style, score, r.path.km, r.scored.parts.scenery, baseScenicKm, twists.get(r));
  // "Most beautiful" leaves the quick roads to the other styles, unless nothing longer fits.
  const floor = style.minExtraShare * budget;
  const fits = (r: Evaluated) => r.minutes - fastestMinutes <= budget * (1 + slack) + 0.5;
  const candidatesForStyle = floor > 0 && usable.some((r) => fits(r) && r.minutes - fastestMinutes >= floor) ? usable.filter((r) => r.minutes - fastestMinutes >= floor) : usable;
  const chosen = rankRoutes(candidatesForStyle.map((r) => ({ r, minutes: r.minutes, line: r.line, scored: { score: value(r, r.fit) } })), fastestMinutes, budget, req.maxRoutes, style.pointsPerMinute, slack).map((x) => x.r);
  // Scenic shows the most beautiful first, ignoring time (that already decided which to keep); ties: quicker first.
  // Relaxed shows the best easy drive first (time counted); Most beautiful the one with the most scenery.
  const shown = (r: Evaluated) => value(r, r.scored.score) - (style.order === 'value' ? style.pointsPerMinute * Math.max(0, r.minutes - fastestMinutes) : 0);
  const ranked = [...chosen].sort((a, b) => shown(b) - shown(a) || a.minutes - b.minutes);
  const best = ranked[0] ?? null;

  // 6. Weather and light for the chosen routes: one batched forecast call.
  const samplesPer = ranked.map((r) => weatherSamplePoints(r.line, r.path.km, r.minutes, departure, 4));
  let forecasts: HourlyForecast[][][] = ranked.map(() => []);
  if (p.weather && ranked.length) {
    try {
      const flat = await p.weather.hourly(samplesPer.flat().map((s) => s.point));
      forecasts = samplesPer.map((s, i) => flat.slice(i * 4, i * 4 + s.length));
    } catch (e) {
      log('weather failed', e);
      warnings.push('Weather is unavailable right now; light and sunset are still shown.');
    }
  }

  // 7. Stops worth making: one lookup for the area of all chosen routes.
  let stopPlaces: StopPlace[] = [];
  if (p.stops && opts.features?.stops !== false && ranked.length) {
    try { stopPlaces = await p.stops.stops(paddedBBox(ranked.flatMap((r) => [r.line[0], ...resample(r.line, 5)]), 2)); }
    catch (e) { log('stops failed', e); }
  }

  // The start and finish towns by name too ("Siena, Tuscany" -> "siena"), wherever OSM puts their node.
  const endNames = [req.origin.label, req.destination.label].flatMap((l) => (l ? [l.split(',')[0].trim().toLowerCase()] : []));
  if (best && best.source === 'fastest' && best.path.km > 0 && (best.path.motorwayKm ?? 0) / best.path.km > 0.5)
    warnings.push(`No quieter road fits your time, so the fastest road leads.${req.extraMinutes != null ? ' Allow more time.' : req.style !== 'most_beautiful' ? ' Try "Most beautiful".' : ''}`);
  // The fastest road is the baseline: each route's detours from it.
  const routes: RouteOption[] = ranked.map((r, i) => {
    const highlights = r.scored.highlights.filter((h) => !endNames.includes(h.name.toLowerCase()));
    const vs = r.source === 'fastest'
      ? { extraKm: 0, extraMinutes: 0, sharedPct: 100, detours: [] }
      : compareRoutes({ line: r.line, km: r.path.km, minutes: r.minutes, places: highlights }, { line: fastest.line, km: fastest.km, minutes: fastestMinutes });
    const stretch = bestStretch(r.scored.near, r.path.km);
    const mid = stretch ? (stretch.fromKm + stretch.toKm) / 2 : null;
    const bestPlace = mid == null ? null : [...highlights].filter((h) => h.name && stretch && h.atKm >= stretch.fromKm && h.atKm <= stretch.toKm).sort((a, b) => Math.abs(a.atKm - mid) - Math.abs(b.atKm - mid))[0]?.name ?? null;
    const conditions = assessConditions({ line: r.line, km: r.path.km, minutes: r.minutes, departure, forecasts: forecasts[i], bestStretch: stretch, bestPlace, now, golden: opts.features?.goldenDeparture !== false, timeZone: opts.timeZone });
    const suggestedStops = stopPlaces.length ? suggestStops({ line: r.line, km: r.path.km, minutes: r.minutes, departure, places: stopPlaces, bestStretch: stretch, loveWine: req.interests.includes('countryside'), timeZone: opts.timeZone }) : [];
    const handoffPts = shapingPoints(r.line, [...req.stops, ...r.stops.filter((s) => s.count > 0)]);
    return {
      id: `${planId}-${i + 1}`,
      rank: i + 1,
      label: labelFor(r, best!, fastestMinutes),
      source: r.source,
      score: r.scored.score,
      parts: { ...r.scored.parts, light: conditions ? LIGHT[conditions.verdict] : null },
      summary: describe(r.scored),
      km: Math.round(r.path.km * 10) / 10,
      minutes: Math.round(r.minutes),
      extraMinutes: Math.max(0, Math.round(r.minutes - fastestMinutes)),
      polyline: encodePolyline(r.line, 5),
      bbox: paddedBBox(r.line, 0),
      highlights,
      scenicStops: r.stops.filter((s) => s.count > 0).map((s) => ({ lat: s.lat, lon: s.lon, name: s.name, types: s.types })),
      bestStretch: stretch,
      elevation: profile(r.elev),
      ...(r.path.steps?.length ? { steps: r.path.steps } : {}),
      conditions,
      advisories: r.advisories,
      vsFastest: vs,
      ...(suggestedStops.length ? { suggestedStops } : {}),
      handoff: {
        googleMaps: googleMapsUrl(req.origin, req.destination, handoffPts),
        appleMaps: appleMapsUrl(req.origin, req.destination, r.stops[0]),
      },
    };
  });

  const attribution = [...new Set([p.router.attribution, p.features.attribution, p.elevation?.attribution, p.weather?.attribution, p.segments?.attribution, stopPlaces.length ? p.stops?.attribution : undefined, '© OpenStreetMap contributors'].filter((x): x is string => !!x))];
  return {
    planId,
    modelVersion: SCORE_MODEL.version,
    budgetMinutes: budget,
    fastest: { km: Math.round(fastest.km * 10) / 10, minutes: Math.round(fastestMinutes), polyline: encodePolyline(fastest.line, 5) },
    routes,
    warnings,
    attribution,
  };
}

function reliefMissing(rs: Evaluated[]): boolean {
  return rs.length > 0 && rs.every((r) => r.scored.parts.relief == null);
}
