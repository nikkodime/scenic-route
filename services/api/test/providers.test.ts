import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { distKm } from '@scenic/core';
import { customModel, parseGhPath, sliceGhPath, GraphHopperRouter } from '../src/providers/graphhopper.ts';
import { parseOsrmRoute } from '../src/providers/osrm.ts';
import { parseMetNo, parseOpenMeteo, MetNoWeather } from '../src/providers/weather.ts';
import { parsePhoton } from '../src/providers/geocode.ts';
import { snapBBox, OverpassFeatures } from '../src/providers/overpass.ts';
import { loadZones } from '../src/providers/zones.ts';
import { makeHttp, UpstreamError } from '../src/http.ts';
import { TtlCache } from '../src/cache.ts';
import { PreferencesSchema } from '@scenic/core';
import { squareZone, SIENA } from '../../../packages/core/test/fixtures.ts';

const prefs = PreferencesSchema.parse({});

test('custom model: scenic strength lowers big roads, blocks gravel and ZTL areas', () => {
  const ztl = squareZone(SIENA, 0.5, { kind: 'ztl', name: 'Siena' });
  const m = customModel({ profile: 'scenic', strength: 3, prefs, avoidZones: [ztl] });
  assert.deepEqual(m.priority[0], { if: 'in_ztl0', multiply_by: '0' });
  assert.ok(m.priority.some((p) => p.if?.includes('surface == GRAVEL') && p.multiply_by === '0'));
  assert.ok(m.priority.some((p) => p.if === 'road_class == MOTORWAY' && Number(p.multiply_by) < 0.1));
  assert.ok(m.priority.every((p) => Number(p.multiply_by) <= 1), 'LM-compatible: never raise priority');
  assert.equal((m.areas!.features[0] as { id: string }).id, 'ztl0');
  assert.equal(m.distance_influence, 10);
  assert.deepEqual(customModel({ profile: 'fastest', prefs: { ...prefs, avoidUnpaved: false } }), { priority: [], distance_influence: 70 });
});

test('GraphHopper path details become km stats, per-country motorway km', () => {
  const coords: [number, number][] = [];
  for (let i = 0; i <= 10; i++) coords.push([11 + i * 0.1, 43]); // ~8.1 km per step
  const p = parseGhPath({
    distance: 81000, time: 3600000, points: { coordinates: coords },
    details: {
      road_class: [[0, 4, 'MOTORWAY'], [4, 8, 'SECONDARY'], [8, 10, 'TRACK']],
      surface: [[0, 8, 'ASPHALT'], [8, 10, 'GRAVEL']],
      toll: [[0, 2, 'ALL'], [2, 10, 'NO']],
      country: [[0, 2, 'AUT'], [2, 10, 'ITA']],
    },
  });
  assert.equal(p.minutes, 60);
  assert.ok(Math.abs(p.motorwayKm! - 32.5) < 1);
  assert.ok(Math.abs(p.unpavedKm! - 2 * 16.3) < 1.5, `${p.unpavedKm}`); // TRACK + GRAVEL both count
  assert.ok(Math.abs(p.motorwayKmByCountry!.AT - 16.3) < 1);
  assert.ok(Math.abs(p.motorwayKmByCountry!.IT - 16.3) < 1);
});

test('GraphHopper router posts the right body and reads the path', async () => {
  let sent: any;
  const fetch = (async (_url: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ paths: [{ distance: 1000, time: 60000, points: { coordinates: [[11, 43], [11.01, 43]] } }] }), { status: 200 });
  }) as typeof globalThis.fetch;
  const r = new GraphHopperRouter(makeHttp({ userAgent: 't', fetch }), 'http://gh/', 'car');
  const path = await r.route([SIENA, { lat: 43.1, lon: 11.5 }], { profile: 'scenic', strength: 2, prefs });
  assert.equal(path.km, 1);
  assert.deepEqual(sent.points[0], [SIENA.lon, SIENA.lat]);
  assert.equal(sent['ch.disable'], true);
  assert.ok(sent.details.includes('country') && sent.details.includes('max_speed'));
  assert.deepEqual(await r.alternatives([SIENA, SIENA, SIENA], { profile: 'fastest', prefs }), []);
});

