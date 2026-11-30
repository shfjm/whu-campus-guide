/* 珞珈导航 · 校园巴士
   线路与站点取自武汉大学总务后勤部公开信息。
   高德可用时，站点间行车段走高德驾车路径、接驳段走高德步行路径；否则退回校内路网。 */

const Bus = (() => {
  const SPEED = 250;      // 巴士平均 15 km/h，含进出站（米/分）
  const DWELL = 0.33;     // 每站停靠约 20 秒（分钟）
  const WALK_MAX = 900;   // 步行接驳上限（米）
  const WAIT_CAP = 20;    // 等车时间上限（分钟）

  const LINES = BUS_LINES.map(L => {
    const stopList = L.stops.map(id => ({ id, ...BUS_STOPS[id] }));
    const seg = [];
    const n = L.loop ? stopList.length : stopList.length - 1;
    for (let i = 0; i < n; i++) {
      const a = stopList[i], b = stopList[(i + 1) % stopList.length];
      seg.push(Engine.haversine(a, b));
    }
    return { ...L, stopList, seg };
  });

  const toMin = t => {
    const [h, m] = String(t || '0:0').split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };

  // 按出发时刻估算等车：从首班起按发车间隔推算下一班；不在运营时段返回 null
  function waitOf(L, departMin) {
    const now = ((departMin % 1440) + 1440) % 1440;
    const f = toMin(L.from), t = toMin(L.to);
    if (now < f || now > t) return null;
    const k = Math.max(0, Math.ceil((now - f) / L.headway));
    const next = f + k * L.headway;
    return Math.max(1, Math.min(WAIT_CAP, next - now));
  }

  /* ---------- 高德路径（经本机转发，失败直连；都没有 Key 时返回 null） ---------- */
  /* ---------- 路段几何（只用内置校内路网；高德接口仅保留在开发者面板） ---------- */
  const pathCache = new Map();
  let closures = [];
  function setClosures(list) {
    closures = Array.isArray(list) ? list : [];
    pathCache.clear();
  }

  function fallbackPath(a, b, avoidSteps) {
    const blockedGates = PLACES.filter(p => p.gate && p.gate.student === false);
    const k = (avoidSteps ? 'w' : 'b') + ':' + a.lat.toFixed(5) + ',' + a.lng.toFixed(5) + '>' + b.lat.toFixed(5) + ',' + b.lng.toFixed(5)
      + ':' + blockedGates.map(p => p.id).join(',')
      + ':' + closures.map(c => c.id || `${c.lat},${c.lng},${c.radius}`).join('|');
    if (pathCache.has(k)) return pathCache.get(k);
    const r = PathNet.route(a, b, { avoidSteps, avoidOff: false, blockedGates, closures });
    const out = r && r.ok
      ? { geometry: r.geometry, meters: r.meters, minutes: r.minutes }
      : closures.length ? null
      : { geometry: [{ lat: a.lat, lng: a.lng }, { lat: b.lat, lng: b.lng }], meters: Engine.haversine(a, b), minutes: Engine.haversine(a, b) / MAP.walkSpeed };
    pathCache.set(k, out);
    return out;
  }

  // 接驳步行：高德可用时走高德步行，按实际绘制的折线长度计算，避免与实际画出的线对不上
  async function walkLeg(start, stop) {
    const r = !closures.length && AmapApi.available() ? await AmapApi.walking(start, stop) : null;
    if (r && r.geometry.length > 1) {
      const meters = polyLen(r.geometry);
      if (meters > 1) return { geometry: r.geometry, meters };
    }
    const fallback = fallbackPath(start, stop, true);
    if (!fallback) return null;
    return { geometry: fallback.geometry, meters: polyLen(fallback.geometry) };
  }

  // 站间行车：高德驾车优先；绕行超过直线 2.2 倍时用校内路网/直线示意
  async function driveSeg(a, b) {
    const straight = Engine.haversine(a, b);
    const limit = Math.max(straight * 2.2, straight + 400);
    const amap = !closures.length && AmapApi.available() ? await AmapApi.driving(a, b) : null;
    if (amap && polyLen(amap.geometry) <= limit) {
      return { geometry: amap.geometry, minutes: amap.minutes || null };
    }
    const f = fallbackPath(a, b, false);
    if (!f) return null;
    if (polyLen(f.geometry) > limit) {
      if (closures.length) return null;
      return { geometry: [{ lat: a.lat, lng: a.lng }, { lat: b.lat, lng: b.lng }], minutes: null };
    }
    return { geometry: f.geometry, minutes: null };
  }

  /* ---------- 线路计程 ---------- */
  function ride(L, i, j) {
    const n = L.stopList.length;
    if (!L.loop) {
      if (j > i) {
        let m = 0;
        for (let k = i; k < j; k++) m += L.seg[k];
        return { meters: m, hops: j - i, back: false };
      }
      let m = 0;
      for (let k = j; k < i; k++) m += L.seg[k];
      return { meters: m, hops: i - j, back: true };
    }
    let a = i, ma = 0, ha = 0;
    while (a !== j && ha < n) { ma += L.seg[a]; a = (a + 1) % n; ha++; }
    let b = i, mb = 0, hb = 0;
    while (b !== j && hb < n) { b = (b - 1 + n) % n; mb += L.seg[b]; hb++; }
    return ma <= mb ? { meters: ma, hops: ha, back: false } : { meters: mb, hops: hb, back: true };
  }

  const estRideMinutes = (meters, hops) => meters / SPEED + Math.max(0, hops - 1) * DWELL;

  function polyLen(geom) {
    let m = 0;
    for (let i = 1; i < (geom || []).length; i++) m += Engine.haversine(geom[i - 1], geom[i]);
    return m;
  }

  function search(start, end, departMin) {
    const near = (p, list, max) => list
      .map((s, i) => ({ s, i, d: Engine.haversine(p, s) }))
      .filter(x => x.d <= max)
      .sort((a, b) => a.d - b.d);

    // 只考虑当前时刻还在运营的线路，并计入按班次推算的等车时间
    const waits = new Map();
    LINES.forEach(L => waits.set(L.id, waitOf(L, departMin)));
    const running = LINES.filter(L => waits.get(L.id) != null);

    const cands = [];
    running.forEach(L => {
      const w1 = waits.get(L.id);
      near(start, L.stopList, WALK_MAX).forEach(({ i, d }) => {
        near(end, L.stopList, WALK_MAX).forEach(({ i: j, d: d2 }) => {
          if (i === j) return;
          const rd = ride(L, i, j);
          if (rd.meters < 150) return;
          const total = d / MAP.walkSpeed + w1 + estRideMinutes(rd.meters, rd.hops) + d2 / MAP.walkSpeed;
          cands.push({ legs: [{ L, i, j, rd, wait: w1 }], total, d1: d, d2 });
        });
      });
    });

    running.forEach(L1 => {
      const w1 = waits.get(L1.id);
      near(start, L1.stopList, WALK_MAX).forEach(({ i, d }) => {
        L1.stopList.forEach((t1, j) => {
          if (i === j) return;
          const rd1 = ride(L1, i, j);
          if (rd1.meters < 150) return;
          running.forEach(L2 => {
            if (L2.id === L1.id) return;
            const w2 = waits.get(L2.id);
            const k = L2.stopList.findIndex(s => s.id === t1.id);
            if (k < 0) return;
            near(end, L2.stopList, WALK_MAX).forEach(({ i: m, d: d2 }) => {
              if (m === k) return;
              const rd2 = ride(L2, k, m);
              if (rd2.meters < 150) return;
              const total = d / MAP.walkSpeed + w1 + estRideMinutes(rd1.meters, rd1.hops)
                + w2 + estRideMinutes(rd2.meters, rd2.hops) + d2 / MAP.walkSpeed;
              cands.push({
                legs: [
                  { L: L1, i, j, rd: rd1, wait: w1 },
                  { L: L2, i: k, j: m, rd: rd2, wait: w2 }
                ],
                total, d1: d, d2
              });
            });
          });
        });
      });
    });

    if (!cands.length) return { best: null, allClosed: running.length === 0 };
    cands.sort((a, b) => a.total - b.total);
    // 前 8 个候选按真实步行路网距离校正，避免「直线很近、走路绕远」的站点被选中
    let best = null;
    cands.slice(0, 8).forEach(c => {
      const f = c.legs[0], l = c.legs[c.legs.length - 1];
      const w1 = PathNet.route(start, f.L.stopList[f.i], { avoidSteps: true, avoidOff: false, blockedGates: PLACES.filter(p => p.gate && p.gate.student === false), closures });
      const w2 = PathNet.route(l.L.stopList[l.j], end, { avoidSteps: true, avoidOff: false, blockedGates: PLACES.filter(p => p.gate && p.gate.student === false), closures });
      if (closures.length && (!w1 || !w1.ok || !w2 || !w2.ok)) return;
      const m1 = w1 && w1.ok ? w1.meters : c.d1;
      const m2 = w2 && w2.ok ? w2.meters : c.d2;
      const rideMin = c.legs.reduce((s, g) => s + g.wait + estRideMinutes(g.rd.meters, g.rd.hops), 0);
      const total = m1 / MAP.walkSpeed + rideMin + m2 / MAP.walkSpeed;
      if (!best || total < best.total) best = { ...c, total, m1, m2 };
    });
    return { best, allClosed: false };
  }

  async function rideGeometry(L, i, rd) {
    const n = L.stopList.length;
    const pairs = [];
    let idx = i;
    for (let k = 0; k < rd.hops; k++) {
      const nxt = rd.back ? (idx - 1 + n) % n : (idx + 1) % n;
      pairs.push([L.stopList[idx], L.stopList[nxt]]);
      idx = nxt;
    }
    // 并行取各段几何，缩短首屏等待
    const segs = await Promise.all(pairs.map(([a, b]) => driveSeg(a, b)));
    if (segs.some(p => !p)) return null;

    const out = [];
    let minutes = 0;
    let hasAmap = true;
    segs.forEach(p => {
      if (p.minutes == null) hasAmap = false;
      else minutes += p.minutes;
      // 每一段本来就是「当前站 → 下一站」的方向，反向行驶时不能再翻转，
      // 否则同一段会被来回画两遍，路线看起来像折返
      p.geometry.forEach(q => {
        const last = out[out.length - 1];
        if (last && Math.abs(last.lat - q.lat) < 1e-7 && Math.abs(last.lng - q.lng) < 1e-7) return;
        out.push(q);
      });
    });
    return { geometry: out, minutes: hasAmap ? minutes : null, meters: polyLen(out) };
  }

  async function plan(start, end, opts = {}) {
    if (!PathNet.ready) return { ok: false, reason: '校内路网尚未加载完成' };
    if (!start || !end) return { ok: false, reason: '请先选择起点和终点' };
    const departMin = opts.departMin != null ? opts.departMin : Engine.nowMinutes();

    const found = search(start, end, departMin);
    if (!found.best) {
      return {
        ok: false,
        reason: found.allClosed
          ? '当前时段校园巴士已停运（运营 07:20–22:40）'
          : '900 米内没有可用的巴士方案'
      };
    }
    const best = found.best;

    const first = best.legs[0];
    const last = best.legs[best.legs.length - 1];
    const boardStop = first.L.stopList[first.i];
    const alightStop = last.L.stopList[last.j];

    const leg1 = await walkLeg(start, boardStop);
    const leg2 = await walkLeg(alightStop, end);
    if (!leg1 || !leg2) return { ok: false, reason: '封路区域内暂无安全的巴士接驳路线' };

    const busGeom = [];
    let amapMinutes = 0;
    let allAmap = true;
    let estMinutes = 0;
    let rideMeters = 0;
    for (const g of best.legs) {
      const r = await rideGeometry(g.L, g.i, g.rd);
      if (!r) return { ok: false, reason: '封路区域内暂无安全的巴士行车路线' };
      if (r.minutes == null) allAmap = false;
      else amapMinutes += r.minutes;
      estMinutes += estRideMinutes(g.rd.meters, g.rd.hops);
      rideMeters += r.meters || g.rd.meters;
      r.geometry.forEach(q => {
        const prev = busGeom[busGeom.length - 1];
        if (prev && Math.abs(prev.lat - q.lat) < 1e-7 && Math.abs(prev.lng - q.lng) < 1e-7) return;
        busGeom.push(q);
      });
    }

    const geometry = [];
    const parts = [];
    const addPart = (kind, geom, color) => {
      if (!geom || geom.length < 2 || polyLen(geom) < 5) return;   // 忽略贴着站点的几米接驳，避免重复描线
      parts.push({ kind, geometry: geom, color });
      geom.forEach(q => {
        const prev = geometry[geometry.length - 1];
        if (prev && Math.abs(prev.lat - q.lat) < 1e-7 && Math.abs(prev.lng - q.lng) < 1e-7) return;
        geometry.push(q);
      });
    };
    addPart('walk', leg1.geometry);
    addPart('bus', busGeom, first.L.color);
    addPart('walk', leg2.geometry);

    let hops = 0, waitMin = 0;
    best.legs.forEach(g => { hops += g.rd.hops; waitMin += g.wait; });
    // 高德驾车时长是空车速度，按 1.3 倍折算成巴士（含上下客）
    const rideMin = allAmap ? amapMinutes * 1.3 + hops * DWELL : estMinutes;

    const walkMin1 = leg1.meters / MAP.walkSpeed;
    const walkMin2 = leg2.meters / MAP.walkSpeed;
    const minutes = walkMin1 + waitMin + rideMin + walkMin2;
    const meters = leg1.meters + rideMeters + leg2.meters;

    const steps = [
      { text: `从${start.name}出发`, dist: 0, notes: [] },
      { text: `步行 ${Math.round(leg1.meters)} 米到「${boardStop.name}」站`, dist: Math.round(leg1.meters), kind: 'walk', notes: [] }
    ];
    best.legs.forEach((g, idx) => {
      const a = g.L.stopList[g.i], b = g.L.stopList[g.j];
      steps.push({
        text: `乘${g.L.name} ${a.name} 上车 → ${b.name} 下车，${g.rd.hops} 站`,
        dist: Math.round(g.rd.meters), noDist: true, kind: 'bus',
        notes: [{ cls: 'gate', text: `预计等车 ${Math.round(g.wait)} 分钟（${g.L.name} 每 ${g.L.headway} 分钟一班，${g.L.from}–${g.L.to}）` }]
      });
      const next = best.legs[idx + 1];
      if (next) {
        steps.push({
          text: `在「${b.name}」站换乘${next.L.name}`,
          dist: 0, kind: 'transfer', notes: [{ cls: '', text: '换乘无需出站，原地等车' }]
        });
      }
    });
    steps.push({ text: `下车后步行 ${Math.round(leg2.meters)} 米到达${end.name}`, dist: Math.round(leg2.meters), kind: 'walk', notes: [] });
    steps.push({ text: `到达${end.name}`, dist: 0, notes: [] });

    const warnings = [];
    const walkOnly = PathNet.route(start, end, { avoidSteps: false, avoidOff: true, blockedGates: PLACES.filter(p => p.gate && p.gate.student === false), closures });
    if (walkOnly && walkOnly.ok && walkOnly.minutes < minutes) {
      warnings.push({ level: 'info', text: `直达步行约 ${Math.round(walkOnly.minutes)} 分钟，比坐车更快` });
    }
    const rule = Engine.placeRule(end);
    if (rule && rule.card) warnings.push({ level: 'info', text: `进入${end.name}需刷校园卡` });

    const lineName = best.legs.map(g => g.L.name).join('→');
    return {
      ok: true, source: 'bus', meters, minutes, offMeters: 0, gates: [],
      steps, geometry, parts, warnings,
      bus: {
        line: lineName, color: first.L.color, board: boardStop.name, alight: alightStop.name,
        hops, wait: Math.round(waitMin), transfer: best.legs.length - 1,
        headway: first.L.headway, service: first.L.from + '–' + first.L.to,
        walkMeters: Math.round(leg1.meters + leg2.meters), rideMeters: Math.round(rideMeters),
        boardPoint: { lat: boardStop.lat, lng: boardStop.lng },
        alightPoint: { lat: alightStop.lat, lng: alightStop.lng }
      }
    };
  }

  return { plan, setClosures, LINES };
})();
