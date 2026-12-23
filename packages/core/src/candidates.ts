// Where to detour: group scenic features into spots, then pick sets of spots to route through.

import { cumulativeKm, distKm, detourKm, pointAtKm, projectT, paddedBBox, NearGrid, maxAbsLat, type LatLon, type BBox } from './geo.ts';
import type { FeatureType, ScenicFeature } from './features.ts';

export interface Spot extends LatLon {
  weight: number;
  count: number;
  name: string;
  types: FeatureType[];
}

/** Greedy clustering: the strongest feature anchors a spot, weaker ones within radius join it. */
export function clusterSpots(features: ScenicFeature[], radiusKm = 2): Spot[] {
  const sorted = [...features].sort((a, b) => b.weight - a.weight);
  const spots: Spot[] = [];
  const grid = new NearGrid(radiusKm, maxAbsLat(features));
  for (const f of sorted) {
    // The strongest (earliest) spot within the radius.
    let at = Infinity;
    grid.each(f, (i) => { if (i < at && distKm(spots[i], f) <= radiusKm) at = i; });
    const home = spots[at];
    if (home) {
      home.weight += f.weight;
      home.count += 1;
      if (!home.name && f.name && f.weight >= 1) home.name = f.name;
      if (!home.types.includes(f.type)) home.types.push(f.type);
    } else {
      grid.add(f, spots.length);
      spots.push({ lat: f.lat, lon: f.lon, weight: f.weight, count: 1, name: f.name || '', types: [f.type] });
    }
  }
  return spots.sort((a, b) => b.weight - a.weight);
}

/** Rough extra km affordable for an extra-time budget on country roads (~45 km/h). */
export function budgetKm(extraMin: number): number {
  return (extraMin / 60) * 45;
}

export function corridorPadKm(directKm: number, extraMin: number): number {
  return Math.min(25, Math.max(4, budgetKm(extraMin) / 2.2 + directKm * 0.05));
}

export function corridorBBox(points: LatLon[], extraMin: number): BBox {
  let direct = 0;
  for (let i = 1; i < points.length; i++) direct += distKm(points[i - 1], points[i]);
  return paddedBBox(points, corridorPadKm(direct, extraMin));
}

interface ScoredSpot extends Spot {
  t: number;
  detour: number;
  value: number;
}

/**
 * Sets of 0–3 spots to route through between start and end, ordered along the
 * axis so the route never doubles back. The empty set (plain route) is always first.
 */