test('OSRM steps give motorway and toll km', () => {
  const r = parseOsrmRoute({ distance: 5000, duration: 300, geometry: { coordinates: [[11, 43], [11.1, 43]] }, legs: [{ steps: [{ distance: 3000, intersections: [{ classes: ['motorway', 'toll'] }] }, { distance: 2000, intersections: [{}] }] }] });
  assert.equal(r.motorwayKm, 3);
  assert.equal(r.tollKm, 3);
  assert.equal(r.minutes, 5);
});

test('MET Norway and Open-Meteo parse into the same hourly shape', () => {
  const met = parseMetNo({ properties: { timeseries: [
    { time: '2026-11-17T10:00:00Z', data: { instant: { details: { cloud_area_fraction: 80, cloud_area_fraction_low: 60, fog_area_fraction: 70 } }, next_1_hours: { details: { precipitation_amount: 1.2, probability_of_precipitation: 75 } } } },
    { time: '2026-11-20T00:00:00Z', data: { instant: { details: { cloud_area_fraction: 5 } }, next_6_hours: { details: { precipitation_amount: 0 } } } },
  ] } });
  assert.deepEqual(met[0], { time: '2026-11-17T10:00:00Z', cloud: 80, lowCloud: 60, precipProb: 75, precipMm: 1.2, visibilityKm: null, fog: true });
  assert.equal(met[1].precipProb, 0);
  const om = parseOpenMeteo({ time: ['2026-11-17T10:00'], cloud_cover: [20], cloud_cover_low: [5], precipitation_probability: [10], precipitation: [0], visibility: [600] });
  assert.equal(om[0].time, '2026-11-17T10:00:00Z');
  assert.equal(om[0].fog, true);
  assert.equal(om[0].visibilityKm, 0.6);
});

test('MET Norway client rounds coordinates, caches, sends User-Agent', async () => {
  const urls: string[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    urls.push(url);
    assert.equal((init.headers as Record<string, string>)['User-Agent'], 'scenic-route-test');
    return new Response(JSON.stringify({ properties: { timeseries: [] } }), { status: 200 });
  }) as typeof globalThis.fetch;
  const w = new MetNoWeather(makeHttp({ userAgent: 'scenic-route-test', fetch }));
  await w.hourly([{ lat: 43.31881, lon: 11.33081 }, { lat: 43.31879, lon: 11.33079 }]);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /lat=43\.32&lon=11\.33/);
});

test('Photon labels are readable and de-duplicated', () => {
  const r = parsePhoton({ features: [{ geometry: { coordinates: [11.67, 43.07] }, properties: { name: 'Pienza', city: 'Pienza', county: 'Siena', country: 'Italia', osm_value: 'town' } }] });
  assert.deepEqual(r[0], { lat: 43.07, lon: 11.67, label: 'Pienza, Siena, Italia', kind: 'town' });
});

test('Overpass: bbox snapping shares cache; falls back to second mirror', async () => {
  assert.deepEqual(snapBBox([43.312, 11.29, 43.48, 11.41]), [43.3, 11.2, 43.5, 11.5]);
  let calls = 0;
  const fetch = (async (url: string) => {
    calls++;
    if (url.includes('first')) return new Response('busy', { status: 504 });
    return new Response(JSON.stringify({ elements: [{ type: 'node', id: 1, lat: 43.4, lon: 11.3, tags: { tourism: 'viewpoint' } }] }), { status: 200 });
  }) as typeof globalThis.fetch;
  const o = new OverpassFeatures(makeHttp({ userAgent: 't', fetch }), ['http://first', 'http://second']);
  const a = await o.features([43.312, 11.29, 43.48, 11.41]);
  const b = await o.features([43.33, 11.25, 43.45, 11.45]);
  assert.equal(a.length, 1);
  assert.equal(a, b);
  assert.equal(calls, 2);
});

