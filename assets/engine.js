/* 珞珈导航 · 路径引擎
   1) 依据学部范围自动识别"校外路段"
   2) Dijkstra 求最短步行路线，严格模式排除校外边
   3) 门禁节点按出发/到达时间校验，遇到关闭的门禁自动改道
   4) 地点搜索（名称、别名、类型） */

const Engine = (() => {
  const M = MAP;
  const EPS = 1e-9;
  const R = 6371000;

  /* ---------- 几何 / 距离 ---------- */
  function haversine(a, b) {
    const dLat = (b.lat - a.lat) * Math.PI / 180;
    const dLng = (b.lng - a.lng) * Math.PI / 180;
    const la1 = a.lat * Math.PI / 180, la2 = b.lat * Math.PI / 180;
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function pointInPoly(lat, lng, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [yi, xi] = poly[i], [yj, xj] = poly[j];
      const hit = ((yi > lat) !== (yj > lat)) &&
        (lng < ((xj - xi) * (lat - yi)) / ((yj - yi) || EPS) + xi);
      if (hit) inside = !inside;
    }
    return inside;
  }

  function paddingFor(lat) {
    // 1 米对应的经纬度跨度
    return { lat: 1 / 111320, lng: 1 / (111320 * Math.cos(lat * Math.PI / 180)) };
  }

  function distToPoly(lat, lng, poly) {
    let best = Infinity;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const p = projectMeters(lat, lng, a, b);
      best = Math.min(best, Math.hypot(p.x, p.y));
    }
    return best;
  }

  function projectMeters(lat, lng, a, b) {
    // 以目标点为原点做平面近似
    const kLat = 111320;
    const kLng = 111320 * Math.cos(lat * Math.PI / 180);
    const ax = (a[1] - lng) * kLng, ay = (a[0] - lat) * kLat;
    const bx = (b[1] - lng) * kLng, by = (b[0] - lat) * kLat;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    if (!len2) return { x: ax, y: ay };
    let t = -(ax * dx + ay * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return { x: ax + dx * t, y: ay + dy * t };
  }

  function onCampus(lat, lng, tol = M.offTolerance) {
    for (const z of ZONES) {
      for (const ring of z.rings) {
        if (pointInPoly(lat, lng, ring)) return true;
        if (distToPoly(lat, lng, ring) <= tol) return true;
      }
    }
    return false;
  }

  function zoneAt(lat, lng) {
    for (const z of ZONES) {
      for (const ring of z.rings) if (pointInPoly(lat, lng, ring)) return z.id;
    }
    return null;
  }

  /* ---------- 时间 ---------- */
  function toMin(hhmm) {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  }
  function fmtMin(min) {
    const v = ((Math.round(min) % 1440) + 1440) % 1440;
    return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
  }
  function inWindow(minute, from, to) {
    const f = toMin(from), t = toMin(to);
    if (f === 0 && t >= 1439) return true;
    if (f <= t) return minute >= f && minute <= t;
    return minute >= f || minute <= t;
  }
  function nowMinutes() {
    const d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }

  /* ---------- 建图 ---------- */
  const graph = {};
  const edgeList = [];

  function build() {
    Object.keys(NODES).forEach(id => { graph[id] = []; });
    EDGES.forEach(([aId, bId, road, opt = {}]) => {
      const a = NODES[aId], b = NODES[bId];
      const mid = { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };
      const dist = haversine(a, b);
      const off = opt.tunnel ? false : (opt.off || !onCampus(mid.lat, mid.lng));
      const edge = {
        a: aId, b: bId, road, dist,
        stairs: !!opt.stairs, tunnel: !!opt.tunnel,
        offCampus: off
      };
      graph[aId].push({ to: bId, edge });
      graph[bId].push({ to: aId, edge });
      edgeList.push(edge);
    });
  }
  build();

  /* ---------- 门禁 ---------- */
  function gateInfo(nodeId) {
    const p = PLACES.find(x => x.node === nodeId && x.gate);
    return p ? { place: p, ...p.gate } : null;
  }

  function solve(startNode, endNode, opts, banned) {
    const dist = {}, prev = {}, visited = {};
    Object.keys(NODES).forEach(id => { dist[id] = Infinity; });
    dist[startNode] = 0;

    const queue = [[0, startNode]];
    while (queue.length) {
      queue.sort((x, y) => x[0] - y[0]);
      const [d, id] = queue.shift();
      if (visited[id]) continue;
      visited[id] = true;
      if (id === endNode) break;

      for (const { to, edge } of graph[id]) {
        if (banned && banned.has(to)) continue;
        let cost = edge.dist;
        if (edge.offCampus) {
          if (opts.strict) continue;
          cost *= M.softPenalty;
        }
        if (opts.accessible && edge.stairs) cost *= 12;
        else if (edge.stairs) cost *= 1.15;
        if (edge.tunnel) cost *= 1.02;

        const nd = d + cost;
        if (nd < dist[to] - EPS) {
          dist[to] = nd;
          prev[to] = { id, edge };
          queue.push([nd, to]);
        }
      }
    }
    if (!isFinite(dist[endNode])) return null;

    const path = [], edges = [];
    let cur = endNode;
    while (cur !== startNode) {
      const p = prev[cur];
      if (!p) return null;
      path.unshift(cur);
      edges.unshift(p.edge);
      cur = p.id;
    }
    path.unshift(startNode);
    return { path, edges };
  }

  function score(body, departMin) {
    let meters = 0, offMeters = 0, stairs = 0;
    const segments = [];
    body.edges.forEach(edge => {
      meters += edge.dist;
      if (edge.offCampus) offMeters += edge.dist;
      if (edge.stairs) stairs++;
      segments.push({ ...edge, startMeters: meters - edge.dist });
    });

    const gates = [];
    body.path.forEach((nodeId, i) => {
      const g = gateInfo(nodeId);
      if (!g) return;
      const accBefore = i === 0 ? 0 : segments[i - 1].startMeters + segments[i - 1].dist;
      const arrival = departMin + accBefore / M.walkSpeed;
      gates.push({
        nodeId,
        name: g.place.full || g.place.name,
        kind: g.tunnel ? 'tunnel' : 'gate',
        from: g.from, to: g.to, card: !!g.card, student: g.student !== false, note: g.note || '',
        arrival: fmtMin(arrival),
        closed: !inWindow(((arrival % 1440) + 1440) % 1440, g.from, g.to)
      });
    });

    return { meters, minutes: meters / M.walkSpeed, offMeters, stairs, gates, segments };
  }

  /* ---------- 分步指引 ---------- */
  function bearingText(a, b) {
    const dx = (b.lng - a.lng) * Math.cos((a.lat + b.lat) / 2 * Math.PI / 180);
    const dy = b.lat - a.lat;
    const deg = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
    const dirs = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];
    const idx = Math.round(deg / 45) % 8;
    const near = Math.abs(((deg + 22.5) % 90) - 45) > 39;
    return near ? '正前方' : `向${dirs[idx]}`;
  }

  function stepsFrom(body, startPlace, endPlace) {
    const steps = [];
    let group = null;
    const pushGroup = () => {
      if (!group) return;
      const notes = [];
      if (group.edges.some(e => e.tunnel)) notes.push({ cls: 'gate', text: '经地下通道，需刷校园卡' });
      if (group.edges.some(e => e.stairs)) notes.push({ cls: '', text: '本段有台阶，搬行李建议绕行主路' });
      if (group.edges.some(e => e.offCampus)) notes.push({ cls: 'danger', text: '此段在校外道路（东湖路），注意来车' });
      steps.push({
        text: `沿${group.name}${bearingText(group.from, group.to)}走 ${Math.round(group.meters)} 米`,
        dist: Math.round(group.meters), notes
      });
      group = null;
    };

    body.edges.forEach((edge, i) => {
      const a = NODES[body.path[i]], b = NODES[body.path[i + 1]];
      if (!group || group.name !== edge.road) {
        pushGroup();
        group = { name: edge.road, from: a, to: b, meters: 0, edges: [] };
      }
      group.to = b;
      group.meters += edge.dist;
      group.edges.push(edge);
    });
    pushGroup();

    steps.unshift({ text: `从${startPlace.name}出发`, dist: 0, notes: [] });
    steps.push({ text: `到达${endPlace.name}`, dist: 0, notes: [] });
    return steps;
  }

  /* ---------- 对外：路线 ---------- */
  function placeRule(place) {
    if (place.gate) return place.gate;
    if (place.access) return place.access;
    if (place.type === 'dorm') return DORM_RULE;
    if (place.type === 'teaching') return TEACH_RULE;
    return null;
  }

  function route(startPlace, endPlace, options = {}) {
    if (!startPlace || !endPlace) return { ok: false, reason: '请选择起点和终点' };
    if (!NODES[startPlace.node]) return { ok: false, reason: '起点不在路网上' };
    if (!NODES[endPlace.node]) return { ok: false, reason: '终点不在路网上' };
    if (startPlace.id === endPlace.id) return { ok: false, reason: '起点和终点相同' };

    const departMin = options.departMin != null ? options.departMin : nowMinutes();
    const opts = { strict: options.strict !== false, accessible: !!options.accessible };

    const studentBlocked = new Set(PLACES.filter(p => p.gate && p.gate.student === false).map(p => p.node));
    let banned = new Set(studentBlocked);
    let body = solve(startPlace.node, endPlace.node, opts, banned);
    const reroutedFrom = [];

    for (let round = 0; round < 3 && body; round++) {
      const s = score(body, departMin);
      const closed = s.gates.filter(g => g.closed &&
        g.nodeId !== startPlace.node && g.nodeId !== endPlace.node);
      if (!closed.length) break;
      closed.forEach(g => banned.add(g.nodeId));
      const retry = solve(startPlace.node, endPlace.node, opts, banned);
      if (!retry) {
        body = solve(startPlace.node, endPlace.node, opts, new Set(studentBlocked));
        break;
      }
      closed.forEach(g => reroutedFrom.push(g.name));
      body = retry;
    }

    if (!body) {
      const anyBody = solve(startPlace.node, endPlace.node, { strict: false, accessible: opts.accessible }, studentBlocked);
      if (!anyBody) return { ok: false, reason: '校内路网暂未连通该地点' };
      const s2 = score(anyBody, departMin);
      s2.gates = s2.gates.filter(g => g.nodeId !== startPlace.node);
      return {
        ok: true, ...s2,
        steps: stepsFrom(anyBody, startPlace, endPlace),
        path: anyBody.path,
        warnings: [{ level: 'danger', text: `两地点之间暂无纯校内路线，需经过约 ${Math.round(s2.offMeters)} 米校外道路` }]
      };
    }

    const s = score(body, departMin);
    s.gates = s.gates.filter(g => g.nodeId !== startPlace.node);
    const warnings = [];

    if (s.offMeters > 0) {
      warnings.push({
        level: options.strict === false ? 'warn' : 'danger',
        text: options.strict === false
          ? `本路线含约 ${Math.round(s.offMeters)} 米校外道路，夜间建议结伴`
          : `无法完全避开校外道路，仍有约 ${Math.round(s.offMeters)} 米在东湖路`
      });
    }
    if (reroutedFrom.length) {
      warnings.push({ level: 'warn', text: `门禁已关闭，已改道避开：${[...new Set(reroutedFrom)].join('、')}` });
    }
    s.gates.filter(g => g.closed).forEach(g => {
      warnings.push({ level: 'danger', text: `${g.name} 此时已关闭（${g.from}–${g.to}），无法通行` });
    });
    if (s.stairs > 0 && !opts.accessible) {
      warnings.push({ level: 'info', text: '路线含台阶路段，带大件行李可开启"无障碍"改走主路' });
    }

    const rule = placeRule(endPlace);
    if (rule && rule.close) {
      const arrival = departMin + s.minutes;
      if ((((arrival % 1440) + 1440) % 1440) > toMin(rule.close)) {
        warnings.push({ level: 'danger', text: `${endPlace.name} ${rule.close} 关闭，到达时可能进不去` });
      }
    }
    const destRule = placeRule(endPlace);
    if (destRule && destRule.card) {
      warnings.push({ level: 'info', text: `进入${endPlace.name}需刷校园卡` });
    }

    return {
      ok: true, ...s,
      steps: stepsFrom(body, startPlace, endPlace),
      path: body.path, warnings
    };
  }

  /* ---------- 对外：搜索 ---------- */
  const TYPE_LABEL = {
    teaching: '教学楼', dorm: '宿舍', canteen: '食堂',
    library: '图书馆', gate: '门禁', sports: '运动场', service: '公共设施', busstop: '巴士站'
  };
  const TYPE_KEYWORD = {
    教学楼: 'teaching', 教室: 'teaching', 上课: 'teaching',
    宿舍: 'dorm', 寝室: 'dorm', 住宿: 'dorm',
    食堂: 'canteen', 吃饭: 'canteen', 餐厅: 'canteen',
    图书馆: 'library', 自习: 'library',
    门: 'gate', 门禁: 'gate', 校门: 'gate',
    操场: 'sports', 体育: 'sports', 运动: 'sports',
    巴士: 'busstop', 校车: 'busstop', 巴士站: 'busstop'
  };

  /* ---------- 搜索归一：俗称、学部简称、栋/舍/号楼、中文数字 ---------- */
  const ZONE_SHORT = [['信息学部', '信部'], ['文理学部', '文理'], ['工学部', '工部'], ['医学部', '医部']];
  const AREA_NICK = { 武测: '信息学部', 国软: '信息学部', 水院: '工学部', 湖医: '医学部' };
  const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

  // data.js 里的俗称表，直接挂到对应地点的别名上
  (typeof NICKNAMES !== 'undefined' ? NICKNAMES : []).forEach(([nick, target]) => {
    const p = PLACES.find(x => x.name === target);
    if (!p) return;
    p.alias = p.alias || [];
    if (!p.alias.includes(nick)) p.alias.push(nick);
  });

  function cn2digit(s) {
    return s.replace(/十([一二三四五六七八九])/g, (m, c) => '1' + CN_NUM[c])
      .replace(/十/g, '10')
      .replace(/[一二三四五六七八九]/g, c => String(CN_NUM[c]));
  }

  function normText(s) {
    const t = String(s || '').toLowerCase()
      .replace(/\s+/g, '')
      .replace(/[（）()【】\[\]·,，。._-]/g, '')
      .replace(/武汉大学|武大/g, '');
    return cn2digit(t).replace(/号楼|号舍/g, '栋').replace(/学生宿舍|学生公寓/g, '');
  }

  // 一个写法展开成多种写法：信部↔信息学部、19舍↔19栋↔19号楼、15、16舍↔15舍/16舍
  function pushVariants(set, s) {
    if (!s) return;
    const add = v => { if (v) set.add(v); };
    add(s);
    ZONE_SHORT.forEach(([full, short]) => {
      if (s.includes(full)) add(s.split(full).join(short));
      if (s.includes(short)) add(s.split(short).join(full));
    });
    const m = s.match(/^(.*?)(\d+[a-z]?)(舍|栋|楼)$/);
    if (m) {
      add(m[1] + m[2]);
      ['舍', '栋', '号楼'].forEach(suf => add(m[1] + m[2] + suf));
    }
    const mm = s.match(/^(.*?)([\d、]+)(舍|栋)$/);
    if (mm) {
      mm[2].split('、').filter(Boolean).forEach(n => {
        add(mm[1] + n);
        ['舍', '栋', '号楼'].forEach(suf => add(mm[1] + n + suf));
      });
    }
  }

  function buildKeys(name, alias) {
    const set = new Set();
    [name, ...(alias || [])].forEach(raw => {
      const n = normText(raw);
      pushVariants(set, n);
      ZONE_SHORT.forEach(([full, short]) => {
        [full, short].forEach(p => {
          if (n.startsWith(p)) pushVariants(set, n.slice(p.length));
        });
      });
    });
    return [...set];
  }

  const SEARCH_INDEX = PLACES.map(p => ({ p, keys: buildKeys(p.name, p.alias) }));

  function meta(p) {
    const z = ZONES.find(x => x.id === p.zone);
    return `${TYPE_LABEL[p.type] || '地点'}${z ? ' · ' + z.name : ''}`;
  }

  function rank(p, q, keys) {
    if (!q) return 20;
    const nq = normText(q);
    const name = p.name, full = p.full || '';
    if (name === q || full === q) return 0;
    if (keys.includes(nq)) return 1;
    if (keys.some(k => k.startsWith(nq))) return 2;
    if (name.includes(q)) return 4;
    if (keys.some(k => k.includes(nq))) return 5;
    if (full.includes(q)) return 6;
    const type = TYPE_KEYWORD[nq] || TYPE_KEYWORD[q];
    if (type && p.type === type) return 8;
    if ((TYPE_LABEL[p.type] || '').includes(q)) return 9;
    const area = AREA_NICK[nq];
    if (area) {
      const z = ZONES.find(x => x.id === p.zone);
      if (z && z.name === area) return 10;
    }
    if (p.area && p.area.includes(q)) return 10;
    return 99;
  }

  function search(q, opts = {}) {
    const query = (q || '').trim();
    const cat = opts.cat || 'all';
    const from = opts.from || null;
    return SEARCH_INDEX
      .filter(({ p }) => cat === 'all' || p.type === cat)
      .map(({ p, keys }) => {
        const r = rank(p, query, keys);
        if (query && r === 99) return null;
        return {
          place: p,
          score: r,
          distance: from ? haversine(from, p) : null
        };
      })
      .filter(Boolean)
      .sort((a, b) => {
        if (!query && cat === 'all' && a.distance != null && b.distance != null) {
          return a.distance - b.distance;
        }
        return a.score - b.score || (a.distance || 0) - (b.distance || 0);
      })
      .slice(0, opts.limit || 8);
  }

  function placeById(id) { return PLACES.find(p => p.id === id) || null; }

  function findPlace(text) {
    if (!text) return null;
    const t = text.trim();
    const exact = PLACES.find(p => p.name === t || p.full === t ||
      (p.alias || []).includes(t));
    if (exact) return exact;
    const hit = search(t, { limit: 1 })[0];
    return hit ? hit.place : null;
  }

  return {
    route, score, search, placeById, findPlace, placeRule, meta, TYPE_LABEL,
    fmtMin, toMin, nowMinutes, inWindow, haversine, onCampus, zoneAt, gateInfo,
    NODES, EDGES, edgeList, ZONES
  };
})();
