/* 珞珈导航 · 校内真实步行路网（数据来自 OpenStreetMap）
   用途：提供校内步行路网数据，路径计算严格沿真实道路走（不在底图上绘制）。 */

const PathNet = (() => {
  let adj = {};
  let nodes = {};
  let allWays = [];
  let ready = false;

  const FACTOR = {
    steps: 1.2, service: 1.04, residential: 1.03, unclassified: 1.02,
    pedestrian: 1, path: 1.03, footway: 1
  };

  const keyOf = p => p[0].toFixed(6) + ',' + p[1].toFixed(6);

  // 判断道路边是否进入封路圆形区域；使用局部米制投影，适合校内短路段
  function edgeHitsClosure(a, b, c) {
    const r = Math.max(5, Number(c.radius) || 40);
    const kx = 111320 * Math.cos(Number(c.lat) * Math.PI / 180);
    const ky = 110540;
    const ax = (a.lng - c.lng) * kx, ay = (a.lat - c.lat) * ky;
    const bx = (b.lng - c.lng) * kx, by = (b.lat - c.lat) * ky;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    return Math.hypot(ax + dx * t, ay + dy * t) <= r;
  }

  function ensure(id, p) {
    if (!nodes[id]) {
      nodes[id] = { lat: p[0], lng: p[1], e: [] };
    }
    return nodes[id];
  }

  function addEdge(aId, bId, dist, name, hw, tunnel) {
    const a = nodes[aId], b = nodes[bId];
    const crossesBayi = (a.lat < 30.5338 && b.lat > 30.5338) || (a.lat > 30.5338 && b.lat < 30.5338);
    const mid = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };
    const off = tunnel ? false : !Engine.onCampus(mid.lat, mid.lng);
    a.e.push({ to: bId, d: dist, name, hw, tunnel, crossesBayi, off });
    b.e.push({ to: aId, d: dist, name, hw, tunnel, crossesBayi, off });
  }

  function load(data) {
    allWays = data.ways || [];
    adj = {}; nodes = {};
    allWays.forEach(w => {
      const ids = w.g.map(p => keyOf(p));
      for (let i = 0; i < w.g.length; i++) ensure(ids[i], w.g[i]);
      for (let i = 1; i < w.g.length; i++) {
        const a = w.g[i - 1], b = w.g[i];
        const d = Engine.haversine({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] });
        if (d < 0.5) continue;
        addEdge(ids[i - 1], ids[i], d, w.n || '', w.h || '', !!w.t);
      }
    });
    ready = true;
  }

  function nearest(pos) {
    let best = null, bestD = Infinity;
    Object.keys(nodes).forEach(id => {
      const n = nodes[id];
      const d = Engine.haversine(pos, n);
      if (d < bestD) { bestD = d; best = id; }
    });
    return { id: best, distance: bestD };
  }

  function route(startPlace, endPlace, opts = {}) {
    if (!ready) return { ok: false, reason: '路网未加载' };
    const s = nearest(startPlace), e = nearest(endPlace);
    if (!s.id || !e.id) return { ok: false, reason: '附近没有可步行道路' };
    // 吸附距离过大说明该地点周边没有校内小路数据，交给离线路网兜底，避免路线停在几百米外
    if (s.distance > 150 || e.distance > 150) {
      return { ok: false, reason: '起点或终点附近缺少校内小路数据' };
    }

    const blocked = new Set();
    (opts.blockedGates || []).forEach(p => {
      const hit = nearest(p);
      if (hit.id && hit.distance <= 60) blocked.add(hit.id);
    });

    const closures = Array.isArray(opts.closures) ? opts.closures : [];

    const dist = {}, prev = {};
    Object.keys(nodes).forEach(id => { dist[id] = Infinity; });
    dist[s.id] = 0;
    const pq = [[0, s.id]];
    const done = {};
    while (pq.length) {
      let mi = 0;
      for (let i = 1; i < pq.length; i++) if (pq[i][0] < pq[mi][0]) mi = i;
      const [d, id] = pq.splice(mi, 1)[0];
      if (done[id]) continue;
      done[id] = true;
      if (id === e.id) break;
      for (const nb of nodes[id].e) {
        if (blocked.has(nb.to)) continue;
        if (closures.some(c => edgeHitsClosure(nodes[id], nodes[nb.to], c))) continue;
        let f = FACTOR[nb.hw] || 1.05;
        if (opts.avoidSteps && nb.hw === 'steps') f *= 25;
        // 尽量不在地面横穿八一路：优先走地下通道
        if (nb.crossesBayi && !nb.tunnel) f *= 12;
        if (opts.avoidOff && nb.off) f *= 12;
        const nd = d + nb.d * f;
        if (nd < dist[nb.to]) {
          dist[nb.to] = nd;
          prev[nb.to] = { id, nb };
          pq.push([nd, nb.to]);
        }
      }
    }
    if (!isFinite(dist[e.id])) return { ok: false, reason: '小路网没有连通这两个地点' };

    const chain = [];
    let cur = e.id;
    while (cur !== s.id) {
      const p = prev[cur];
      if (!p) return { ok: false, reason: '路径回溯失败' };
      chain.unshift({ from: p.id, to: cur, nb: p.nb });
      cur = p.id;
    }

    const geometry = chain.map(c => ({ lat: nodes[c.from].lat, lng: nodes[c.from].lng }));
    geometry.push({ lat: nodes[e.id].lat, lng: nodes[e.id].lng });
    let meters = 0;
    chain.forEach(c => { meters += c.nb.d; });

    // 补上「楼栋 → 最近小路」的接驳段，避免路线停在离目标一两百米的路口
    const startPt = { lat: startPlace.lat, lng: startPlace.lng };
    const endPt = { lat: endPlace.lat, lng: endPlace.lng };
    const headIn = Engine.haversine(startPt, geometry[0]);
    const tailIn = Engine.haversine(geometry[geometry.length - 1], endPt);
    if (closures.some(c => edgeHitsClosure(startPt, geometry[0], c))) {
      return { ok: false, reason: '起点位于封路区域或接驳道路被封闭' };
    }
    if (closures.some(c => edgeHitsClosure(geometry[geometry.length - 1], endPt, c))) {
      return { ok: false, reason: '终点位于封路区域或接驳道路被封闭' };
    }
    if (headIn > 3) { geometry.unshift(startPt); meters += headIn; }
    if (tailIn > 3) { geometry.push(endPt); meters += tailIn; }

    return {
      ok: true,
      geometry,
      meters,
      minutes: meters / MAP.walkSpeed,
      steps: buildSteps(chain, startPlace, endPlace),
      chain
    };
  }

  function bearing(a, b) {
    const dx = (b.lng - a.lng) * Math.cos((a.lat + b.lat) / 2 * Math.PI / 180);
    const dy = b.lat - a.lat;
    return (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
  }

  function buildSteps(chain, startPlace, endPlace) {
    const steps = [{ text: `从${startPlace.name}出发`, dist: 0, notes: [] }];
    let group = null;
    const flush = () => {
      if (!group) return;
      const dir = group.unknown
        ? (group.turn === 0 ? '直行' : (group.turn > 0 ? '右转' : '左转'))
        : (group.turn === 0 ? '沿' : '转上');
      const namePart = group.name ? `${group.name}` : '';
      let text;
      if (group.name) {
        text = group.turn === 0
          ? `沿${namePart}走 ${Math.round(group.d)} 米`
          : `${group.turn > 0 ? '右转' : '左转'}，沿${namePart}走 ${Math.round(group.d)} 米`;
      } else {
        text = `${dir} ${Math.round(group.d)} 米`;
      }
      steps.push({ text, dist: Math.round(group.d), notes: [] });
      group = null;
    };

    chain.forEach((c, i) => {
      const a = { lat: nodes[c.from].lat, lng: nodes[c.from].lng };
      const b = { lat: nodes[c.to].lat, lng: nodes[c.to].lng };
      const brg = bearing(a, b);
      let turn = 0;
      if (i > 0) {
        let diff = brg - chain[i - 1].brg;
        while (diff > 180) diff -= 360;
        while (diff < -180) diff += 360;
        turn = Math.abs(diff) < 25 ? 0 : (diff > 0 ? 1 : -1);
      }
      c.brg = brg;
      const name = c.nb.name;
      if (!group) {
        group = { name, turn, d: 0, unknown: !name };
      } else if (name !== group.name) {
        flush();
        group = { name, turn, d: 0, unknown: !name };
      } else if (turn !== 0 && group.d > 40) {
        flush();
        group = { name, turn, d: 0, unknown: !name };
      }
      group.d += c.nb.d;
    });
    flush();
    steps.push({ text: `到达${endPlace.name}`, dist: 0, notes: [] });
    return steps;
  }

  return {
    load, route, nearest,
    get ready() { return ready; },
    get ways() { return allWays; }
  };
})();