test('http: 4xx is not retried, 5xx is', async () => {
  let n = 0;
  const f4 = (async () => { n++; return new Response('no', { status: 404 }); }) as typeof fetch;
  await assert.rejects(makeHttp({ userAgent: 't', fetch: f4 }).json('http://x/', { retries: 2 }), (e: unknown) => e instanceof UpstreamError && e.status === 404);
  assert.equal(n, 1);
  n = 0;
  const f5 = (async () => { n++; return n < 2 ? new Response('x', { status: 503 }) : new Response('{"ok":1}', { status: 200 }); }) as typeof fetch;
  assert.deepEqual(await makeHttp({ userAgent: 't', fetch: f5 }).json('http://x/', { retries: 2 }), { ok: 1 });
});

test('cache de-duplicates concurrent loads and evicts LRU', async () => {
  const c = new TtlCache<number>(2);
  let loads = 0;
  const load = () => new Promise<number>((r) => setTimeout(() => r(++loads), 5));
  const [a, b] = await Promise.all([c.wrap('k', 1000, load), c.wrap('k', 1000, load)]);
  assert.equal(a, b);
  assert.equal(loads, 1);
  c.set('x', 1, 1000); c.set('y', 2, 1000);
  assert.equal(c.get('k'), undefined);
});

test('shipped zone files load and are found by bbox', () => {
  const z = loadZones(fileURLToPath(new URL('../../../infra/data/zones/', import.meta.url)));
  assert.ok(z.all.length >= 5, `${z.all.length} zones`);
  assert.ok(z.inBBox([43.30, 11.30, 43.34, 11.35]).some((x) => x.properties.name.includes('Siena')));
  assert.equal(z.inBBox([60, 20, 61, 21]).length, 0);
});

test('geocoder ranking: the city of Pisa beats a Pisa street and places outside Europe', async () => {
  const { rankPlaces } = await import('../src/providers/geocode.ts');
  const ranked = rankPlaces([
    { lat: 37.33, lon: -122.03, label: 'Pisa Pizza, Cupertino, California', kind: 'restaurant' },
    { lat: 43.77, lon: 11.25, label: 'Via Pisana, Firenze, Toscana, Italia', kind: 'street' },
    { lat: 43.7167, lon: 10.4017, label: 'Pisa, Toscana, Italia', kind: 'city' },
  ], 'Pisa');
  assert.equal(ranked[0].label, 'Pisa, Toscana, Italia');
  assert.ok(!ranked.some((r) => r.label.includes('California')));
  // The province of Pisa (centroid near Peccioli) must not beat the city.
  const province = rankPlaces([
    { lat: 43.47, lon: 10.68, label: 'Pisa, Tuscany, Italy', kind: 'administrative' },
    { lat: 43.7159, lon: 10.4019, label: 'Pisa, Tuscany, Italy', kind: 'city' },
  ], 'Pisa');
  assert.equal(province[0].kind, 'city');
  // With lang=en the city comes back as "Florence"; it still beats a street called Firenze.
  const firenze = rankPlaces([
    { lat: 50.85, lon: -1.22, label: 'Firenze, Fareham, Hampshire, England, United Kingdom', kind: 'residential' },
    { lat: 43.7698, lon: 11.2556, label: 'Florence, Tuscany, Italy', kind: 'city' },
  ], 'Firenze');
  assert.equal(firenze[0].label, 'Florence, Tuscany, Italy');
});

test('shipped features answer covered corridors; Overpass only outside, with a fallback', async () => {
  const { FileFeatures, LayeredFeatures } = await import('../src/providers/features-file.ts');
  const { tiles } = await import('../scripts/fetch-features.ts');
  const local = new FileFeatures([{
    region: 'test', bbox: [43, 11, 44, 12], fetchedAt: '2026-11-17T00:00:00Z', attribution: 'OSM',
    features: [
      { id: 'n/1', lat: 43.5, lon: 11.5, type: 'viewpoint', weight: 5, name: 'Belvedere' },
      { id: 'n/2', lat: 43.95, lon: 11.95, type: 'hilltop_village', weight: 2, name: 'Borgo' },
      { id: 'n/1', lat: 43.5, lon: 11.5, type: 'viewpoint', weight: 5, name: 'Belvedere' },
    ],
  }]);
  assert.equal(local.inBBox([43.4, 11.4, 43.6, 11.6]).length, 1);
  assert.equal(local.inBBox([43, 11, 44, 12]).length, 2, 'duplicates across tiles are dropped');
  let calls = 0;
  const remote = { features: async () => { calls++; throw new Error('timeout'); } };
  const layered = new LayeredFeatures(local, remote);
  assert.equal((await layered.features([43.4, 11.4, 43.6, 11.6])).length, 1);
  assert.equal(calls, 0, 'covered corridor never calls Overpass');
  assert.equal((await layered.features([43.9, 11.9, 44.2, 12.2])).length, 1, 'falls back to shipped places');
  assert.equal(calls, 1);
  await assert.rejects(layered.features([50, 5, 51, 6]), /timeout/);
  assert.equal(tiles([42.2, 9.6, 44.5, 12.4]).length, 10 * 12);
});

