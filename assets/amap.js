/* 珞珈导航 · 高德接口封装
   Key 由开发者在 dev.html 保存到 assets/amapkey.json，本机服务读取后转发；
   页面只与本机服务通信，并统一返回 WGS-84 的折线与步骤。 */
const AmapApi = (() => {
  const BASE = 'api/amap/';
  let hasKey = false;

  const PI = Math.PI, A = 6378245.0, EE = 0.00669342162296594323;
  function outOfChina(lat, lng) { return !(lng > 73.66 && lng < 135.05 && lat > 3.86 && lat < 53.55); }
  function tLat(x, y) {
    let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
    r += (20 * Math.sin(y * PI) + 40 * Math.sin(y / 3 * PI)) * 2 / 3;
    r += (160 * Math.sin(y / 12 * PI) + 320 * Math.sin(y * PI / 30)) * 2 / 3;
    return r;
  }
  function tLng(x, y) {
    let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
    r += (20 * Math.sin(x * PI) + 40 * Math.sin(x / 3 * PI)) * 2 / 3;
    r += (150 * Math.sin(x / 12 * PI) + 300 * Math.sin(x / 30 * PI)) * 2 / 3;
    return r;
  }
  function gcj(lat, lng) {
    if (outOfChina(lat, lng)) return [lat, lng];
    let dLat = tLat(lng - 105, lat - 35);
    let dLng = tLng(lng - 105, lat - 35);
    const radLat = lat / 180 * PI;
    let magic = Math.sin(radLat);
    magic = 1 - EE * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180) / ((A * (1 - EE)) / (magic * sqrtMagic) * PI);
    dLng = (dLng * 180) / (A / sqrtMagic * Math.cos(radLat) * PI);
    return [lat + dLat, lng + dLng];
  }
  function gcjInv(lat, lng) {
    if (outOfChina(lat, lng)) return [lat, lng];
    let wLat = lat, wLng = lng;
    for (let i = 0; i < 6; i++) {
      const g = gcj(wLat, wLng);
      wLat += lat - g[0];
      wLng += lng - g[1];
    }
    return [wLat, wLng];
  }

  async function check() {
    try {
      const res = await fetch(BASE + 'status?t=' + Date.now(), { cache: 'no-store' });
      const j = await res.json();
      hasKey = !!(j && j.hasKey);
    } catch (e) {
      hasKey = false;
    }
    return hasKey;
  }

  function decode(polyline) {
    const out = [];
    String(polyline || '').split(';').forEach(pair => {
      if (!pair) return;
      const c = pair.split(',');
      const lng = Number(c[0]), lat = Number(c[1]);
      if (!isFinite(lat) || !isFinite(lng)) return;
      const w = gcjInv(lat, lng);       // 高德是 GCJ-02，转回 WGS-84
      const last = out[out.length - 1];
      if (last && Math.abs(last.lat - w[0]) < 1e-9 && Math.abs(last.lng - w[1]) < 1e-9) return;
      out.push({ lat: w[0], lng: w[1] });
    });
    return out;
  }

  /* 统计折线在校外道路上的长度，用于在多条候选中挑选“尽量走校内”的方案 */
  function offCampusMeters(pts) {
    if (typeof Engine === 'undefined' || !Engine.onCampus) return 0;
    let off = 0;
    for (let i = 1; i < pts.length; i++) {
      const seg = Engine.haversine(pts[i - 1], pts[i]);
      if (!seg) continue;
      const n = Math.max(1, Math.ceil(seg / 25));
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        const lat = pts[i - 1].lat + (pts[i].lat - pts[i - 1].lat) * t;
        const lng = pts[i - 1].lng + (pts[i].lng - pts[i - 1].lng) * t;
        if (!Engine.onCampus(lat, lng)) off += seg / n;
      }
    }
    return off;
  }

  function toCandidate(p) {
    if (!p || !p.steps || !p.steps.length) return null;
    const geometry = [];
    const steps = [];
    p.steps.forEach(s => {
      const seg = decode(s.polyline);
      seg.forEach(q => {
        const last = geometry[geometry.length - 1];
        if (last && Math.abs(last.lat - q.lat) < 1e-9 && Math.abs(last.lng - q.lng) < 1e-9) return;
        geometry.push(q);
      });
      const dist = Math.round(Number(s.distance) || 0);
      if (!dist) return;
      const text = String(s.instruction || s.road || '继续前行').replace(/<[^>]+>/g, '');
      steps.push({ text, dist, geometry: seg });
    });
    if (geometry.length < 2) return null;
    return {
      meters: Number(p.distance) || 0,
      minutes: Number(p.duration) ? Number(p.duration) / 60 : 0,
      geometry, steps,
      offBucket: Math.round(offCampusMeters(geometry) / 50)   // 50 米内视为同等“校内程度”
    };
  }

  /* mode: walking | driving | bicycling，返回 { kind, meters, minutes, geometry, steps } 或 null */
  async function request(mode, a, b) {
    const o = gcj(a.lat, a.lng), d = gcj(b.lat, b.lng);
    const qs = 'origin=' + encodeURIComponent(o[1].toFixed(6) + ',' + o[0].toFixed(6))
      + '&destination=' + encodeURIComponent(d[1].toFixed(6) + ',' + d[0].toFixed(6));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000);
    try {
      const res = await fetch(BASE + mode + '?' + qs, { signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok) return null;
      const j = await res.json();
      // v3：{ status:'1', route:{paths:[…]} }；v4 骑行：{ errcode:0, data:{paths:[…]} }
      const paths = (j.route && j.route.paths) || (j.data && j.data.paths);
      if (!paths || !paths.length) return null;

      // 高德会给出多条候选：不取第一条/最短，优先选尽量在校内行驶的方案，其次才比距离
      const candidates = [];
      paths.forEach(p => {
        const c = toCandidate(p);
        if (c) candidates.push(c);
      });
      if (!candidates.length) return null;
      candidates.sort((x, y) => x.offBucket - y.offBucket || x.meters - y.meters);
      const best = candidates[0];
      return {
        kind: mode,
        meters: best.meters,
        minutes: best.minutes,
        geometry: best.geometry,
        steps: best.steps
      };
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function route(mode, a, b) {
    if (!hasKey || !a || !b) return Promise.resolve(null);
    return request(mode, a, b);
  }

  return {
    check,
    available: () => hasKey,
    walking: (a, b) => route('walking', a, b),
    driving: (a, b) => route('driving', a, b),
    bicycling: (a, b) => route('bicycling', a, b)
  };
})();
