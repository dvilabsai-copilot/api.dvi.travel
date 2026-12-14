export type ViaPoint = { lat: number; lon: number };
export const viaNameKey = (v: unknown) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
export function viaPoint(lat: unknown, lon: unknown): ViaPoint {
  if (lat == null || lon == null || !String(lat).trim() || !String(lon).trim()) throw new Error('Via Route coordinates are missing.');
  const p = { lat: Number(lat), lon: Number(lon) };
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon) || Math.abs(p.lat) > 90 || Math.abs(p.lon) > 180 || (!p.lat && !p.lon)) throw new Error('Via Route coordinates are invalid.');
  return p;
}
const cost = (matrix: number[][], order: number[]) => [0, ...order, matrix.length - 1].slice(1).reduce((s, v, i) => s + matrix[i === 0 ? 0 : order[i - 1]][v], 0);
/** Fixed endpoints, directional edge costs. Exact matrix optimum through 15 intermediate stops. */
export function orderViaMatrix(matrix: number[][]): { order: number[]; exact: boolean } {
  const n = matrix.length - 2;
  if (n < 1 || n > 25 || !matrix.every(row => Array.isArray(row) && row.length === matrix.length && row.every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0))) throw new Error('Incomplete road-distance matrix.');
  const original = Array.from({length: n}, (_, i) => i + 1);
  let best = original;
  let bestCost = cost(matrix, best);
  if (n <= 15) {
    const size = 1 << n;
    const dp = new Float64Array(size * n).fill(Infinity);
    const parent = new Int16Array(size * n).fill(-1);
    for (let j = 0; j < n; j++) dp[(1 << j) * n + j] = matrix[0][j + 1];
    for (let mask = 1; mask < size; mask++) for (let j = 0; j < n; j++) {
      if (!(mask & (1 << j))) continue;
      const previous = mask ^ (1 << j);
      if (!previous) continue;
      for (let k = 0; k < n; k++) if (previous & (1 << k)) {
        const next = dp[previous * n + k] + matrix[k + 1][j + 1];
        if (next < dp[mask * n + j]) { dp[mask * n + j] = next; parent[mask * n + j] = k; }
      }
    }
    let last = -1;
    for (let j = 0; j < n; j++) {
      const total = dp[(size - 1) * n + j] + matrix[j + 1][n + 1];
      if (total < bestCost - 1e-7) { bestCost = total; last = j; }
    }
    if (last >= 0) {
      best = [];
      let mask = size - 1;
      while (last >= 0) { best.unshift(last + 1); const p = parent[mask * n + last]; mask ^= 1 << last; last = p; }
    }
    return { order: best, exact: true };
  }
  // Bounded deterministic search for larger selections. Compare the entire chain,
  // never assume a reversed segment has the same distance.
  const remaining = [...original]; const greedy: number[] = [];
  while (remaining.length) {
    const from = greedy.at(-1) ?? 0;
    remaining.sort((a,b) => matrix[from][a] - matrix[from][b] || a-b);
    greedy.push(remaining.shift()!);
  }
  if (cost(matrix, greedy) < bestCost) { best = greedy; bestCost = cost(matrix, greedy); }
  for (let pass = 0; pass < 20; pass++) {
    let candidate = best; let candidateCost = bestCost;
    const consider = (order: number[]) => { const v = cost(matrix, order); if (v < candidateCost - 1e-7) { candidate = order; candidateCost = v; } };
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const swapped = [...best]; [swapped[i], swapped[j]] = [swapped[j], swapped[i]]; consider(swapped);
      consider([...best.slice(0,i), ...best.slice(i,j+1).reverse(), ...best.slice(j+1)]);
    }
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (i !== j) {
      const moved = [...best]; moved.splice(j,0,moved.splice(i,1)[0]); consider(moved);
    }
    if (candidate === best) break;
    best = candidate; bestCost = candidateCost;
  }
  return { order: best, exact: false };
}
/** Only use the configured routing provider. No straight-line or reverse fallback. */
export async function previewViaRoadOrder(points: ViaPoint[], request: typeof fetch = fetch, env: NodeJS.ProcessEnv = process.env) {
  if (points.length < 3 || points.length > 27) throw new Error('Select between 1 and 25 Via Routes.');
  const routeBase = String(env.OSRM_BASE_URL ?? '').trim().replace(/\/+$/, '');
  if (!/\/route\/v1\/[^/?#]+$/.test(routeBase)) throw new Error('Road distance service is not configured.');
  const tableBase = String(env.ROUTE_OPT_OSRM_TABLE_URL ?? '').trim().replace(/\/+$/, '') || routeBase.replace('/route/v1/', '/table/v1/');
  for (const base of [routeBase, tableBase]) { const u = new URL(base); if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error('Invalid road routing configuration.'); }
  const coordinates = (indices: number[]) => indices.map(i => `${points[i].lon.toFixed(6)},${points[i].lat.toFixed(6)}`).join(';');
  const read = async (url: string) => { const response = await request(url, { signal: AbortSignal.timeout(8000), redirect: 'error' }); if (!response.ok) throw new Error('Road distance service is unavailable.'); return await response.json(); };
  const all = points.map((_, i) => i);
  const table = await read(`${tableBase}/${coordinates(all)}?annotations=distance`);
  if (table?.code !== 'Ok' || !Array.isArray(table.distances) || table.distances.length !== points.length) throw new Error('Incomplete road-distance matrix.');
  const {order, exact} = orderViaMatrix(table.distances);
  const original = all.slice(1,-1);
  const measure = async (stops: number[]) => {
    const data = await read(`${routeBase}/${coordinates([0,...stops,points.length-1])}?overview=false&steps=false`);
    const route = data?.code === 'Ok' ? data.routes?.[0] : null;
    if (!route || typeof route.distance !== 'number' || !Number.isFinite(route.distance) || route.distance <= 0 || !Array.isArray(route.legs) || route.legs.length !== points.length-1 || route.legs.some((l: any) => typeof l?.distance !== 'number' || !Number.isFinite(l.distance) || l.distance < 0)) throw new Error('Verified road distance is unavailable.');
    return route.distance / 1000;
  };
  const changed = order.some((v,i) => v !== original[i]);
  const originalKm = await measure(original);
  const candidateKm = changed ? await measure(order) : originalKm;
  const improved = candidateKm < originalKm - 0.000001;
  return { order: improved ? order : original, originalKm, totalKm: improved ? candidateKm : originalKm, exactMatrix: exact };
}