test('osmium GeoJSON features become the same scenic places as Overpass gives', async () => {
  const { toScenicFeature, center } = await import('../scripts/build-features.ts');
  const f = (id: string, geometry: { type: string; coordinates: unknown }, properties: Record<string, string>) =>
    toScenicFeature({ type: 'Feature', id, geometry, properties });
  assert.deepEqual(f('n42', { type: 'Point', coordinates: [11.4, 43.3] }, { tourism: 'viewpoint', name: 'Belvedere' }),
    { id: 'node/42', lat: 43.3, lon: 11.4, type: 'viewpoint', weight: 5, name: 'Belvedere' });
  const row = { type: 'LineString', coordinates: [[11.0, 43.0], [11.2, 43.1]] };
  assert.equal(f('w7', row, { natural: 'tree_row', species: 'Cupressus sempervirens' })?.type, 'cypress');
  assert.equal(f('w7', row, { natural: 'tree_row', species: 'Populus nigra' }), null, 'only cypress rows');
  assert.equal(f('w8', row, { scenic: 'yes' }), null, 'scenic needs a highway');
  assert.equal(f('a20', { type: 'MultiPolygon', coordinates: [[[[11, 43], [11.2, 43], [11.2, 43.2], [11, 43]]]] }, { natural: 'water', water: 'pond' }), null);
  const lake = f('a21', { type: 'MultiPolygon', coordinates: [[[[11, 43], [11.2, 43], [11.2, 43.2], [11, 43]]]] }, { natural: 'water', water: 'lake' });
  assert.equal(lake?.id, 'relation/10');
  const pond = { type: 'Polygon', coordinates: [[[11, 43], [11.002, 43], [11.002, 43.002], [11, 43.002], [11, 43]]] };
  assert.equal(f('a30', pond, { natural: 'water', water: 'reservoir' }), null, 'a 3 ha farm pond is not a lake');
  assert.deepEqual(center(row.coordinates), { lat: 43.05, lon: 11.1 });
  assert.equal(f('n9', { type: 'Point', coordinates: [11.5, 43.1] }, { place: 'village', ele: '420' })?.type, 'hilltop_village');
});

test('geocoder falls back when the first one fails', async () => {
  const { FallbackGeocoder } = await import('../src/providers/geocode.ts');
  const down = { search: async () => { throw new Error('ECONNREFUSED'); } };
  const up = { search: async () => [{ lat: 43.84, lon: 10.5, label: 'Lucca, Tuscany, Italy', kind: 'city' }] };
  const g = new FallbackGeocoder(down, up);
  assert.equal((await g.search('Lucca'))[0].label, 'Lucca, Tuscany, Italy');
  await assert.rejects(new FallbackGeocoder(down, down).search('Lucca'));
});

test('geocoder drops a duplicate of the same town; mostly-covered corridors stay local', async () => {
  const { rankPlaces } = await import('../src/providers/geocode.ts');
  const r = rankPlaces([
    { lat: 43.7696, lon: 11.2558, label: 'Florence, Tuscany, Italy', kind: 'city' },
    { lat: 43.7710, lon: 11.2540, label: 'Florence, Tuscany, Italy', kind: 'county' },
    { lat: 34.8, lon: -87.67, label: 'Florence, Alabama, USA', kind: 'city' },
  ], 'Florence');
  assert.equal(r.length, 1);
  const { FileFeatures, LayeredFeatures } = await import('../src/providers/features-file.ts');
  const local = new FileFeatures([{ region: 't', bbox: [43, 11, 44, 12], fetchedAt: '', attribution: '', features: [{ id: 'n/1', lat: 43.9, lon: 11.5, type: 'viewpoint', weight: 5, name: 'V' }] }]);
  let calls = 0;
  const layered = new LayeredFeatures(local, { features: async () => { calls++; return []; } });
  await layered.features([43.5, 11.2, 44.2, 11.8]); // 70% inside
  assert.equal(calls, 0);
});