export function candidateWaypointSets(start: LatLon, end: LatLon, spots: Spot[], extraMin: number, maxSets = 8): Spot[][] {
  const budget = budgetKm(extraMin);
  // A bigger time budget means a detour costs less: "Most beautiful" reaches for the richest places
  // further off the line instead of the nearest pretty village.
  const reach = Math.max(3, budget * 0.3);
  const usable: ScoredSpot[] = spots
    .map((s) => ({ ...s, t: projectT(start, end, s), detour: detourKm(start, end, s), value: 0 }))
    .filter((s) => s.t > 0.05 && s.t < 0.95 && s.detour < budget * 0.75 && distKm(s, start) > 2 && distKm(s, end) > 2)
    .map((s) => ({ ...s, value: s.weight / (1 + s.detour / reach) }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 10);

  const sets: ScoredSpot[][] = [[]];
  const seen = new Set(['']);
  const key = (set: ScoredSpot[]) => set.map((s) => `${s.lat.toFixed(4)},${s.lon.toFixed(4)}`).join('|');
  const add = (set: ScoredSpot[]) => {
    const ordered = [...set].sort((a, b) => a.t - b.t);
    const chain: LatLon[] = [start, ...ordered, end];
    let len = 0;
    for (let i = 1; i < chain.length; i++) len += distKm(chain[i - 1], chain[i]);
    if (len - distKm(start, end) > budget) return;
    for (let i = 1; i < ordered.length; i++) if (ordered[i].t - ordered[i - 1].t < 0.08) return;
    const k = key(ordered);
    if (seen.has(k)) return;
    seen.add(k);
    sets.push(ordered);
  };

  for (const s of usable.slice(0, 4)) add([s]);
  // The richest places within budget, however far: what a long, beautiful day would go through.
  const richest = [...usable].sort((a, b) => b.weight - a.weight);
  if (richest.length >= 2) add(richest.slice(0, 2));
  if (richest.length >= 3) add(richest.slice(0, 3));
  for (let i = 0; i < Math.min(6, usable.length); i++)
    for (let j = i + 1; j < Math.min(6, usable.length); j++) add([usable[i], usable[j]]);
  if (usable.length >= 3) add(usable.slice(0, 3));
  return sets.slice(0, maxSets).map((set) => set.map(({ t, detour, value, ...s }) => s));
}

/**
 * Fallback when no scenic places are known (map data server down, empty area):
 * probe detours to either side of the direct line, so relief and bends can still
 * pick a more interesting road than the fastest one. Returns pseudo-spots.
 */
export function detourProbes(start: LatLon, end: LatLon, extraMin: number): Spot[][] {
  const direct = distKm(start, end);
  const offsetKm = Math.min(15, budgetKm(extraMin) * 0.3, direct * 0.25);
  if (offsetKm < 2) return [];
  const kx = Math.cos(((start.lat + end.lat) / 2) * Math.PI / 180);
  // Unit vector along the axis in km space, and its perpendicular.
  const ax = (end.lon - start.lon) * 111 * kx, ay = (end.lat - start.lat) * 111;
  const len = Math.hypot(ax, ay) || 1;
  const px = -ay / len, py = ax / len;
  const at = (t: number, side: number, k = 1): Spot => ({
    lat: start.lat + (end.lat - start.lat) * t + (py * side * offsetKm * k) / 111,
    lon: start.lon + (end.lon - start.lon) * t + (px * side * offsetKm * k) / (111 * kx),
    weight: 0, count: 0, name: '', types: [],
  });
  return [[at(0.5, 1)], [at(0.5, -1)], [at(0.33, 1, 0.8), at(0.66, 1, 0.8)], [at(0.33, -1, 0.8), at(0.66, -1, 0.8)]];
}

/** Leave the fast road at fromKm, drive the scenic way (past `via`, when it is worth it), rejoin at toKm. */
export interface ScenicSection {
  fromKm: number;
  toKm: number;
  from: LatLon;
  to: LatLon;
  via?: Spot;
}

/** Rough minutes a country-road section costs per km of fast road it replaces. */
const SECTION_MIN_PER_KM = 0.9;
/** Places you can drive to. Peaks, waterfalls and the like are often far from any road. */
const ON_THE_ROAD = new Set<FeatureType>(['hilltop_village', 'village', 'mountain_pass', 'scenic_road']);

/**
 * For trips too long to drive on country roads all the way: the stretches of the fast road most worth
 * leaving it for. Two lengths that fit the time budget, the richest surroundings first, not overlapping
 * within a length. `keepKm` are points along the way that must stay on the route (the driver's stops).
 */
export function scenicSections(line: LatLon[], spots: Spot[], extraMin: number, keepKm: number[] = [], max = 5): ScenicSection[] {
  const cum = cumulativeKm(line);
  const total = cum[cum.length - 1];
  // What lies within 15 km of each stretch of road. A few very rich places should not decide alone.
  const STEP = 5, REACH = 15;
  const n = Math.floor(total / STEP) + 1;
  const marks = Array.from({ length: n }, (_, i) => pointAtKm(line, i * STEP, cum).point);
  const near: { spot: Spot; km: number; off: number }[] = [];
  for (const spot of spots) {
    let best = Infinity, at = 0;
    for (let i = 0; i < n; i++) { const d = distKm(marks[i], spot); if (d < best) { best = d; at = i; } }
    if (best <= REACH) near.push({ spot, km: at * STEP, off: best });
  }
  const worth = (s: Spot) => Math.sqrt(s.weight);

  const picked: ScenicSection[] = [];
  for (const share of [0.85, 0.5]) {
    const len = Math.min(total * 0.8, (extraMin * share) / SECTION_MIN_PER_KM);
    if (len < 12) continue;
    const windows: { a: number; value: number }[] = [];
    for (let a = 0; a + len <= total; a += STEP) {
      if (keepKm.some((k) => k > a && k < a + len)) continue;
      windows.push({ a, value: near.reduce((v, x) => (x.km >= a && x.km <= a + len ? v + worth(x.spot) : v), 0) });
    }
    windows.sort((x, y) => y.value - x.value);
    const mine: number[] = [];
    for (const { a } of windows) {
      if (mine.length >= Math.ceil(max / 2)) break;
      if (mine.some((o) => Math.abs(o - a) < len)) continue;
      mine.push(a);
      const from = pointAtKm(line, a, cum).point, to = pointAtKm(line, a + len, cum).point;
      // A town or pass near the middle that hardly lengthens the section, so it doesn't just hug the motorway.
      const via = near
        .filter((x) => x.spot.types.some((t) => ON_THE_ROAD.has(t)) && x.km > a + len * 0.25 && x.km < a + len * 0.75 && x.off > 1.5)
        .filter((x) => detourKm(from, to, x.spot) < len * 0.2)
        .sort((x, y) => y.spot.weight - x.spot.weight)[0]?.spot;
      picked.push({ fromKm: a, toKm: a + len, from, to, ...(via ? { via } : {}) });
    }
  }
  return picked.slice(0, max);
}