test('own elevation tiles: bilinear heights, gz unpacked once, missing tiles go to the fallback', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { gzipSync } = await import('node:zlib');
  const { HgtElevation, tileName } = await import('../src/providers/dem.ts');
  const { tileList } = await import('../scripts/fetch-dem.ts');
  assert.deepEqual(tileName(43.3, 11.3), { dir: 'N43', name: 'N43E011' });
  assert.deepEqual(tileName(-0.5, -3.2), { dir: 'S01', name: 'S01W004' });
  assert.equal(tileList([41, 9, 45, 14]).length, 20);

  // 3" tile whose height rises 1 m per row going south, with one void sample.
  const n = 1201, buf = Buffer.alloc(n * n * 2);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) buf.writeInt16BE(r === 600 && c === 600 ? -32768 : r, (r * n + c) * 2);
  const dir = mkdtempSync(join(tmpdir(), 'dem-'));
  mkdirSync(join(dir, 'N43'));
  writeFileSync(join(dir, 'N43', 'N43E011.hgt.gz'), gzipSync(buf));
  const asked: number[] = [];
  const dem = new HgtElevation(dir, { elevations: async (p) => { asked.push(p.length); return p.map(() => 99); } });
  const [north, mid, south, half, nearVoid, elsewhere] = await dem.elevations([
    { lat: 43.9999, lon: 11.5 }, { lat: 43.5, lon: 11.5 }, { lat: 43.0001, lon: 11.5 },
    { lat: 44 - 10.5 / 1200, lon: 11.2 }, { lat: 43.5, lon: 11.5 + 0.4 / 1200 }, { lat: 42.5, lon: 11.5 },
  ]);
  assert.ok(north! < 1 && south! > 1199, `${north} ${south}`);
  assert.equal(half, 10.5);
  assert.ok(Math.abs(mid! - 600) < 1, `void sample at the centre is skipped, neighbours still give a height (${mid})`);
  assert.ok(nearVoid != null);
  assert.equal(elsewhere, 99);
  assert.deepEqual(asked, [1], 'only the point off our tiles goes to the fallback');
  assert.ok(existsSync(join(dir, 'N43', 'N43E011.hgt')));
  dem.close();
  rmSync(dir, { recursive: true, force: true });
});

test('custom model: caravans keep off service roads and narrow lanes; cars are unaffected', () => {
  const caravan = customModel({ profile: 'scenic', strength: 1, prefs, vehicle: 'caravan' });
  assert.ok(caravan.priority.some((p) => p.if === 'road_class == SERVICE || road_class == TRACK' && p.multiply_by === '0'));
  assert.ok(caravan.priority.some((p) => p.if === 'road_class == UNCLASSIFIED'));
  const car = customModel({ profile: 'scenic', strength: 1, prefs, vehicle: 'car' });
  assert.ok(!car.priority.some((p) => p.if === 'road_class == UNCLASSIFIED'));
});

test('superstrade count as fast roads: a primary road posted at 110 is penalised like a trunk', () => {
  const coords: [number, number][] = [];
  for (let i = 0; i <= 10; i++) coords.push([11 + i * 0.1, 43]);
  // Firenze–Siena: tagged primary, limit 110 on most of it; a trunk stretch overlaps a 110 stretch (counted once).
  const p = parseGhPath({
    distance: 81000, time: 3600000, points: { coordinates: coords },
    details: {
      road_class: [[0, 2, 'TRUNK'], [2, 10, 'PRIMARY']],
      max_speed: [[0, 6, 110], [6, 8, 90], [8, 10, Infinity as unknown as number]],
    },
  });
  assert.ok(Math.abs(p.motorwayKm! - 6 * 8.13) < 1, `${p.motorwayKm}`);
  const cm = customModel({ profile: 'scenic', strength: 2, prefs });
  assert.ok(cm.priority.some((x) => x.if?.startsWith('max_speed >= 100') && x.multiply_by === '0.3'));
  assert.ok(!customModel({ profile: 'fastest', prefs }).priority.some((x) => x.if?.startsWith('max_speed')));
});

test('Commons photos: landscape views with credits; maps, coats of arms and portraits are dropped', async () => {
  const { parseCommons, CommonsPhotos } = await import('../src/providers/photos.ts');
  const page = (index: number, title: string, w: number, h: number, license = 'CC BY-SA 4.0', mime = 'image/jpeg') => ({
    title: `File:${title}.jpg`, index,
    imageinfo: [{ thumburl: `https://upload.wikimedia.org/thumb/${index}.jpg`, thumbwidth: 800, thumbheight: Math.round((800 * h) / w), width: w, height: h, mime,
      descriptionurl: `https://commons.wikimedia.org/wiki/File:${index}`, extmetadata: { Artist: { value: '<a href="//x">Jane Doe</a>' }, LicenseShortName: { value: license } } }],
  });
  const json = { query: { pages: {
    a: page(1, 'Val d Orcia panorama', 4000, 2600),
    b: page(2, 'Mappa di Pienza', 3000, 2000),
    c: page(3, 'Stemma Pienza', 2000, 1200),
    d: page(4, 'Pienza duomo facade', 2000, 3000),
    e: page(5, 'Pienza from the south', 3000, 2000),
    f: page(6, 'Unlicensed view', 3000, 2000, 'All rights reserved'),
    g: page(7, 'Tiny view', 600, 400),
  } } };
  const photos = parseCommons(json, 'Pienza');
  assert.deepEqual(photos.map((p) => p.title), ['Pienza from the south', 'Val d Orcia panorama']);
  assert.equal(photos[0].author, 'Jane Doe');
  assert.equal(photos[0].license, 'CC BY-SA 4.0');
  let calls = 0;
  const fetch = (async () => { calls++; return new Response(JSON.stringify(json), { status: 200 }); }) as typeof globalThis.fetch;
  const src = new CommonsPhotos(makeHttp({ userAgent: 't', fetch }));
  assert.equal((await src.near(43.0766, 11.6787, { name: 'Pienza', limit: 1 })).length, 1);
  await src.near(43.0766, 11.6787, { name: 'Pienza' });
  assert.equal(calls, 1, 'cached');
});

test('GraphHopper turn instructions become drive steps with km and position', () => {
  const coords: [number, number][] = [[11.33, 43.31], [11.34, 43.31], [11.35, 43.31], [11.35, 43.32]];
  const p = parseGhPath({
    distance: 2500, time: 180000, points: { coordinates: coords },
    instructions: [
      { text: 'Continue onto SP438', distance: 1600, sign: 0, interval: [0, 2], street_name: 'SP438' },
      { text: 'Turn right onto Via Lauretana', distance: 900, sign: 2, interval: [2, 3], street_name: 'Via Lauretana' },
      { text: 'Arrive at destination', distance: 0, sign: 4, interval: [3, 3] },
    ],
  });
  assert.equal(p.steps?.length, 3);
  assert.deepEqual(p.steps?.[1], { atKm: 1.6, text: 'Turn right onto Via Lauretana', sign: 2, street: 'Via Lauretana', lat: 43.31, lon: 11.35 });
  assert.equal(p.steps?.[2].atKm, 2.5);
});

test('stops: OSM tags to stop kinds, viewpoints need a pull-off, FileStops answers by bbox', async () => {
  const { classifyStop, servesFood, withPullOff } = await import('../scripts/build-stops.ts');
  const { FileStops } = await import('../src/providers/stops-file.ts');
  assert.equal(classifyStop({ tourism: 'viewpoint' }), 'viewpoint');
  assert.equal(classifyStop({ amenity: 'parking' }), 'parking');
  assert.equal(classifyStop({ amenity: 'parking', access: 'private' }), null);
  assert.equal(classifyStop({ amenity: 'cafe' }), null, 'unnamed café');
  assert.equal(classifyStop({ amenity: 'cafe', name: 'Bar Sport' }), 'cafe');
  assert.equal(classifyStop({ craft: 'winery', name: 'Castello Banfi' }), 'winery');
  assert.equal(classifyStop({ tourism: 'guest_house', name: 'Agriturismo Il Rigo' }), 'agriturismo');
  assert.equal(classifyStop({ amenity: 'restaurant', name: 'Agriturismo Poggio' }), 'agriturismo');
  assert.equal(classifyStop({ amenity: 'restaurant', name: 'Trattoria' }), null);
  assert.ok(servesFood({ amenity: 'restaurant' }) && !servesFood({ tourism: 'guest_house' }));
  const views = [{ id: 'a', kind: 'viewpoint' as const, name: '', lat: 43.0, lon: 11.0 }, { id: 'b', kind: 'viewpoint' as const, name: '', lat: 43.1, lon: 11.0 }];
  assert.deepEqual(withPullOff(views, [{ lat: 43.0008, lon: 11.0005 }]).map((v) => v.id), ['a']);
  const fs = new FileStops([{ region: 't', bbox: [42, 10, 44, 12], fetchedAt: '', attribution: '', stops: [...views, { ...views[0] }] }]);
  assert.equal(fs.count, 2);
  assert.deepEqual((await fs.stops([42.95, 10.9, 43.05, 11.1])).map((v) => v.id), ['a']);
});

test('a GraphHopper path can be cut: km, time, details and turns stay right', () => {
  const coordinates = Array.from({ length: 11 }, (_, i): [number, number] => [11 + i * 0.01, 43]);
  const step = 0.8132; // km per 0.01 degree of longitude at 43 N
  const whole = {
    distance: 10 * step * 1000, time: 600000, points: { coordinates },
    details: { road_class: [[0, 6, 'motorway'], [6, 10, 'secondary']] as [number, number, string][], time: [[0, 6, 240000], [6, 10, 360000]] as [number, number, number][] },
    instructions: [
      { text: 'Continue onto A1', street_name: 'A1', distance: 6 * step * 1000, sign: 0, interval: [0, 6] as [number, number] },
      { text: 'Turn right onto SP1', street_name: 'SP1', distance: 4 * step * 1000, sign: 2, interval: [6, 10] as [number, number] },
      { text: 'Arrive at destination', distance: 0, sign: 4, interval: [10, 10] as [number, number] },
    ],
  };
  const a = parseGhPath(sliceGhPath(whole, 0, 3 * step)), b = parseGhPath(sliceGhPath(whole, 3 * step, 8 * step)), c = parseGhPath(whole).slice!(8 * step, Infinity);
  assert.ok(Math.abs(a.km + b.km + c.km - 10 * step) < 0.01);
  assert.ok(Math.abs(a.minutes - 2) < 0.01 && Math.abs(b.minutes - 5) < 0.01 && Math.abs(c.minutes - 3) < 0.01, JSON.stringify([a.minutes, b.minutes, c.minutes]));
  assert.ok(Math.abs(b.motorwayKm! - 3 * step) < 0.05);
  assert.deepEqual(a.line.at(-1), b.line[0]);
  assert.deepEqual(b.steps!.map((s) => s.text), ['Continue onto A1', 'Turn right onto SP1']);
  assert.ok(Math.abs(b.steps![1].atKm - 3 * step) < 0.05);
  assert.deepEqual(c.steps!.map((s) => s.sign), [0, 4]);

  // A straight motorway has only its two ends: the cut still lands exactly where asked.
  const straight = parseGhPath({ distance: 10 * step * 1000, time: 600000, points: { coordinates: [coordinates[0], coordinates[10]] }, details: { road_class: [[0, 1, 'motorway']], time: [[0, 1, 600000]] } });
  const mid = straight.slice!(2 * step, 7 * step);
  assert.ok(Math.abs(mid.km - 5 * step) < 0.01 && Math.abs(mid.minutes - 5) < 0.01 && Math.abs(mid.motorwayKm! - 5 * step) < 0.01);
  assert.ok(distKm(mid.line[0], { lat: 43, lon: 11.02 }) < 0.01 && distKm(mid.line.at(-1)!, { lat: 43, lon: 11.07 }) < 0.01);
});
