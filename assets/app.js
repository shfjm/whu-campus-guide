/* 珞珈导航 · 地图（Leaflet + 高德瓦片）与界面交互 */
(() => {
  const $ = sel => document.querySelector(sel);
  const state = {
    start: null,
    end: null,
    departMin: Engine.nowMinutes(),
    mode: 'walk',
    route: null,
    cat: 'all',
    results: [],
    active: -1,
    myPos: null,
    watchId: null,
    voiceOn: true,
    nav: null,
    follow: false,   // 导航中地图是否跟随当前位置
    navPending: false,
    pendingLocateStart: false,   // 等首次定位后自动补“当前位置”起点
    lastFix: null,
    deviceHeading: null,         // 手机罗盘朝向
    headingBound: false,
    gpsHeading: null,
    gpsHeadingAt: 0,
    mapBearing: 0,               // 地图旋转角（0 = 正北朝上）
    simTimer: null,
    sat: false
  };

  let activeClosures = [];

  /* ---------- 坐标：底图为 GCJ-02，数据按 WGS-84 存储 ---------- */
  const PI = Math.PI, A = 6378245.0, EE = 0.00669342162296594323;
  function outOfChina(lat, lng) {
    return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
  }
  function transformLat(x, y) {
    let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
    r += (20 * Math.sin(y * PI) + 40 * Math.sin(y / 3 * PI)) * 2 / 3;
    r += (160 * Math.sin(y / 12 * PI) + 320 * Math.sin(y * PI / 30)) * 2 / 3;
    return r;
  }
  function transformLng(x, y) {
    let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    r += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
    r += (20 * Math.sin(x * PI) + 40 * Math.sin(x / 3 * PI)) * 2 / 3;
    r += (150 * Math.sin(x / 12 * PI) + 300 * Math.sin(x / 30 * PI)) * 2 / 3;
    return r;
  }
  function gcj(lat, lng) {
    if (outOfChina(lat, lng)) return [lat, lng];
    let dLat = transformLat(lng - 105, lat - 35);
    let dLng = transformLng(lng - 105, lat - 35);
    const radLat = lat / 180 * PI;
    let magic = Math.sin(radLat);
    magic = 1 - EE * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180) / ((A * (1 - EE)) / (magic * sqrtMagic) * PI);
    dLng = (dLng * 180) / (A / sqrtMagic * Math.cos(radLat) * PI);
    return [lat + dLat, lng + dLng];
  }
  const LL = p => gcj(p.lat, p.lng);

  /* ---------- 底图 ---------- */
  // 高德瓦片真实最高 18 级；19 级由 Leaflet 超采样放大，仍能看清楼栋，再往上就糊了
  const MAX_ZOOM = 19;
  const map = L.map('map', {
    zoomControl: false,
    minZoom: 13,
    maxZoom: MAX_ZOOM,
    attributionControl: true,
    rotate: true,          // 导航时可旋转地图（车头朝上）
    bearing: 0,
    touchRotate: false,
    rotateControl: false
  }).setView(MAP.center, MAP.zoom);

  const TILE_OPTS = {
    maxZoom: MAX_ZOOM,
    keepBuffer: 4,          // 多缓存一圈瓦片，快速缩放时不断图
    updateWhenZooming: false
  };

  const tileNormal = L.tileLayer('https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}', {
    subdomains: ['1', '2', '3', '4'],
    ...TILE_OPTS,
    maxNativeZoom: 18,      // 高德最高 18 级，19–20 级复用 18 级瓦片放大
    attribution: '底图 © 高德地图'
  }).addTo(map);

  // 卫星影像没有高清瓦片，最高 18 级，19 级起为超采样放大
  const tileSat = L.tileLayer('https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}', {
    subdomains: ['1', '2', '3', '4'],
    ...TILE_OPTS,
    maxNativeZoom: 18,
    attribution: '影像 © 高德地图'
  });

  // 随地图旋转的图层放进 rotatePane；文字/标记仍留在不旋转的图层
  const rotHost = map.getPane('rotatePane');
  ['zonePane', 'routePane'].forEach((name, i) => {
    map.createPane(name, rotHost).style.zIndex = 350 + i * 60;
  });
  map.createPane('placePane').style.zIndex = 470;
  map.createPane('closurePane').style.zIndex = 460;
  const closureLayer = L.layerGroup().addTo(map);

  /* ---------- 学部范围 ---------- */
  const zoneLayer = L.layerGroup().addTo(map);
  ZONES.forEach(z => {
    const shape = L.polygon(z.rings.map(ring => ring.map(p => gcj(p[0], p[1]))), {
      pane: 'zonePane',
      color: '#2f5d45',
      weight: 2,
      dashArray: '8 6',
      fillColor: '#2f5d45',
      fillOpacity: 0.05
    }).addTo(zoneLayer);
    shape.bindTooltip(z.name, { permanent: true, direction: 'center', className: 'zone-tip' });
  });

  /* ---------- 校内路网（仅用于规划，不在地图上绘制） ---------- */
  async function loadPathNet() {
    try {
      const res = await fetch('assets/paths.json');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      PathNet.load(data);
      if (state.start && state.end) runRoute();
    } catch (e) {
      toast('本地路网未能读取，已改用在线步行路网');
    }
  }

  /* ---------- 地点标记 ---------- */
  const placeLayer = L.layerGroup().addTo(map);
  const markers = {};
  PLACES.forEach(p => {
    if (p.map === false) return;   // 宿舍楼等精细地点只进搜索，不铺标记，避免地图上挤成一片
    const icon = L.divIcon({
      className: '',
      html: `<div class="mk mk-${p.type}" data-id="${p.id}"><i></i><b>${p.name}</b></div>`,
      iconSize: [0, 0],
      iconAnchor: [0, 0]
    });
    const m = L.marker(LL(p), { icon, pane: 'placePane', keyboard: false, interactive: false })
      .addTo(placeLayer);
    markers[p.id] = m;
  });

  /* ---------- 校园巴士站点（地图上唯一可点击选目的地的地方） ---------- */
  const busMarkers = {};
  const busStopLayer = L.layerGroup().addTo(map);
  function buildBusStops() {
    if (typeof BUS_STOPS === 'undefined') return;
    const served = {};
    BUS_LINES.forEach(L => L.stops.forEach(id => {
      served[id] = served[id] || [];
      if (!served[id].includes(L.name)) served[id].push(L.name);
    }));
    Object.entries(BUS_STOPS).forEach(([id, s]) => {
      const lines = (served[id] || []).join('、');
      const icon = L.divIcon({
        className: '',
        html: `<div class="bus-stop" data-id="bs_${id}"><span class="bs-dot">巴</span><b>${s.name}</b></div>`,
        iconSize: [0, 0],
        iconAnchor: [0, 0]
      });
      const m = L.marker(gcj(s.lat, s.lng), {
        icon, pane: 'placePane', keyboard: false, riseOnHover: true, zIndexOffset: 300
      })
        .addTo(busStopLayer)
        .on('click', () => {
          const place = Engine.placeById('bs_' + id)
            || { id: 'bs_' + id, name: s.name, type: 'busstop', lat: s.lat, lng: s.lng };
          setEnd(place);
          buildQuickDest();
          runRoute();
          toast(`目的地：${s.name}${lines ? '（' + lines + '）' : ''}`);
        });
      m.bindTooltip(`${s.name}站<span>${lines || '校园巴士'}</span>`, {
        direction: 'top', offset: [0, -12], className: 'mk-tip'
      });
      busMarkers['bs_' + id] = m;
    });
  }

  function refreshMarkerState() {
    Object.entries(markers).forEach(([id, m]) => {
      const el = m.getElement();
      if (!el) return;
      const box = el.querySelector('.mk');
      if (!box) return;
      box.classList.toggle('is-start', !!state.start && state.start.id === id);
      box.classList.toggle('is-end', !!state.end && state.end.id === id);
    });
    Object.entries(busMarkers).forEach(([id, m]) => {
      const el = m.getElement();
      if (!el) return;
      const box = el.querySelector('.bus-stop');
      if (!box) return;
      box.classList.toggle('is-start', !!state.start && state.start.id === id);
      box.classList.toggle('is-end', !!state.end && state.end.id === id);
    });
  }

  LANDMARKS.forEach(l => {
    L.marker(gcj(l.lat, l.lng), {
      interactive: false,
      icon: L.divIcon({
        className: '',
        html: `<div class="landmark" style="font-size:${l.size}px">${l.text}</div>`,
        iconSize: [0, 0]
      })
    }).addTo(map);
  });

  /* ---------- GPS 实时定位 ---------- */
  const locLayer = L.layerGroup().addTo(map);
  let locMarker = null, locCircle = null;

  function nearestNode(pos) {
    let best = null, bestD = Infinity;
    Object.entries(NODES).forEach(([id, n]) => {
      const d = Engine.haversine(pos, n);
      if (d < bestD) { bestD = d; best = { id, ...n }; }
    });
    return { node: best, distance: bestD };
  }

  function locStatus(text, warn) {
    const el = $('#locStatus');
    if (!text) { el.hidden = true; return; }
    el.hidden = false;
    el.textContent = text;
    el.classList.toggle('warn', !!warn);
  }

  // 使用者图标朝向：箭头旋转到指定角度
  function setLocHeading(deg, instant) {
    if (!locMarker || deg == null || !Number.isFinite(deg)) return;
    const el = locMarker.getElement();
    const dot = el && el.querySelector('.loc-dot');
    if (!dot) return;
    dot.style.transition = instant ? 'none' : '';
    dot.style.transform = `rotate(${deg}deg)`;
  }

  /* 手机朝向（罗盘）：箭头指向手机朝向；无罗盘时退回 GPS 航向/路线方向 */
  function smoothAngle(prev, next, k) {
    const delta = ((next - prev + 540) % 360) - 180;
    return (prev + delta * k + 360) % 360;
  }

  function applyLocHeading(routeDeg, fromDevice) {
    let deg = state.deviceHeading;
    if (deg == null && state.gpsHeading != null && Date.now() - state.gpsHeadingAt < 15000) {
      deg = state.gpsHeading;
    }
    if (deg == null) deg = routeDeg;
    if (deg == null) return;
    // 地图旋转后，屏幕上的箭头角度要扣掉地图 bearing
    deg = (deg - (state.mapBearing || 0) + 360) % 360;
    setLocHeading(deg, !!fromDevice);
  }

  function onOrient(e) {
    let h = null;
    if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;
    else if ((e.absolute === true || e.type === 'deviceorientationabsolute') && typeof e.alpha === 'number') {
      h = 360 - e.alpha;
    }
    if (h == null || !Number.isFinite(h)) return;
    const screenAngle = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
    h = (h + Number(screenAngle) + 360) % 360;
    state.deviceHeading = state.deviceHeading == null ? h : smoothAngle(state.deviceHeading, h, 0.2);
    applyLocHeading(null, true);
  }

  // 需要在用户手势里调用（iOS 13+ 要求授权）
  function enableDeviceHeading() {
    if (state.headingBound) return;
    const DOE = window.DeviceOrientationEvent;
    if (!DOE) return;
    state.headingBound = true;
    window.addEventListener('deviceorientationabsolute', onOrient, true);
    window.addEventListener('deviceorientation', onOrient, true);
    // iOS 需要显式授权；桌面/安卓没有该接口，直接忽略
    if (typeof DOE.requestPermission === 'function') {
      try { DOE.requestPermission().catch(() => {}); } catch (e) {}
    }
  }

  function setMyPos(pos) {
    state.myPos = pos;
    state.lastPosAt = Date.now();
    const ll = gcj(pos.lat, pos.lng);
    if (!locMarker) {
      locMarker = L.marker(ll, {
        interactive: false, zIndexOffset: 1000,
        icon: L.divIcon({ className: '', html: '<div class="loc-dot"><span></span></div>', iconSize: [0, 0] })
      }).addTo(locLayer);
      locCircle = L.circle(ll, {
        radius: Math.max(pos.accuracy || 25, 15), color: '#2f6fb0', weight: 1,
        fillColor: '#2f6fb0', fillOpacity: 0.12, interactive: false
      }).addTo(locLayer);
      map.setView(ll, Math.max(map.getZoom(), 17));
    } else {
      locMarker.setLatLng(ll);
      locCircle.setLatLng(ll).setRadius(Math.max(pos.accuracy || 25, 15));
    }
    // 朝向箭头：优先用 GPS 航向，否则用两次定位的位移推算
    let heading = Number.isFinite(pos.heading) && !Number.isNaN(pos.heading) ? pos.heading : null;
    const prevFix = state.lastFix;
    if (prevFix && Engine.haversine(prevFix, pos) >= 8) {
      if (heading == null) heading = bearingDeg(prevFix, pos);
      state.lastFix = { lat: pos.lat, lng: pos.lng };
    } else if (!prevFix) {
      state.lastFix = { lat: pos.lat, lng: pos.lng };
    }
    if (heading != null) {
      state.gpsHeading = heading;
      state.gpsHeadingAt = Date.now();
    }
    applyLocHeading(null);

    const near = nearestNode(pos);
    const accText = pos.accuracy && pos.accuracy > 5
      ? `精度 ±${Math.round(pos.accuracy)} 米`
      : '定位精度良好';
    locStatus(`已定位 · ${accText} · 距「${near.node.name}」${Math.round(near.distance)} 米`);
    if (state.nav) {
      const p = projectOnRoute(pos);
      advance(p.along, p.lateral);
    }
    // 分享码要求“按当前位置出发”：首次定位成功后自动补起点并规划
    if (state.pendingLocateStart) {
      state.pendingLocateStart = false;
      applyCurrentLocationStart();
      if (state.end) runRoute();
    }
  }

  function startLocate(silent) {
    if (!navigator.geolocation) {
      if (!silent) toast('当前浏览器不支持定位');
      return;
    }
    if (state.watchId != null) return;
    locStatus('正在获取定位…');
    state.watchId = navigator.geolocation.watchPosition(
      p => setMyPos({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
      err => {
        locStatus('定位不可用', true);
        if (silent) return;
        toast(err.code === 1
          ? '定位权限被拒绝，请在浏览器地址栏允许后重试'
          : '定位失败，请到空旷处或开启手机定位');
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
    );
  }

  function currentLocationPlace() {
    if (!state.myPos) return null;
    const near = nearestNode(state.myPos);
    return {
      id: 'me', name: '当前位置', type: 'service',
      lat: state.myPos.lat, lng: state.myPos.lng, node: near.node.id
    };
  }

  function applyCurrentLocationStart() {
    const p = currentLocationPlace();
    if (!p) return false;
    state.start = p;
    $('#startInput').value = '当前位置';
    buildQuickDest();
    refreshMarkerState();
    return true;
  }

  /* 分享码 / 分享链接：终点已定，按扫码者当前位置作为起点规划 */
  function planFromCurrentLocation() {
    if (!state.end) return;
    if (applyCurrentLocationStart()) {
      runRoute();
      toast(`已按当前位置规划到${state.end.name}`);
      return;
    }
    state.pendingLocateStart = true;
    startLocate();
    toast(`正在获取定位，将按当前位置规划到${state.end.name}`);
  }

  function useMyLocationAsStart() {
    if (!applyCurrentLocationStart()) {
      startLocate();
      toast('正在获取定位，请稍候再点一次');
      return;
    }
    runRoute();
    toast('已用当前位置作为起点，开始导航时按实时定位出发');
  }

  /* ---------- 语音导航 ---------- */
  let lastSpoken = { text: '', at: 0 };

  function speak(text, opts = {}) {
    if (!state.voiceOn || !text || !('speechSynthesis' in window)) return;
    const now = Date.now();
    if (!opts.force && text === lastSpoken.text && now - lastSpoken.at < 6000) return;
    lastSpoken = { text, at: now };
    if (opts.cancel) speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'zh-CN';
    u.rate = 1;
    const voice = speechSynthesis.getVoices()
      .find(v => /^zh|Chinese|Xiaoxiao|Huihui|Yaoyao/i.test(v.lang + ' ' + v.name));
    if (voice) u.voice = voice;
    speechSynthesis.speak(u);
  }

  function bearingDeg(a, b) {
    const dx = (b.lng - a.lng) * Math.cos((a.lat + b.lat) / 2 * Math.PI / 180);
    const dy = b.lat - a.lat;
    return (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
  }

  function projectOnRoute(pos) {
    const nav = state.nav;
    let best = { along: 0, lateral: Infinity };
    const kLat = 111320, kLng = 111320 * Math.cos(pos.lat * Math.PI / 180);
    for (let i = 0; i < nav.pts.length - 1; i++) {
      const a = nav.pts[i], b = nav.pts[i + 1];
      const ax = (a.lng - pos.lng) * kLng, ay = (a.lat - pos.lat) * kLat;
      const bx = (b.lng - pos.lng) * kLng, by = (b.lat - pos.lat) * kLat;
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 ? -(ax * dx + ay * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const lateral = Math.hypot(ax + dx * t, ay + dy * t);
      if (lateral < best.lateral) {
        const seg = Engine.haversine(a, b);
        best = { along: nav.cum[i] + seg * t, lateral };
      }
    }
    return best;
  }

  function pointAt(along) {
    const nav = state.nav;
    for (let i = 1; i < nav.pts.length; i++) {
      if (along <= nav.cum[i] || i === nav.pts.length - 1) {
        const seg = nav.cum[i] - nav.cum[i - 1] || 1;
        const t = Math.max(0, Math.min(1, (along - nav.cum[i - 1]) / seg));
        const a = nav.pts[i - 1], b = nav.pts[i];
        return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
      }
    }
    return nav.pts[nav.pts.length - 1];
  }

  /* 转向图标：与高德一致，用动作图标而不是随航向旋转的箭头 */
  function turnGlyph(text) {
    if (!text) return '↑';
    if (/到达|终点/.test(text)) return '✓';
    if (/掉头|回转/.test(text)) return '↺';
    if (/左前方|稍向左/.test(text)) return '↖';
    if (/右前方|稍向右/.test(text)) return '↗';
    if (/左转|向左/.test(text)) return '↰';
    if (/右转|向右/.test(text)) return '↱';
    return '↑';
  }

  function updateHud() {
    const nav = state.nav;
    if (!nav) return;
    $('#navProgress').style.width = Math.min(100, nav.along / nav.total * 100).toFixed(1) + '%';
    if (nav.arrived) {
      $('#navMain').textContent = `已到达${state.end.name}`;
      $('#navSub').textContent = `全程 ${Math.round(nav.total)} 米`;
      $('#navRemain').textContent = '已到达';
      $('#navEta').textContent = '导航结束';
      $('#navArrow').textContent = '✓';
      return;
    }
    const txt = nav.idx < nav.instr.length ? nav.instr[nav.idx].text : `前往${state.end.name}`;
    $('#navMain').textContent = txt;
    const rem = nav.idx < nav.instr.length ? Math.max(0, nav.bounds[nav.idx] - nav.along) : 0;
    $('#navSub').textContent = rem > 0 ? `距下一路口 ${Math.round(rem)} 米` : '沿路线继续前行';

    // 剩余距离 / 时间 / 预计到达，按当前路段平均速度推算
    const left = Math.max(0, nav.total - nav.along);
    const speed = nav.r.minutes > 0 ? nav.r.meters / nav.r.minutes : 75;
    const mins = Math.max(0, Math.round(left / speed));
    const eta = new Date(Date.now() + mins * 60000);
    const hh = String(eta.getHours()).padStart(2, '0');
    const mm = String(eta.getMinutes()).padStart(2, '0');
    $('#navRemain').textContent =
      `剩余 ${left >= 1000 ? (left / 1000).toFixed(1) + ' 公里' : Math.round(left) + ' 米'} · 约 ${mins} 分钟`;
    $('#navEta').textContent = `${hh}:${mm} 到达`;
    $('#navArrow').textContent = turnGlyph(txt);
  }

  // 导航期间替代下边栏的信息条：起点 → 终点 · 方式 · 距离 · 用时
  function renderNavSummary() {
    const r = state.route;
    if (!r || !state.end) return;
    const from = state.start ? state.start.name : '起点';
    const dist = r.meters >= 1000
      ? (r.meters / 1000).toFixed(1) + ' 公里'
      : Math.round(r.meters) + ' 米';
    const mins = Math.max(1, Math.round(r.minutes));
    $('#navSummaryText').textContent =
      `${from} → ${state.end.name} · ${MODE_CN[state.mode] || ''} ${dist} · 约 ${mins} 分钟`;
  }

  /* 已走路段：实时把走过的部分画成灰色，剩余路线保持高亮，接近高德的导航观感 */
  let traveledLine = null, traveledAt = -1;

  function updateTraveled(force) {
    const nav = state.nav;
    if (!nav || !traveledLine) return;
    if (!force && nav.along - traveledAt < 12) return;
    traveledAt = nav.along;
    const ll = [];
    for (let i = 0; i < nav.pts.length; i++) {
      if (nav.cum[i] <= nav.along) {
        ll.push(gcj(nav.pts[i].lat, nav.pts[i].lng));
      } else {
        const p = pointAt(nav.along);
        ll.push(gcj(p.lat, p.lng));
        break;
      }
    }
    traveledLine.setLatLngs(ll.length > 1 ? ll : []);
  }

  function advance(along, lateral) {
    const nav = state.nav;
    if (!nav) return;
    nav.along = Math.max(0, Math.min(along, nav.total));

    if (lateral != null) {
      // 连续 3 次偏离超过 60 米才重算，避免 GPS 抖动导致来回规划
      if (lateral > 60) offCount++;
      else offCount = 0;
      if (offCount >= 3 && state.myPos && !state.simTimer && Date.now() - lastReroute > 30000) {
        rerouteFromPosition();
        return;
      }
      if (lateral > 90 && nav.along > 30 && Date.now() - nav.offAt > 20000) {
        nav.offAt = Date.now();
        speak('你已偏离路线，请回到绿色路线上', { cancel: true });
      }
    }

    nav.gates.forEach((g, i) => {
      const d = g.at - nav.along;
      if (!nav.gateDone[i] && d <= 55 && d > -25) {
        nav.gateDone[i] = true;
        speak(`前方${g.kind === 'tunnel' ? '地下通道' : g.name}，${g.student === false ? '学生不可通行，请注意绕行' : g.card ? '请刷校园卡' : '注意开放时间'}`, { cancel: true });
      }
    });

    while (nav.idx < nav.instr.length && nav.along >= nav.bounds[nav.idx]) nav.idx++;

    const rem = nav.idx < nav.instr.length ? nav.bounds[nav.idx] - nav.along : 0;
    if (nav.idx + 1 < nav.instr.length) {
      // 提前 80 米预告，25 米内再提醒一次「即将…」
      if (rem <= 80 && nav.nearIdx !== nav.idx) {
        nav.nearIdx = nav.idx;
        const m = Math.max(10, Math.round(rem / 10) * 10);
        speak(`前方 ${m} 米${nav.instr[nav.idx + 1].text}`);
      }
      if (rem <= 25 && nav.preIdx !== nav.idx) {
        nav.preIdx = nav.idx;
        speak(`即将${nav.instr[nav.idx + 1].text}`, { cancel: true });
      }
    }

    if (!nav.arrived && nav.along >= nav.total - 12) {
      nav.arrived = true;
      speak(`已到达${state.end.name}`, { cancel: true });
      if (navigator.vibrate) navigator.vibrate([140, 70, 140]);
      keepAwake(false);
      keepAliveAudio(false);
      stopNavHeartbeat();
    }
    updateHud();
    updateTraveled();
    // 车头朝上：把前方路线转到屏幕正上方
    updateMapBearing(bearingDeg(pointAt(nav.along), pointAt(Math.min(nav.along + 18, nav.total))));
    // 朝向优先级：手机罗盘 → 近期 GPS 航向 → 前方路线方向
    applyLocHeading(bearingDeg(pointAt(nav.along), pointAt(Math.min(nav.along + 12, nav.total))));
    if (state.follow) {
      const c = followPoint();
      if (c) navPan(gcj(c.lat, c.lng));
    }
  }

  /* ---------- 屏幕常亮 + 偏航重算 ---------- */
  let offCount = 0, lastReroute = 0, wakeLock = null;

  async function keepAwake(on) {
    if (!('wakeLock' in navigator)) return;
    try {
      if (on) {
        if (wakeLock) return;
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      } else if (wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch (e) { /* 部分浏览器不支持，忽略 */ }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.nav) {
      keepAwake(true);
      if (keepAliveCtx && keepAliveCtx.state === 'suspended') keepAliveCtx.resume();
    }
  });

  /* ---------- 移动端后台保活：静音音频 + 定位心跳 ---------- */
  let keepAliveCtx = null, keepAliveOsc = null, navHeartbeat = null;

  function keepAliveAudio(on) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (on) {
        if (!AC) return;
        if (!keepAliveCtx) {
          keepAliveCtx = new AC();
          keepAliveOsc = keepAliveCtx.createOscillator();
          const gain = keepAliveCtx.createGain();
          gain.gain.value = 0.0001;   // 近似静音，只用来维持音频会话，降低后台被挂起的概率
          keepAliveOsc.connect(gain);
          gain.connect(keepAliveCtx.destination);
          keepAliveOsc.start();
        }
        if (keepAliveCtx.state === 'suspended') keepAliveCtx.resume();
      } else if (keepAliveCtx) {
        try { keepAliveOsc.stop(); } catch (e) { /* 已停止 */ }
        keepAliveCtx.close();
        keepAliveCtx = null;
        keepAliveOsc = null;
      }
    } catch (e) { /* 不支持时仅依赖 Wake Lock */ }
  }

  function startNavHeartbeat() {
    stopNavHeartbeat();
    navHeartbeat = setInterval(() => {
      if (!state.nav || !navigator.geolocation) return;
      if (state.lastPosAt && Date.now() - state.lastPosAt < 25000) return;
      navigator.geolocation.getCurrentPosition(
        p => setMyPos({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
        () => {},
        { enableHighAccuracy: true, maximumAge: 0, timeout: 12000 }
      );
      if (state.watchId == null) startLocate(true);
    }, 20000);
  }

  function stopNavHeartbeat() {
    if (navHeartbeat) clearInterval(navHeartbeat);
    navHeartbeat = null;
  }

  async function rerouteFromPosition() {
    if (!state.myPos || !state.end) return;
    lastReroute = Date.now();
    offCount = 0;
    const near = nearestNode(state.myPos);
    state.start = {
      id: 'me', name: '当前位置', type: 'service',
      lat: state.myPos.lat, lng: state.myPos.lng, node: near.node.id
    };
    $('#startInput').value = '当前位置';
    buildQuickDest();
    refreshMarkerState();
    speak('已偏离路线，正在按当前位置重新规划', { cancel: true });
    await runRoute({ fit: false });
    if (state.route && state.route.ok) startNav(true);
  }

  /* 导航视角参考高德：固定导航缩放级，当前位置放在屏幕偏下，前方留出更多视野 */
  const NAV_ZOOM = 17;

  // 车头朝上：把前方路线方向转到屏幕正北，过渡平滑
  function updateMapBearing(target, instant) {
    if (!map || typeof map.setBearing !== 'function') return;
    const from = state.mapBearing || 0;
    let delta = ((target - from + 540) % 360) - 180;
    const next = instant ? ((target % 360) + 360) % 360 : (from + delta * 0.35 + 360) % 360;
    state.mapBearing = next;
    map.setBearing((360 - next) % 360);
  }

  function followPoint() {
    const nav = state.nav;
    if (!nav) return null;
    // 模拟导航跟随模拟位置，真实导航跟随实时定位
    return (state.simTimer || !state.myPos) ? pointAt(nav.along) : state.myPos;
  }

  // 把定位点放到视口下方约 65% 处，返回对应的地图中心
  function navCenter(latlng, zoom) {
    const p = map.project(L.latLng(latlng[0], latlng[1]), zoom);
    const dy = Math.round(map.getSize().y * 0.15);
    // 屏幕下方在旋转后的地图里对应 bearing+180 方向
    const b = (state.mapBearing || 0) * Math.PI / 180;
    return map.unproject(p.add([Math.sin(b) * dy, -Math.cos(b) * dy]), zoom);
  }

  let panRaf = 0, panTarget = null;

  function cancelPan() {
    if (panRaf) cancelAnimationFrame(panRaf);
    panRaf = 0;
    panTarget = null;
  }

  // 开始导航 / 继续导航：恢复到固定导航级与偏下视角
  function navFocus(latlng, animate) {
    cancelPan();
    const center = navCenter(latlng, NAV_ZOOM);
    map.setView(center, NAV_ZOOM, animate ? { animate: true, duration: 0.4 } : undefined);
  }

  // 导航途中持续跟随：逐帧缓动到目标中心，像高德一样平滑，而不是每次定位硬跳
  function navPan(latlng) {
    panTarget = navCenter(latlng, map.getZoom());
    if (panRaf) return;
    const step = () => {
      if (!panTarget || !state.follow || !state.nav) { panRaf = 0; return; }
      const zoom = map.getZoom();
      const cp = map.project(map.getCenter(), zoom);
      const tp = map.project(panTarget, zoom);
      const dx = tp.x - cp.x, dy = tp.y - cp.y;
      if (Math.abs(dx) < 0.6 && Math.abs(dy) < 0.6) { panRaf = 0; return; }
      map.panTo(map.unproject([cp.x + dx * 0.22, cp.y + dy * 0.22], zoom), { animate: false });
      panRaf = requestAnimationFrame(step);
    };
    panRaf = requestAnimationFrame(step);
  }

  /* 导航跟随：开始导航时吸附起点并持续跟随定位；拖动地图后暂停，可点「继续导航」恢复 */
  function setFollow(on) {
    state.follow = !!on;
    if (!state.follow) cancelPan();
    if (state.follow && state.nav) {
      const c = followPoint();
      if (c) navFocus(gcj(c.lat, c.lng), true);   // 恢复同一导航视角
    }
    if (!state.follow) cancelPan();
    const btn = $('#navFollow');
    if (btn) btn.hidden = !(state.nav && !state.follow);
  }

  map.on('dragstart', () => {
    if (state.nav && state.follow) setFollow(false);
  });

  async function startNav(resume) {
    if (state.nav) { stopNav(); return; }
    if (!state.route || !state.route.ok) { toast('请先规划好路线'); return; }
    if (!state.route.geometry) { toast('当前路线缺少路径数据'); return; }
    if (state.navPending) return;

    // 起点为「当前位置」时，出发前按最新定位重新规划
    if (!resume && state.start && state.start.id === 'me' && state.myPos) {
      const moved = Engine.haversine(state.start, state.myPos);
      state.start = {
        id: 'me', name: '当前位置', type: 'service',
        lat: state.myPos.lat, lng: state.myPos.lng, node: state.start.node
      };
      $('#startInput').value = '当前位置';
      if (moved > 25) {
        state.navPending = true;
        await runRoute({ fit: false });
        state.navPending = false;
        if (!state.route || !state.route.ok) { toast('按当前位置重新规划失败，请稍后再试'); return; }
      }
    }

    const r = state.route;
    const pts = r.geometry.slice();
    const cum = polyCum(pts);
    const instr = r.steps.filter(s => s.dist > 0);
    const bounds = [];
    instr.reduce((acc, s) => { bounds.push(acc + s.dist); return acc + s.dist; }, 0);
    const gates = r.gates.map(g => ({ ...g, at: g.along != null ? g.along : 0 }));

    state.nav = {
      r, pts, cum, instr, bounds, gates,
      idx: 0, preIdx: -1, nearIdx: -1, gateDone: {}, along: 0,
      total: cum[cum.length - 1], arrived: false, offAt: 0
    };
    offCount = 0;
    $('#navHud').hidden = false;
    // 导航期间完全收起下边栏，改为底部「起点 → 终点」提示，结束导航后展开
    document.body.classList.remove('sheet-min');
    document.body.classList.add('nav-on');
    renderNavSummary();
    $('#navSummary').hidden = false;
    updateHud();
    keepAwake(true);
    keepAliveAudio(true);
    startNavHeartbeat();

    // 吸附到起点（起点为「当前位置」时用实时定位），固定导航缩放级并偏下视角，开启持续跟随
    state.follow = true;
    if ($('#navFollow')) $('#navFollow').hidden = true;
    const c0 = (state.start && state.start.id === 'me' && state.myPos) ? state.myPos : pts[0];
    updateMapBearing(bearingDeg(pts[0], pointAt(Math.min(18, state.nav.total))), true);
    if (typeof map.stop === 'function') map.stop();   // 取消路线 fitBounds 动画，确保吸附生效
    navFocus(gcj(c0.lat, c0.lng), false);             // 立即吸附到起点，不做补间

    // 已走路段图层（灰色覆盖）
    if (traveledLine) { map.removeLayer(traveledLine); traveledLine = null; }
    traveledLine = L.polyline([], {
      pane: 'routePane', color: '#96a69c', weight: 8, opacity: 0.95,
      lineCap: 'round', lineJoin: 'round', interactive: false
    }).addTo(map);
    traveledAt = -1;
    updateTraveled(true);

    if (!resume && window.innerWidth <= 900) {
      toast('已开启后台保活：切到后台也能继续播报，尽量别关闭页面');
    }

    if (resume) {
      speak('已按当前位置重新规划，继续导航', { cancel: true });
      setTimeout(() => {
        if (state.nav && instr[0]) speak(instr[0].text);
      }, 1800);
    } else {
      speak(`开始导航，从${state.start.name}到${state.end.name}，全程${Math.round(r.meters)}米，约${Math.round(r.minutes)}分钟`);
      setTimeout(() => {
        if (!state.nav) return;
        if (gates.length) {
          speak(`途经${gates.length}处门禁，其中${gates.filter(g => g.card).length}处需要刷校园卡`);
        }
        if (instr[0]) speak(instr[0].text);
      }, 2200);
    }

    if (state.myPos) {
      const p = projectOnRoute(state.myPos);
      advance(p.along, p.lateral);
    } else {
      startLocate(true);
      toast('未获取定位，可点「模拟」预览语音导航');
    }
  }

  function stopNav(silent) {
    if (state.simTimer) { clearInterval(state.simTimer); state.simTimer = null; }
    if (window.speechSynthesis) speechSynthesis.cancel();
    keepAwake(false);
    keepAliveAudio(false);
    stopNavHeartbeat();
    offCount = 0;
    if (!state.nav) return;
    state.nav = null;
    state.follow = false;
    cancelPan();
    if (traveledLine) { map.removeLayer(traveledLine); traveledLine = null; traveledAt = -1; }
    document.body.classList.remove('nav-on');
    if ($('#navSummary')) $('#navSummary').hidden = true;
    updateMapBearing(0, true);   // 结束导航恢复正北朝上
    $('#navHud').hidden = true;
    if ($('#navFollow')) $('#navFollow').hidden = true;
    if (!silent) speak('已结束导航', { cancel: true });
  }

  function toggleSim() {
    const nav = state.nav;
    if (!nav) return;
    if (state.simTimer) {
      clearInterval(state.simTimer);
      state.simTimer = null;
      $('#navSim').classList.remove('on');
      return;
    }
    $('#navSim').classList.add('on');
    state.simTimer = setInterval(() => {
      if (!state.nav) { clearInterval(state.simTimer); state.simTimer = null; return; }
      advance(Math.min(state.nav.total, state.nav.along + 25), 0);
      if (state.nav.along >= state.nav.total) {
        clearInterval(state.simTimer);
        state.simTimer = null;
        $('#navSim').classList.remove('on');
      }
    }, 420);
  }

  /* ---------- 路线（真实步行路网：FOSSGIS / OpenStreetMap） ---------- */
  const ROUTE_BASE = 'http://routing.openstreetmap.de/routed-foot/route/v1/foot/';
  let routeGroup = L.layerGroup().addTo(map);
  let routeSeq = 0;

  const MOD_CN = {
    left: '左转', right: '右转', 'slight left': '稍向左转', 'slight right': '稍向右转',
    sharpleft: '急左转', sharpright: '急右转', sharp: '急转', straight: '直行', uturn: '掉头'
  };

  function polyCum(pts) {
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Engine.haversine(pts[i - 1], pts[i]));
    return cum;
  }

  function nearestOnPolyline(pts, cum, pos) {
    let best = { along: 0, lateral: Infinity };
    const kLat = 111320, kLng = 111320 * Math.cos(pos.lat * Math.PI / 180);
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      const ax = (a.lng - pos.lng) * kLng, ay = (a.lat - pos.lat) * kLat;
      const bx = (b.lng - pos.lng) * kLng, by = (b.lat - pos.lat) * kLat;
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      let t = len2 ? -(ax * dx + ay * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const lateral = Math.hypot(ax + dx * t, ay + dy * t);
      if (lateral < best.lateral) best = { along: cum[i] + (cum[i + 1] - cum[i]) * t, lateral };
    }
    return best;
  }

  function offCampusMeters(pts) {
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

  const LOCAL_ROADS = EDGES
    .filter(([, , , o = {}]) => !o.off)
    .map(([a, b, road]) => ({ road, a: NODES[a], b: NODES[b] }));

  function localRoadName(loc) {
    if (!loc) return '';
    const p = { lat: loc.lat, lng: loc.lon != null ? loc.lon : loc.lng };
    let best = '', bestD = Infinity;
    LOCAL_ROADS.forEach(r => {
      const d = Math.min(Engine.haversine(p, r.a), Engine.haversine(p, r.b));
      if (d < bestD) { bestD = d; best = r.road; }
    });
    return bestD < 50 ? best : '';
  }

  function headOf(s) {
    const m = s.maneuver;
    if (m.type === 'roundabout' || m.type === 'rotary') return '进入环岛';
    let head = MOD_CN[m.modifier] || '';
    if (m.type === 'fork') return head || '走岔路';
    return head || '继续直行';
  }

  function buildSteps(r0, endPlace) {
    const list = [];
    r0.legs[0].steps.forEach(s => {
      if (s.maneuver.type === 'depart' || s.maneuver.type === 'arrive') return;
      if (!s.distance) return;
      list.push({
        head: headOf(s),
        name: s.name || s.ref || localRoadName(s.maneuver.location),
        dist: Math.round(s.distance)
      });
    });
    // 合并过短的指令，避免"右转 3 米"刷屏
    for (let i = 0; i < list.length; i++) {
      if (list[i].dist >= 12) continue;
      const j = i + 1 < list.length ? i + 1 : i - 1;
      if (j >= 0 && j < list.length && j !== i) {
        list[j].dist += list[i].dist;
        list.splice(i, 1);
        i--;
      }
    }
    return list.map(s => ({
      text: `${s.head}${s.name ? '，沿' + s.name : ''}走 ${s.dist} 米`,
      dist: s.dist, notes: []
    }));
  }

  async function fetchRemoteRoute(a, b) {
    const url = `${ROUTE_BASE}${a.lng},${a.lat};${b.lng},${b.lat}?overview=full&geometries=geojson&steps=true&alternatives=false`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (data.code !== 'Ok' || !data.routes || !data.routes.length) throw new Error('no route');
      return data.routes[0];
    } finally {
      clearTimeout(timer);
    }
  }

  /* 沿路径识别门禁：60 米内经过的门自动列入，并推算到达时间 */
  function detectGates(geom, cum, total, departMin) {
    const gates = [];
    PLACES.filter(p => p.gate).forEach(p => {
      const near = nearestOnPolyline(geom, cum, p);
      if (near.lateral > 60) return;
      if (near.along < 20 || near.along > total - 20) return;
      const arrival = departMin + near.along / MAP.walkSpeed;
      gates.push({
        nodeId: p.id, along: near.along,
        name: p.full || p.name,
        kind: p.gate.tunnel ? 'tunnel' : 'gate',
        from: p.gate.from, to: p.gate.to,
        card: !!p.gate.card, student: p.gate.student !== false, note: p.gate.note || '',
        arrival: Engine.fmtMin(arrival),
        closed: !Engine.inWindow(((arrival % 1440) + 1440) % 1440, p.gate.from, p.gate.to)
      });
    });
    gates.sort((a, b) => a.along - b.along);

    // 横穿八一路：靠近地下通道按门禁提示，否则给出安全提醒
    let crossingWarn = null;
    const usedTunnel = gates.some(g => g.kind === 'tunnel');
    for (let i = 1; i < geom.length && !usedTunnel; i++) {
      const a = geom[i - 1], b = geom[i];
      const crossed = (a.lat < 30.5338 && b.lat > 30.5338) || (a.lat > 30.5338 && b.lat < 30.5338);
      if (!crossed) continue;
      const t = (30.5338 - a.lat) / ((b.lat - a.lat) || 1e-9);
      const lng = a.lng + (b.lng - a.lng) * t;
      if (lng < 114.348 || lng > 114.369) continue;
      const along = cum[i - 1] + (cum[i] - cum[i - 1]) * t;
      const tunnel = PLACES.find(p => p.id === 'tun');
      if (Engine.haversine({ lat: 30.5338, lng }, tunnel) < 120) {
        if (!gates.some(g => g.nodeId === 'tun')) {
          const arrival = departMin + along / MAP.walkSpeed;
          gates.push({
            nodeId: 'tun', along, name: '地下通道（八一路）', kind: 'tunnel',
            from: '06:00', to: '23:00', card: true, student: !tunnel.gate || tunnel.gate.student !== false, note: '横穿八一路请走地下通道并刷校园卡',
            arrival: Engine.fmtMin(arrival),
            closed: !Engine.inWindow(((arrival % 1440) + 1440) % 1440, '06:00', '23:00')
          });
          gates.sort((x, y) => x.along - y.along);
        }
      } else {
        const crossPt = { lat: 30.5338, lng };
        const nearGate = PLACES.some(p => p.gate && Engine.haversine(crossPt, p) < 80);
        if (!nearGate) {
          const arrival = departMin + along / MAP.walkSpeed;
          crossingWarn = { level: 'warn', text: `约 ${Engine.fmtMin(arrival)} 地面横穿八一路，注意来车，建议改走地下通道` };
        }
      }
      break;
    }
    return { gates, crossingWarn };
  }

  function buildRemoteResult(r0, startPlace, endPlace, departMin) {
    const geom = r0.geometry.coordinates.map(([lng, lat]) => ({ lat, lng }));
    const cum = polyCum(geom);
    const total = cum[cum.length - 1];
    const meters = r0.distance;
    const minutes = Math.max(1, r0.duration / 60);

    const { gates, crossingWarn } = detectGates(geom, cum, total, departMin);

    const steps = [{ text: `从${startPlace.name}出发`, dist: 0, notes: [] }]
      .concat(buildSteps(r0, endPlace))
      .concat([{ text: `到达${endPlace.name}`, dist: 0, notes: [] }]);

    const offMeters = offCampusMeters(geom);
    const warnings = [];
    if (offMeters > 30) {
      warnings.push({ level: offMeters > 300 ? 'danger' : 'warn', text: `路线有约 ${Math.round(offMeters)} 米在校外道路，注意来车` });
    }
    gates.filter(g => g.closed).forEach(g => {
      warnings.push({ level: 'danger', text: `${g.name} 此时已关闭（${g.from}–${g.to}）` });
    });
    gates.filter(g => g.student === false).forEach(g => {
      warnings.push({ level: 'danger', text: `${g.name} 已由开发者设置为学生禁行，请绕行` });
    });
    if (crossingWarn) warnings.push(crossingWarn);
    const rule = Engine.placeRule(endPlace);
    if (rule && rule.close) {
      const arrival = departMin + minutes;
      if ((((arrival % 1440) + 1440) % 1440) > Engine.toMin(rule.close)) {
        warnings.push({ level: 'danger', text: `${endPlace.name} ${rule.close} 关闭，到达时可能进不去` });
      }
    }
    if (rule && rule.card) warnings.push({ level: 'info', text: `进入${endPlace.name}需刷校园卡` });

    return {
      ok: true, source: 'online', meters, minutes,
      offMeters, gates, steps, geometry: geom, warnings
    };
  }

  /* ---------- 高德路线：Key 由开发者在 dev.html 填入，写入 assets/amapkey.json ---------- */
  /* 步行走 walking、骑行走 bicycling，取不到再退回 walking；Key 由本机服务统一读取 */
  async function fetchAmapPath(a, b, mode) {
    if (activeClosures.length) return null;   // 高德无法感知自定义封路，统一改走可避让的校内路网
    if (!AmapApi.available()) await AmapApi.check();   // 开发者刚保存 Key 时，下次规划立即生效
    if (!AmapApi.available()) return null;
    if (mode === 'bike') {
      const bike = await AmapApi.bicycling(a, b);
      if (bike) return bike;
    }
    return AmapApi.walking(a, b);
  }

  function buildAmapResult(path, startPlace, endPlace, departMin, mode) {
    const geom = path.geometry;
    if (!geom || geom.length < 2) return null;

    const steps = [{ text: `从${startPlace.name}出发`, dist: 0, notes: [] }];
    (path.steps || []).forEach(s => {
      if (/到达|抵达/.test(s.text)) return;   // 高德末段自带「到达」，统一用下面的收尾指令
      const text = mode === 'bike' ? s.text.replace(/步行/g, '骑行') : s.text;
      steps.push({ text, dist: s.dist, notes: [] });
    });
    steps.push({ text: `到达${endPlace.name}`, dist: 0, notes: [] });

    const cum = polyCum(geom);
    const total = cum[cum.length - 1];
    const meters = path.meters || total;
    const minutes = mode === 'bike'
      ? (path.kind === 'bicycling' && path.minutes ? Math.max(1, path.minutes) : Math.max(1, meters / BIKE_SPEED))
      : (path.minutes ? Math.max(1, path.minutes) : meters / MAP.walkSpeed);

    const { gates, crossingWarn } = detectGates(geom, cum, total, departMin);
    const offMeters = offCampusMeters(geom);
    const warnings = [];
    if (offMeters > 30) {
      warnings.push({
        level: offMeters > 300 ? 'danger' : 'warn',
        text: `路线有约 ${Math.round(offMeters)} 米在校外道路，注意来车`
      });
    }
    gates.filter(g => g.closed).forEach(g => {
      warnings.push({ level: 'danger', text: `${g.name} 此时已关闭（${g.from}–${g.to}），无法通行` });
    });
    gates.filter(g => g.student === false).forEach(g => {
      warnings.push({ level: 'danger', text: `${g.name} 已由开发者设置为学生禁行，请绕行` });
    });
    if (crossingWarn && !gates.some(g => g.kind === 'tunnel')) warnings.push(crossingWarn);
    const rule = Engine.placeRule(endPlace);
    if (rule && rule.close) {
      const arrival = departMin + minutes;
      if ((((arrival % 1440) + 1440) % 1440) > Engine.toMin(rule.close)) {
        warnings.push({ level: 'danger', text: `${endPlace.name} ${rule.close} 关闭，到达时可能进不去` });
      }
    }
    if (rule && rule.card) warnings.push({ level: 'info', text: `进入${endPlace.name}需刷校园卡` });

    return {
      ok: true, source: mode === 'bike' ? 'bike' : 'amap', meters, minutes,
      offMeters, gates, steps, geometry: geom, warnings
    };
  }

  const BIKE_SPEED = 233;   // 14 km/h，米/分

  /* 严格沿校内白色小路（OSM 路网）规划 */
  function buildPathNetResult(startPlace, endPlace, departMin, accessible, strict, speed = MAP.walkSpeed) {
    const pr = PathNet.route(startPlace, endPlace, {
      avoidSteps: accessible,
      avoidOff: strict !== false,
      blockedGates: PLACES.filter(p => p.gate && p.gate.student === false),
      closures: activeClosures
    });
    if (!pr || !pr.ok) return pr || { ok: false, reason: '小路网规划失败' };

    const geom = pr.geometry;
    const cum = polyCum(geom);
    const total = cum[cum.length - 1];
    const { gates, crossingWarn } = detectGates(geom, cum, total, departMin);

    // 路线经过地下通道时补一条门禁提示
    if (pr.chain && !gates.some(g => g.kind === 'tunnel')) {
      const ti = pr.chain.findIndex(c => c.nb.tunnel);
      if (ti >= 0) {
        const arrival = departMin + cum[ti] / MAP.walkSpeed;
        const tun = Engine.placeById('tun');
        gates.push({
          nodeId: 'tun', along: cum[ti], name: (tun && tun.full) || '地下通道',
          kind: 'tunnel', from: '06:00', to: '23:00', card: true,
          student: !tun || !tun.gate || tun.gate.student !== false,
          note: '横穿八一路经此通道，需刷校园卡',
          arrival: Engine.fmtMin(arrival),
          closed: !Engine.inWindow(((arrival % 1440) + 1440) % 1440, '06:00', '23:00')
        });
        gates.sort((a, b) => a.along - b.along);
      }
    }

    const warnings = [];
    const offMeters = offCampusMeters(geom);
    if (offMeters > 30) {
      warnings.push({
        level: offMeters > 300 ? 'danger' : 'warn',
        text: `本路线有约 ${Math.round(offMeters)} 米在校外道路，注意来车`
      });
    }
    gates.filter(g => g.closed).forEach(g => {
      warnings.push({ level: 'danger', text: `${g.name} 此时已关闭（${g.from}–${g.to}），无法通行` });
    });
    gates.filter(g => g.student === false).forEach(g => {
      warnings.push({ level: 'danger', text: `${g.name} 已由开发者设置为学生禁行，请绕行` });
    });
    if (crossingWarn && !gates.some(g => g.kind === 'tunnel')) warnings.push(crossingWarn);
    if (accessible) {
      warnings.push({ level: 'info', text: '已优先避开台阶路段' });
    }

    const minutes = pr.meters / speed;
    const rule = Engine.placeRule(endPlace);
    if (rule && rule.close) {
      const arrival = departMin + minutes;
      if ((((arrival % 1440) + 1440) % 1440) > Engine.toMin(rule.close)) {
        warnings.push({ level: 'danger', text: `${endPlace.name} ${rule.close} 关闭，到达时可能进不去` });
      }
    }
    if (rule && rule.card) warnings.push({ level: 'info', text: `进入${endPlace.name}需刷校园卡` });

    const steps = speed === MAP.walkSpeed
      ? pr.steps
      : pr.steps.map(s => ({ ...s, text: s.text.replace(/走 /g, '骑行 ') }));
    if (speed !== MAP.walkSpeed && pr.chain && pr.chain.some(c => c.nb.hw === 'steps')) {
      warnings.push({ level: 'warn', text: '路线含台阶路段，骑车请下车推行' });
    }

    return {
      ok: true, source: speed === MAP.walkSpeed ? 'campus' : 'bike', meters: pr.meters, minutes,
      offMeters, gates, steps, geometry: geom, warnings
    };
  }

  function localResult(opts) {
    const r = Engine.route(state.start, state.end, opts);
    if (!r.ok) return r;
    r.geometry = r.path.map(id => ({ lat: NODES[id].lat, lng: NODES[id].lng }));
    const cum = polyCum(r.geometry);
    r.gates.forEach(g => {
      const near = nearestOnPolyline(r.geometry, cum, Engine.placeById(g.nodeId) || { lat: 0, lng: 0 });
      g.along = near.lateral < 80 ? near.along : 0;
    });
    r.source = 'offline';
    r.warnings = (r.warnings || []).concat([
      { level: 'warn', text: '在线路网不可用，当前为离线示意路线，仅供方向参考' }
    ]);
    return r;
  }

  // 放大后路线的像素宽度按级递减；步行虚线不描边，单独减一档
  let routeLayers = [];
  function applyRouteWeights() {
    if (!routeLayers.length) return;
    const z = map.getZoom();
    const casingW = z >= 19 ? 7 : z >= 17 ? 9 : 11;
    const lineW = z >= 19 ? 4 : z >= 17 ? 5 : 6;
    const dashW = z >= 19 ? 3 : 4;
    routeLayers.forEach(o => {
      if (o.casing) o.casing.setStyle({ weight: casingW });
      if (o.line) o.line.setStyle({ weight: o.dash ? dashW : lineW });
    });
  }
  // 放大看楼栋细节时，学部虚线框与大字标注会干扰视线，淡出处理
  function applyZoomDetail() {
    const z = map.getZoom();
    map.getPane('zonePane').style.opacity = z >= 18 ? '0.22' : '1';
    const box = map.getContainer();
    box.classList.toggle('zoom-deep', z >= 18);
    // 缩到全图时只留主要地点的名字，避免 41 个标签挤成一团
    box.classList.toggle('zoom-far', z < 15);
  }

  map.on('zoomend', applyRouteWeights);
  map.on('zoomend', applyZoomDetail);

  function drawRoute(r, fit = true) {
    routeGroup.clearLayers();
    routeLayers = [];
    if (!r || !r.ok || !r.geometry) return;
    const pts = r.geometry.map(p => gcj(p.lat, p.lng));
    const baseColor = { walk: '#1a6ee0', bike: '#2f8f5b', bus: '#d9534f' }[state.mode] || '#1a6ee0';

    if (r.parts && r.parts.length) {
      // 巴士方案：步行段虚线深灰，乘车段实线彩色，一眼分开
      r.parts.forEach(part => {
        const gp = part.geometry.map(p => gcj(p.lat, p.lng));
        if (gp.length < 2) return;
        if (part.kind === 'bus') {
          const casing = L.polyline(gp, {
            pane: 'routePane', color: '#fff', opacity: 0.95, interactive: false, lineJoin: 'round'
          }).addTo(routeGroup);
          const line = L.polyline(gp, {
            pane: 'routePane', color: part.color || baseColor, opacity: 0.95,
            interactive: false, lineJoin: 'round', lineCap: 'round'
          }).addTo(routeGroup);
          routeLayers.push({ casing, line });
        } else {
          const line = L.polyline(gp, {
            pane: 'routePane', color: '#33463b', weight: 4, opacity: 0.9,
            dashArray: '6 7', interactive: false, lineCap: 'round'
          }).addTo(routeGroup);
          routeLayers.push({ line, dash: true });
        }
      });
    } else {
      const casing = L.polyline(pts, {
        pane: 'routePane', color: '#fff', opacity: 0.95, interactive: false
      }).addTo(routeGroup);
      const line = L.polyline(pts, {
        pane: 'routePane', color: baseColor, opacity: 0.95,
        interactive: false, lineJoin: 'round', lineCap: 'round'
      }).addTo(routeGroup);
      routeLayers.push({ casing, line });
    }
    applyRouteWeights();

    // 巴士上下车点单独标注，方便判断哪段是乘车
    if (r.bus && r.bus.boardPoint && r.bus.alightPoint) {
      [[r.bus.boardPoint, '上', '#d9534f'], [r.bus.alightPoint, '下', '#e58a9b']].forEach(([pt, txt, bg]) => {
        L.marker(gcj(pt.lat, pt.lng), {
          interactive: false, zIndexOffset: 600,
          icon: L.divIcon({
            className: '',
            html: `<div class="bus-tag" style="background:${bg}">${txt}</div>`,
            iconSize: [20, 20], iconAnchor: [10, 10]
          })
        }).addTo(routeGroup);
      });
    }

    const ends = [[pts[0], 'route-dot start', '起'], [pts[pts.length - 1], 'route-dot end', '终']];
    ends.forEach(([ll, cls, txt]) => {
      L.marker(ll, {
        interactive: false, zIndexOffset: 500,
        icon: L.divIcon({ className: '', html: `<div class="${cls}">${txt}</div>`, iconSize: [22, 22], iconAnchor: [11, 11] })
      }).addTo(routeGroup);
    });

    if (fit) map.fitBounds(L.latLngBounds(pts).pad(0.2), { animate: true });
  }

  /* ---------- 侧栏 ---------- */
  function buildQuickDest() {
    const row = $('#quickDest');
    row.innerHTML = '';
    const list = [];
    if (state.start) {
      const near = PLACES.filter(p => p.type === 'canteen')
        .sort((a, b) => Engine.haversine(state.start, a) - Engine.haversine(state.start, b))[0];
      list.push({ label: '最近的食堂', place: near });
      list.push({ label: '图书馆', place: Engine.findPlace('图书馆') });
      list.push({ label: '第一教学楼', place: Engine.findPlace('第一教学楼') });
      list.push({ label: '校医院', place: Engine.findPlace('校医院') });
      list.push({ label: '九一二操场', place: Engine.findPlace('九一二操场') });
    } else {
      ['正门', '图书馆', '梅园宿舍', '桂园食堂'].forEach(n => {
        const p = Engine.findPlace(n);
        if (p) list.push({ label: p.name, place: p });
      });
    }
    list.forEach(item => {
      if (!item.place) return;
      const b = document.createElement('button');
      b.className = 'quick-chip';
      b.textContent = item.label;
      b.onclick = () => { setEnd(item.place); runRoute(); };
      row.appendChild(b);
    });
  }

  function setEnd(place) {
    state.end = place;
    $('#endInput').value = place ? place.name : '';
    refreshMarkerState();
  }

  function renderResult(r) {
    const card = $('#resultCard');
    if (!r || !r.ok) { card.hidden = true; return; }
    card.hidden = false;
    $('#resultDest').textContent = `${state.start.name} → ${state.end.name}`;
    const dist = Math.round(r.meters);
    $('#resultMeta').textContent =
      `${dist < 1000 ? dist + ' 米' : (dist / 1000).toFixed(1) + ' 公里'} · 约 ${Engine.fmtMin(state.departMin + r.minutes)} 到达 · ${r.gates.length} 道门禁`;
    $('#resultTime').innerHTML = `${Math.max(1, Math.round(r.minutes))}<small>分钟</small>`;

    const badges = $('#resultBadges');
    badges.innerHTML = '';
    const addBadge = (cls, text) => {
      const b = document.createElement('span');
      b.className = `badge ${cls}`;
      b.textContent = text;
      badges.appendChild(b);
    };
    if (r.bus) {
      addBadge('info', `${r.bus.line} ${r.bus.board} → ${r.bus.alight}（${r.bus.hops} 站）`);
      addBadge('info', `步行 ${r.bus.walkMeters} 米 · 乘车 ${r.bus.rideMeters} 米`);
      if (r.bus.headway) addBadge('info', `约 ${r.bus.headway} 分钟一班 · 等车 ${r.bus.wait} 分钟`);
    } else if (state.mode === 'bike' && r.source === 'bike') addBadge('info', '骑行路线');
    r.gates.forEach(g => addBadge(g.closed || g.student === false ? 'danger' : 'warn',
      `${g.name}${g.student === false ? ' · 学生禁行' : g.card ? ' · 刷卡' : ''}`));
    (r.warnings || []).forEach(w => addBadge(w.level, w.text));

    renderPlaceInfoCard();
    renderGates(r);
  }

  function renderGates(r) {
    const card = $('#gateCard');
    const list = $('#gateList');
    list.innerHTML = '';
    if (!r || !r.gates.length) { card.hidden = true; return; }
    card.hidden = false;
    r.gates.forEach(g => {
      const item = document.createElement('div');
      item.className = `gate-item ${g.closed || g.student === false ? 'closed' : ''} ${g.kind === 'tunnel' ? 'tunnel' : ''}`;
      item.innerHTML = `
        <div class="gate-icon">${g.kind === 'tunnel' ? '通' : '门'}</div>
        <div>
          <div class="gate-main">${g.name} · ${g.arrival} 到达</div>
          <div class="gate-sub">${g.student === false ? '学生禁止通行' : g.closed ? '此时已关闭' : `开放 ${g.from}–${g.to}`}${g.student !== false && g.card ? ' · 需刷校园卡' : ''}<br>${g.note || ''}</div>
        </div>`;
      list.appendChild(item);
    });
  }

  async function runRoute(opts) {
    const fitView = !(opts && opts.fit === false);
    if (!state.start || !state.end) { toast('请先选择起点和终点'); return; }
    if (state.nav) stopNav(true);

    const strict = true;   // 默认沿校内道路规划，不再提供开关
    const accessible = $('#optAccess').checked;
    const seq = ++routeSeq;
    $('#resultCard').hidden = true;
    $('#gateCard').hidden = true;
    $('#goBtn').textContent = '正在规划…';
    $('#goBtn').disabled = true;

    let r = null;
    const mode = state.mode;

    // 校园巴士：步行接驳 + 线路乘坐
    if (mode === 'bus') {
      const bus = await Bus.plan(state.start, state.end, { departMin: state.departMin });
      if (bus && bus.ok) r = bus;
      else toast((bus && bus.reason ? bus.reason : '没有合适的巴士方案') + '，已按步行规划');
    }

    // 步行 / 骑行：优先用高德路线（Key 由开发者保存一次后全站生效），失败再走校内路网
    if (!r && mode !== 'bus') {
      const path = await fetchAmapPath(state.start, state.end, mode);
      if (path) r = buildAmapResult(path, state.start, state.end, state.departMin, mode);
    }

    // 骑行：走校内路网，按骑行速度计时，避开台阶
    if (!r && mode === 'bike' && PathNet.ready) {
      const pr = buildPathNetResult(state.start, state.end, state.departMin, false, strict, BIKE_SPEED);
      if (pr && pr.ok) r = pr;
      if (!r) toast('校内路网不可用，已按步行规划');
    }

    // 步行：直达校内路网
    if (!r && PathNet.ready && mode !== 'bike') {
      const pr = buildPathNetResult(state.start, state.end, state.departMin, accessible, strict);
      if (pr && pr.ok) r = pr;
    }
    if (!r && activeClosures.length) {
      r = { ok: false, reason: '封路区域内暂无可通行路线，请调整起终点或稍后再试' };
    }
    if (!r) {
      try {
        const remote = await fetchRemoteRoute(state.start, state.end);
        r = buildRemoteResult(remote, state.start, state.end, state.departMin);
      } catch (err) {
        r = localResult({ strict, accessible, departMin: state.departMin });
      }
    }
    if (seq !== routeSeq) return;
    $('#goBtn').textContent = '开始导航';
    $('#goBtn').disabled = false;

    state.route = r;
    refreshMarkerState();
    if (!r.ok) {
      toast(r.reason || '暂时无法规划路线');
      routeGroup.clearLayers();
      postToHost('campusnav.result', {
        ok: false, from: state.start.name, to: state.end.name, mode: state.mode,
        reason: r.reason || '暂时无法规划路线'
      });
      return;
    }
    if (activeClosures.length) {
      r.warnings = (r.warnings || []).concat([{
        level: 'warn',
        text: `已避开 ${activeClosures.length} 处封路区域：${activeClosures.map(c => c.name || '道路施工').join('、')}`
      }]);
    }
    drawRoute(r, fitView);
    renderResult(r);
    postToHost('campusnav.result', {
      ok: true, from: state.start.name, to: state.end.name, mode: state.mode,
      meters: Math.round(r.meters), minutes: Math.round(r.minutes)
    });
    if (window.innerWidth <= 900) $('#resultCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ---------- 搜索 ---------- */
  function renderFilters() {
    const box = $('#searchFilters');
    const cats = [
      { id: 'all', name: '全部' },
      { id: 'teaching', name: '教学楼' },
      { id: 'dorm', name: '宿舍' },
      { id: 'canteen', name: '食堂' },
      { id: 'library', name: '图书馆' },
      { id: 'gate', name: '门禁' },
      { id: 'sports', name: '运动场' }
    ];
    cats.forEach(c => {
      const b = document.createElement('button');
      b.className = 'f-chip' + (c.id === state.cat ? ' active' : '');
      b.textContent = c.name;
      b.onclick = () => {
        state.cat = c.id;
        box.querySelectorAll('.f-chip').forEach(x => x.classList.remove('active'));
        b.classList.add('active');
        renderSearch();
        $('#searchResults').hidden = false;
      };
      box.appendChild(b);
    });
  }

  function renderSearch() {
    const q = $('#searchInput').value;
    const box = $('#searchResults');
    state.results = Engine.search(q, { cat: state.cat, from: state.start, limit: 8 });
    state.active = state.results.length ? 0 : -1;
    box.innerHTML = '';

    if (!state.results.length) {
      box.innerHTML = `<div class="sr-empty">没有找到「${q}」，试试「教五」「桂园」「食堂」</div>`;
      return;
    }
    const title = document.createElement('div');
    title.className = 'sr-title';
    title.textContent = q ? '搜索结果' : '离你最近的几个地方';
    box.appendChild(title);

    state.results.forEach((item, i) => {
      const p = item.place;
      const row = document.createElement('div');
      row.className = 'sr-item' + (i === state.active ? ' active' : '');
      row.innerHTML = `
        <span class="sr-dot ${p.type}"></span>
        <div class="sr-main">
          <div class="sr-name">${p.full || p.name}</div>
          <div class="sr-meta">${Engine.meta(p)}${item.distance != null ? ' · ' + (item.distance < 1000 ? Math.round(item.distance) + ' 米' : (item.distance / 1000).toFixed(1) + ' 公里') : ''}</div>
        </div>
        <button class="sr-go" title="从这里出发">起点</button>`;
      row.querySelector('.sr-go').onclick = e => {
        e.stopPropagation();
        state.start = p;
        $('#startInput').value = p.name;
        buildQuickDest();
        if (state.end) runRoute();
        refreshMarkerState();
        toast(`已设为出发点：${p.name}`);
      };
      row.onclick = () => {
        setEnd(p);
        buildQuickDest();
        runRoute();
        box.hidden = true;
      };
      box.appendChild(row);
    });
  }

  function bindSearch() {
    const input = $('#searchInput');
    const box = $('#searchResults');
    const clear = $('#searchClear');

    input.addEventListener('input', () => {
      clear.hidden = !input.value;
      renderSearch();
      box.hidden = false;
    });
    input.addEventListener('focus', () => {
      if (!box.innerHTML) renderSearch();
      box.hidden = false;
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'Escape') { box.hidden = true; input.blur(); return; }
      if (!state.results.length) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        state.active = (state.active + step + state.results.length) % state.results.length;
        [...box.querySelectorAll('.sr-item')].forEach((el, i) =>
          el.classList.toggle('active', i === state.active));
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const item = state.results[state.active];
        if (item) {
          setEnd(item.place);
          buildQuickDest();
          runRoute();
          box.hidden = true;
          input.blur();
        }
      }
    });
    clear.onclick = () => {
      input.value = '';
      clear.hidden = true;
      renderSearch();
      input.focus();
    };
    document.addEventListener('click', e => {
      if (!e.target.closest('.search-card')) box.hidden = true;
    });
  }

  /* ---------- 其余交互 ---------- */
  function bindPanel() {
    const dl = $('#placeList');
    PLACES.forEach(p => {
      const o = document.createElement('option');
      o.value = p.name;
      o.label = `${Engine.meta(p)}`;
      dl.appendChild(o);
    });

    $('#startInput').addEventListener('change', e => {
      const p = Engine.findPlace(e.target.value);
      if (p) { state.start = p; e.target.value = p.name; buildQuickDest(); refreshMarkerState(); }
      else toast('没有找到这个地点');
    });
    $('#endInput').addEventListener('change', e => {
      const p = Engine.findPlace(e.target.value);
      if (p) { setEnd(p); runRoute(); }
      else toast('没有找到这个地点');
    });
    $('#swapBtn').onclick = () => {
      const s = state.start;
      state.start = state.end;
      state.end = s;
      $('#startInput').value = state.start ? state.start.name : '';
      $('#endInput').value = state.end ? state.end.name : '';
      buildQuickDest();
      refreshMarkerState();
      runRoute();
    };
    // 「开始导航」= 规划 + 直接进入语音导航
    $('#goBtn').onclick = async () => {
      enableDeviceHeading();
      await runRoute({ fit: false });
      if (state.route && state.route.ok && !state.nav) startNav(false);
    };

    $('#modeTabs').querySelectorAll('.mode-tab').forEach(b => {
      b.onclick = () => {
        if (b.dataset.mode === state.mode) return;
        state.mode = b.dataset.mode;
        $('#modeTabs').querySelectorAll('.mode-tab').forEach(x => x.classList.toggle('active', x === b));
        if (state.start && state.end) runRoute();
      };
    });

    $('#btnSat').onclick = () => {
      state.sat = !state.sat;
      if (state.sat) { map.removeLayer(tileNormal); tileSat.addTo(map); }
      else { map.removeLayer(tileSat); tileNormal.addTo(map); }
      $('#btnSat').classList.toggle('active', state.sat);
    };

    $('#btnLocate').onclick = () => {
      enableDeviceHeading();
      if (state.myPos) {
        map.setView(gcj(state.myPos.lat, state.myPos.lng), Math.max(map.getZoom(), 17));
        locStatus(`已定位 · 精度 ±${Math.round(state.myPos.accuracy || 0)} 米`);
      } else {
        startLocate();
      }
    };
    $('#useMyLoc').onclick = () => { enableDeviceHeading(); useMyLocationAsStart(); };
    $('#navFollow').onclick = () => setFollow(true);
    $('#navExit').onclick = () => stopNav();
    $('#navSim').onclick = toggleSim;
    $('#navVoice').onclick = () => {
      state.voiceOn = !state.voiceOn;
      $('#navVoice').textContent = state.voiceOn ? '语音开' : '语音关';
      $('#navVoice').classList.toggle('on', state.voiceOn);
      if (!state.voiceOn && window.speechSynthesis) speechSynthesis.cancel();
    };
    $('#optAccess').onchange = () => { if (state.start && state.end) runRoute(); };

    const timeInput = $('#departTime');
    timeInput.value = Engine.fmtMin(state.departMin);
    timeInput.onchange = () => {
      if (!timeInput.value) return;
      state.departMin = Engine.toMin(timeInput.value);
      if (state.start && state.end) runRoute();
    };
    $('#nowBtn').onclick = () => {
      state.departMin = Engine.nowMinutes();
      timeInput.value = Engine.fmtMin(state.departMin);
      if (state.start && state.end) runRoute();
    };

    $('#zoomIn').onclick = () => map.zoomIn();
    $('#zoomOut').onclick = () => map.zoomOut();
    $('#zoomReset').onclick = () => fitCampus();

    $('#btnHelp').onclick = () => { $('#helpModal').hidden = false; };
    $('#closeHelp').onclick = () => { $('#helpModal').hidden = true; };
    $('#helpModal').addEventListener('click', e => {
      if (e.target.id === 'helpModal') $('#helpModal').hidden = true;
    });
  }

  function placeInfoOf(place) {
    if (!place) return null;
    const hit = placeInfo[place.id] || placeInfo[place.name];
    if (!hit) return null;
    const info = typeof hit === 'string' ? { text: hit } : Object.assign({}, hit);
    if (!info.text) info.text = info.summary || info.intro || info.culture || '';
    let imgs = info.images;
    if (!imgs) imgs = info.img ? [info.img] : [];
    else if (!Array.isArray(imgs)) imgs = [imgs];
    info.images = imgs.filter(Boolean);
    return info;
  }

  function openImageViewer(src) {
    $('#imgViewerPic').src = src;
    $('#imgViewer').hidden = false;
  }

  function closeImageViewer() {
    $('#imgViewer').hidden = true;
    $('#imgViewerPic').removeAttribute('src');
  }

  function renderPlaceInfoCard() {
    const old = document.getElementById('placeInfoCard');
    if (old) old.remove();
    const info = placeInfoOf(state.end);
    if (!info || !state.end) return;
    const box = document.createElement('div');
    box.id = 'placeInfoCard';
    box.className = 'place-info';
    const h = document.createElement('h4');
    h.textContent = state.end.name + (info.tag ? ' · ' + info.tag : '');
    box.appendChild(h);
    if (info.text) {
      const p = document.createElement('p');
      p.textContent = info.text;
      box.appendChild(p);
    }
    let strip = null;
    if (info.images.length) {
      strip = document.createElement('div');
      strip.className = 'place-info-imgs' + (info.images.length > 1 ? ' multi' : '');
      box.appendChild(strip);
    }
    info.images.forEach(src => {
      const img = document.createElement('img');
      img.src = src;
      img.alt = state.end.name;
      img.loading = 'lazy';
      img.onclick = () => openImageViewer(src);
      strip.appendChild(img);
    });
    const anchor = $('#resultBadges');
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(box, anchor.nextSibling);
  }

  const liveLayer = L.layerGroup().addTo(map);
  function renderBusFeed() {
    liveLayer.clearLayers();
    if (!busFeed || !Array.isArray(busFeed.buses)) return;
    busFeed.buses.forEach(bus => {
      const lat = Number(bus.lat), lng = Number(bus.lng);
      if (!isFinite(lat) || !isFinite(lng)) return;
      let eta = Number(bus.eta);
      // 没给 eta 时按车辆到「下一站」的直线距离、15 km/h 粗估
      if (!isFinite(eta) && bus.next && typeof BUS_STOPS !== 'undefined') {
        const stop = Object.values(BUS_STOPS).find(s => s.name === bus.next);
        if (stop) eta = Math.max(1, Math.round(Engine.haversine({ lat, lng }, stop) / 250));
      }
      const etaTxt = isFinite(eta) ? `${eta} 分` : '—';
      const m = L.marker(gcj(lat, lng), {
        pane: 'placePane', zIndexOffset: 800,
        icon: L.divIcon({
          className: '',
          html: `<div class="bus-live"><span>${bus.line || '巴士'}</span><b>${etaTxt}</b></div>`,
          iconSize: [0, 0], iconAnchor: [0, 0]
        })
      }).addTo(liveLayer);
      m.bindTooltip(`${bus.line || '巴士'}${bus.next ? ' · 下一站 ' + bus.next : ''}${isFinite(eta) ? ' · 约 ' + eta + ' 分钟到站' : ''}`,
        { direction: 'top', offset: [0, -10] });
    });
  }

  /* ---------- 开发者数据：读 assets/placeinfo.json、busfeed.json、gateaccess.json 与 closures.json ---------- */
  const placeInfo = {};
  let busFeed = null;
  let gateAccess = {};

  function applyGateAccess(obj) {
    gateAccess = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    PLACES.forEach(p => {
      if (p.gate) p.gate.student = gateAccess[p.id] !== false;
    });
  }

  async function fetchDevJson(name) {
    try {
      const res = await fetch('assets/' + name + '?t=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) return null;
      return await res.json();
    } catch (e) {
      return null;
    }
  }

  async function loadBusFeed() {
    const feed = await fetchDevJson('busfeed.json');
    if (feed && Array.isArray(feed.buses)) {
      busFeed = feed;
      renderBusFeed();
    }
  }

  function renderClosureCard() {
    const card = $('#closureCard');
    const list = $('#closureList');
    list.innerHTML = '';
    card.hidden = !activeClosures.length;
    activeClosures.forEach(c => {
      const item = document.createElement('div');
      item.className = 'closure-item';
      const title = document.createElement('b');
      title.textContent = c.name || '道路施工';
      const detail = document.createElement('small');
      const period = c.from || c.to ? `${c.from || '即日起'} 至 ${c.to || '另行通知'}` : '持续生效';
      detail.textContent = `${c.reason || '封闭施工'} · 半径 ${Math.round(c.radius)} 米 · ${period}`;
      item.appendChild(title);
      item.appendChild(detail);
      list.appendChild(item);
    });
  }

  function applyClosures(feed) {
    const rows = Array.isArray(feed) ? feed : feed && Array.isArray(feed.closures) ? feed.closures : [];
    const now = Date.now();
    activeClosures = rows.filter(c => {
      if (!c || !Number.isFinite(c.lat) || !Number.isFinite(c.lng)
        || Math.abs(c.lat) > 90 || Math.abs(c.lng) > 180) return false;
      const from = c.from ? new Date(c.from).getTime() : NaN;
      const to = c.to ? new Date(c.to).getTime() : NaN;
      if ((c.from && !isFinite(from)) || (c.to && !isFinite(to))) return false;
      return (!isFinite(from) || from <= now) && (!isFinite(to) || to >= now);
    }).map(c => {
      const radius = Number(c.radius);
      return { ...c, radius: isFinite(radius) ? Math.max(5, Math.min(500, radius)) : 40 };
    });
    Bus.setClosures(activeClosures);
    closureLayer.clearLayers();
    activeClosures.forEach(c => {
      const circle = L.circle(gcj(c.lat, c.lng), {
        pane: 'closurePane', radius: c.radius, color: '#c84b42', weight: 2,
        dashArray: '6 5', fillColor: '#d9534f', fillOpacity: 0.18
      }).addTo(closureLayer);
      const tip = document.createElement('div');
      tip.textContent = `${c.name || '道路施工'}：${c.reason || '封闭施工'}`;
      circle.bindTooltip(tip);
    });
    renderClosureCard();
  }

  async function loadClosures() {
    applyClosures(await fetchDevJson('closures.json'));
  }

  async function loadDevData() {
    await AmapApi.check();
    await loadClosures();
    applyGateAccess(await fetchDevJson('gateaccess.json'));
    const info = await fetchDevJson('placeinfo.json');
    if (info && typeof info === 'object' && !Array.isArray(info)) {
      Object.keys(placeInfo).forEach(k => delete placeInfo[k]);
      Object.assign(placeInfo, info);
      renderPlaceInfoCard();
    }
    await loadBusFeed();
  }

  function bindDevData() {
    window.NavDev = {
      setPlaceInfo(obj) {
        Object.keys(placeInfo).forEach(k => delete placeInfo[k]);
        Object.assign(placeInfo, obj || {});
        renderPlaceInfoCard();
      },
      setBusFeed(obj) {
        busFeed = obj || null;
        renderBusFeed();
      },
      setGateAccess(obj) { applyGateAccess(obj); },
      setClosures(obj) { applyClosures(obj); if (state.start && state.end) runRoute(); },
      getPlaceInfo() { return placeInfo; },
      getBusFeed() { return busFeed; },
      getGateAccess() { return gateAccess; },
      getClosures() { return activeClosures; }
    };
    const devReady = loadDevData();
    // 巴士数据与高德 Key 都可能被外部更新，每 20 秒重读一次（保存 Key 后无需刷新页面）
    setInterval(() => { loadBusFeed(); AmapApi.check(); }, 20000);
    return devReady;
  }

  function fitCampus() {
    const pts = [];
    ZONES.forEach(z => z.rings.forEach(ring => ring.forEach(p => pts.push(gcj(p[0], p[1])))));
    map.fitBounds(L.latLngBounds(pts).pad(0.08), { animate: true });
  }

  function bindTabs() {
    const tabs = $('#zoneTabs');
    const items = [{ id: 'all', name: '全校' }].concat(ZONES.map(z => ({ id: z.id, name: z.name })));
    items.forEach((it, idx) => {
      const b = document.createElement('button');
      b.className = 'tab' + (idx === 0 ? ' active' : '');
      b.textContent = it.name;
      b.onclick = () => {
        tabs.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
        b.classList.add('active');
        if (it.id === 'all') { fitCampus(); return; }
        const z = ZONES.find(x => x.id === it.id);
        const corners = [];
        z.rings.forEach(ring => ring.forEach(p => corners.push(gcj(p[0], p[1]))));
        map.fitBounds(L.latLngBounds(corners).pad(0.2), { animate: true });
      };
      tabs.appendChild(b);
    });
  }

  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
  }

  function tickClock() {
    const d = new Date();
    $('#clock').textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  /* ---------- 智慧珞珈接入：URL 参数直达 + postMessage ----------
     用法：index.html?from=正门&to=梅园宿舍&mode=walk&embed=1
     宿主也可 postMessage({ type:'campusnav.route', from, to, mode }) 触发规划。 */
  const NAV_MODES = ['walk', 'bike', 'bus'];

  function setMode(mode) {
    if (!NAV_MODES.includes(mode)) return;
    state.mode = mode;
    $('#modeTabs').querySelectorAll('.mode-tab')
      .forEach(x => x.classList.toggle('active', x.dataset.mode === mode));
  }

  function readLinkParams() {
    const q = new URLSearchParams(location.search);
    return {
      from: q.get('from') || q.get('start') || '',
      to: q.get('to') || q.get('end') || '',
      mode: q.get('mode') || '',
      embed: q.get('embed') === '1'
    };
  }

  function postToHost(type, data) {
    if (window.parent === window) return;
    try { window.parent.postMessage(Object.assign({ type }, data), '*'); } catch (e) { /* 宿主不支持 */ }
  }

  function applyLink(from, to, mode) {
    if (mode) setMode(mode);
    const s = from ? Engine.findPlace(from) : null;
    if (s) { state.start = s; $('#startInput').value = s.name; buildQuickDest(); }
    const t = to ? Engine.findPlace(to) : null;
    if (t) setEnd(t);
    if ((s || t) && state.start && state.end) { refreshMarkerState(); runRoute(); }
  }

  function bindHostBridge() {
    if (readLinkParams().embed) document.body.classList.add('embed');
    window.addEventListener('message', e => {
      const d = e.data;
      if (!d || typeof d !== 'object') return;
      if (d.type === 'campusnav.route') applyLink(d.from, d.to, d.mode);
      else if (d.type === 'campusnav.locate') startLocate(true);
    });
    postToHost('campusnav.ready', {
      from: state.start ? state.start.name : '',
      to: state.end ? state.end.name : ''
    });
  }

  /* ---------- 分享（二维码指向当前路线） ---------- */
  const MODE_CN = { walk: '步行', bike: '骑行', bus: '校园巴士' };

  function shareLink() {
    const base = location.protocol === 'file:'
      ? location.href.split('?')[0]
      : location.origin + location.pathname;
    // 只分享终点：对方扫码后以自己的当前位置为起点
    const q = new URLSearchParams();
    if (state.end) q.set('to', state.end.name);
    q.set('mode', state.mode);
    return base + '?' + q.toString();
  }

  function drawShareQr(text) {
    const cv = $('#shareQr');
    const size = cv.width;
    const qr = qrcode(0, 'M');
    qr.addData(text, 'Byte');
    qr.make();
    const n = qr.getModuleCount();
    const cell = Math.floor(size / (n + 8));
    const pad = Math.floor((size - cell * n) / 2);
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#1f3a2b';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) ctx.fillRect(pad + c * cell, pad + r * cell, cell, cell);
      }
    }
  }

  function openShare() {
    if (!state.end) { toast('请先选择终点'); return; }
    const link = shareLink();
    $('#shareDest').textContent = `终点：${state.end.name} · ${MODE_CN[state.mode] || ''}`;
    $('#shareLink').value = link;
    try { drawShareQr(link); } catch (e) { /* 二维码失败时仍可复制链接 */ }
    $('#shareModal').hidden = false;
    if (location.protocol === 'file:') toast('本地文件打开时二维码无法被扫码访问，请用 http://localhost:8123 打开');
  }

  function copyShare() {
    const el = $('#shareLink');
    el.focus();
    el.select();
    const done = () => toast('链接已复制');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(el.value).then(done, () => {
        const ok = document.execCommand && document.execCommand('copy');
        toast(ok ? '链接已复制' : '复制失败，请手动复制');
      });
    } else {
      const ok = document.execCommand && document.execCommand('copy');
      toast(ok ? '链接已复制' : '复制失败，请手动复制');
    }
  }

  /* ---------- 扫码识别（摄像头 / 图片） ---------- */
  const BIKE_BRANDS = [
    { id: 'zhiyin', name: '知音出行', re: /知音|zhiyin|zycx/i },
    { id: 'mangguo', name: '芒果电单车', re: /芒果|mangguo|mango|mgdc/i }
  ];
  let qrDetector;
  let scanStream = null;
  let scanTimer = null;
  let scanBusy = false;
  let jumpTimer = null;
  let jumpUrl = '';

  async function getQrDetector() {
    if (qrDetector !== undefined) return qrDetector;
    qrDetector = null;
    if ('BarcodeDetector' in window) {
      try {
        const formats = await window.BarcodeDetector.getSupportedFormats();
        if (formats.includes('qr_code')) {
          qrDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
        }
      } catch (e) { qrDetector = null; }
    }
    return qrDetector;
  }

  async function decodeSource(source, sw, sh) {
    if (!sw || !sh) return '';
    const detector = await getQrDetector();
    if (detector) {
      try {
        const found = await detector.detect(source);
        if (found && found.length && found[0].rawValue) return found[0].rawValue;
      } catch (e) { /* 降级到 jsQR */ }
    }
    if (typeof window.jsQR !== 'function') return '';
    const max = 960;
    const scale = Math.min(1, max / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * scale));
    const h = Math.max(1, Math.round(sh * scale));
    const cv = $('#scanCanvas');
    cv.width = w;
    cv.height = h;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, w, h);
    let img;
    try { img = ctx.getImageData(0, 0, w, h); } catch (e) { return ''; }
    const res = window.jsQR(img.data, w, h, { inversionAttempts: 'attemptBoth' });
    return res && res.data ? res.data : '';
  }

  function setScanStatus(text, isErr) {
    const el = $('#scanStatus');
    if (!text) { el.hidden = true; el.textContent = ''; el.className = 'scan-status'; return; }
    el.hidden = false;
    el.textContent = text;
    el.className = 'scan-status' + (isErr ? ' err' : '');
  }

  function resetScanResult() {
    cancelJump();
    $('#scanResult').hidden = true;
    $('#scanBrand').textContent = '';
    $('#scanText').textContent = '';
    $('#scanOpen').hidden = false;
  }

  function stopCamera() {
    scanStream = null;
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
    const v = $('#scanVideo');
    if (v && v.srcObject) {
      const tracks = v.srcObject.getTracks();
      tracks.forEach(t => { try { t.stop(); } catch (e) {} });
      v.srcObject = null;
    }
    if (v) v.hidden = true;
    $('#scanIdle').hidden = false;
    $('#scanCamera').textContent = '开启摄像头';
  }

  function cancelJump() {
    if (jumpTimer) { clearInterval(jumpTimer); jumpTimer = null; }
    jumpUrl = '';
  }

  function scanLoop() {
    if (!scanStream) return;
    const v = $('#scanVideo');
    if (!scanBusy && v.readyState >= 2 && v.videoWidth) {
      scanBusy = true;
      decodeSource(v, v.videoWidth, v.videoHeight).then(text => {
        scanBusy = false;
        if (!scanStream) return;
        if (text) { handleScan(text); return; }
        scanTimer = setTimeout(scanLoop, 220);
      }).catch(() => {
        scanBusy = false;
        if (scanStream) scanTimer = setTimeout(scanLoop, 300);
      });
    } else {
      scanTimer = setTimeout(scanLoop, 220);
    }
  }

  async function startCamera() {
    stopCamera();
    resetScanResult();
    setScanStatus('');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setScanStatus('当前浏览器不支持摄像头，请点「识别图片」', true);
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      });
    } catch (e) {
      setScanStatus(e && e.name === 'NotAllowedError'
        ? '摄像头权限被拒绝，可改用「识别图片」'
        : '无法启动摄像头：' + ((e && e.message) || '未知原因') + '。本地请用 http://localhost:8123 打开', true);
      return;
    }
    if ($('#scanModal').hidden) { stream.getTracks().forEach(t => t.stop()); return; }
    scanStream = stream;
    const v = $('#scanVideo');
    v.srcObject = stream;
    v.hidden = false;
    $('#scanIdle').hidden = true;
    $('#scanCamera').textContent = '重新扫描';
    setScanStatus('将二维码放入取景框内');
    try { await v.play(); } catch (e) {}
    scanLoop();
  }

  async function scanImageFile(file) {
    stopCamera();
    resetScanResult();
    setScanStatus('正在识别图片…');
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
      let text = await decodeSource(img, img.naturalWidth, img.naturalHeight);
      if (!text && Math.max(img.naturalWidth, img.naturalHeight) > 960) {
        text = await decodeSource(img, img.naturalWidth, img.naturalHeight);
      }
      if (!text) {
        setScanStatus('未识别到二维码，请换一张更清晰、二维码完整的图片；圆形微信小程序码请直接用微信扫一扫', true);
        return;
      }
      handleScan(text);
    } catch (e) {
      setScanStatus('图片读取失败，请换一张图片重试', true);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function parseRouteShare(text) {
    if (!/^(https?|file):\/\//i.test(text)) return null;
    let url;
    try { url = new URL(text); } catch (e) { return null; }
    const q = url.searchParams;
    const from = q.get('from') || q.get('start') || '';
    const to = q.get('to') || q.get('end') || '';
    if (!to || !Engine.findPlace(to)) return null;   // 分享码必须带可识别的终点
    return { from, to, mode: q.get('mode') || '' };
  }

  function recognizeScan(text) {
    const route = parseRouteShare(text);
    if (route) return { type: 'route', route };
    const brand = BIKE_BRANDS.find(b => b.re.test(text));
    if (brand) return { type: 'bike', brand };
    return { type: 'text' };
  }

  function handleScan(raw) {
    const text = String(raw || '').trim();
    if (!text) return;
    const info = recognizeScan(text);
    if (info.type === 'route') {
      stopCamera();
      $('#scanModal').hidden = true;
      const { to, mode } = info.route;
      if (mode) setMode(mode);
      setEnd(Engine.findPlace(to));
      planFromCurrentLocation();   // 扫码者当前位置作为起点
      return;
    }
    stopCamera();
    $('#scanResult').hidden = false;
    $('#scanBrand').textContent = info.type === 'bike'
      ? `识别到「${info.brand.name}」二维码`
      : '二维码内容';
    $('#scanText').textContent = text;
    const isLink = /^(https?|weixin):\/\//i.test(text);
    $('#scanOpen').hidden = !isLink;
    $('#scanOpen').textContent = info.type === 'bike' ? '立即打开小程序' : '打开链接';
    if (info.type === 'bike' && isLink) {
      jumpUrl = text;
      let left = 2;
      setScanStatus(`已识别「${info.brand.name}」，${left} 秒后打开小程序…`);
      jumpTimer = setInterval(() => {
        left -= 1;
        if (left <= 0) {
          clearInterval(jumpTimer);
          jumpTimer = null;
          location.href = jumpUrl;
        } else {
          setScanStatus(`已识别「${info.brand.name}」，${left} 秒后打开小程序…`);
        }
      }, 1000);
    } else if (info.type === 'bike') {
      setScanStatus('该二维码不是链接，无法直接唤起小程序，请复制内容后在微信中搜索', true);
    } else {
      setScanStatus('已识别二维码，可复制内容使用', false);
    }
  }

  function copyPlain(text) {
    const done = () => toast('已复制');
    const fallback = () => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand && document.execCommand('copy');
      document.body.removeChild(ta);
      toast(ok ? '已复制' : '复制失败，请手动复制');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else {
      fallback();
    }
  }

  function openScan() {
    $('#scanModal').hidden = false;
    resetScanResult();
    setScanStatus('');
    startCamera();
  }

  function closeScan() {
    stopCamera();
    cancelJump();
    resetScanResult();
    setScanStatus('');
    $('#scanModal').hidden = true;
  }

  /* ---------- 意见反馈 ---------- */
  let fbType = '功能建议';

  function openFeedback() {
    $('#fbModal').hidden = false;
    $('#fbOut').hidden = true;
    setTimeout(() => $('#fbText').focus(), 60);
  }

  async function submitFeedback() {
    const text = $('#fbText').value.trim();
    const out = $('#fbOut');
    out.hidden = false;
    out.className = '';
    if (!text) { out.textContent = '请先填写反馈内容'; out.className = 'err'; return; }
    const btn = $('#fbSubmit');
    btn.disabled = true;
    out.textContent = '提交中…';
    try {
      const res = await fetch('api/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: fbType,
          text,
          contact: $('#fbContact').value.trim(),
          route: state.start && state.end
            ? `${state.start.name} → ${state.end.name} · ${MODE_CN[state.mode] || ''}`
            : ''
        })
      });
      const j = await res.json();
      if (!res.ok || !j.ok) throw new Error(j.info || ('HTTP ' + res.status));
      $('#fbText').value = '';
      $('#fbContact').value = '';
      out.textContent = '已收到，感谢反馈！';
      out.className = 'ok';
      toast('感谢反馈，已收到');
    } catch (e) {
      out.textContent = '提交失败：' + e.message;
      out.className = 'err';
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------- 深色模式 / 小屏抽屉 ---------- */
  function setTheme(mode) {
    if (mode === 'dark') document.documentElement.dataset.theme = 'dark';
    else delete document.documentElement.dataset.theme;
    const btn = $('#btnTheme');
    if (btn) btn.textContent = mode === 'dark' ? '日间' : '夜间';
    try { localStorage.setItem('navTheme', mode); } catch (e) {}
  }

  function bindExtras() {
    let saved = '';
    try { saved = localStorage.getItem('navTheme') || ''; } catch (e) {}
    const dark = saved ? saved === 'dark'
      : !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    setTheme(dark ? 'dark' : 'light');

    $('#btnTheme').onclick = () => {
      setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    };
    let seenVersion = '';
    try { seenVersion = localStorage.getItem('navSeenVersion') || ''; } catch (e) {}
    if (seenVersion !== APP_VERSION) $('#updateCard').hidden = false;
    $('#updateClose').onclick = () => {
      $('#updateCard').hidden = true;
      try { localStorage.setItem('navSeenVersion', APP_VERSION); } catch (e) {}
    };
    $('#btnShare').onclick = openShare;
    $('#closeShare').onclick = () => { $('#shareModal').hidden = true; };
    $('#shareModal').onclick = e => {
      if (e.target === $('#shareModal')) $('#shareModal').hidden = true;
    };
    $('#copyShare').onclick = copyShare;
    $('#btnScan').onclick = openScan;
    $('#closeScan').onclick = closeScan;
    $('#scanModal').onclick = e => {
      if (e.target === $('#scanModal')) closeScan();
    };
    $('#scanCamera').onclick = startCamera;
    $('#scanFile').onchange = e => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (file) scanImageFile(file);
    };
    $('#scanOpen').onclick = () => {
      if (!jumpUrl) return;
      cancelJump();
      location.href = jumpUrl;
    };
    $('#scanCopy').onclick = () => {
      cancelJump();
      copyPlain($('#scanText').textContent);
      setScanStatus('内容已复制，可粘贴到微信中使用');
    };
    $('#btnFeedback').onclick = openFeedback;
    $('#closeFb').onclick = () => { $('#fbModal').hidden = true; };
    $('#fbModal').onclick = e => {
      if (e.target === $('#fbModal')) $('#fbModal').hidden = true;
    };
    $('#fbTypes').onclick = e => {
      const b = e.target.closest('.fb-type');
      if (!b) return;
      fbType = b.dataset.type;
      $('#fbTypes').querySelectorAll('.fb-type')
        .forEach(x => x.classList.toggle('on', x === b));
    };
    $('#fbSubmit').onclick = submitFeedback;
    $('#imgViewer').onclick = closeImageViewer;
    bindSheetDrag();
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      if (!$('#scanModal').hidden) closeScan();
      if (!$('#shareModal').hidden) $('#shareModal').hidden = true;
      if (!$('#fbModal').hidden) $('#fbModal').hidden = true;
      if (!$('#imgViewer').hidden) closeImageViewer();
    });
  }

  /* ---------- 小屏底部抽屉：点击切换 + 上下拖拽折叠 ---------- */
  function bindSheetDrag() {
    const handle = $('#sheetHandle');
    const panel = document.querySelector('.panel');
    if (!handle || !panel) return;
    const MIN_H = 126;
    const maxH = () => Math.round(window.innerHeight * 0.58);
    let startY = null, startH = 0, dragging = false, suppressClick = false;

    handle.addEventListener('pointerdown', e => {
      if (window.innerWidth > 900) return;
      startY = e.clientY;
      startH = panel.getBoundingClientRect().height;
      dragging = false;
      panel.style.transition = 'none';
      try { handle.setPointerCapture(e.pointerId); } catch (err) {}
    });

    handle.addEventListener('pointermove', e => {
      if (startY == null) return;
      const dy = e.clientY - startY;
      if (Math.abs(dy) > 4) dragging = true;
      panel.style.height = Math.max(MIN_H, Math.min(maxH(), startH - dy)) + 'px';
    });

    const finish = e => {
      if (startY == null) return;
      const dy = e.clientY - startY;
      const h = panel.getBoundingClientRect().height;
      startY = null;
      if (!dragging) {   // 没拖动就交给 click 切换
        panel.style.transition = '';
        panel.style.height = '';
        return;
      }
      if (dy > 70) document.body.classList.add('sheet-min');
      else if (dy < -70) document.body.classList.remove('sheet-min');
      else document.body.classList.toggle('sheet-min', h < (MIN_H + maxH()) / 2);
      requestAnimationFrame(() => { panel.style.transition = ''; panel.style.height = ''; });
      suppressClick = true;   // 拖拽已决定折叠状态，忽略随后补发的 click
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);

    handle.addEventListener('click', () => {
      if (suppressClick) { suppressClick = false; return; }
      document.body.classList.toggle('sheet-min');
    });
  }

  /* ---------- 启动 ---------- */
  async function init() {
    $('#appVersion').textContent = '武汉大学校内导航 · v' + APP_VERSION;
    renderFilters();
    bindSearch();
    bindPanel();
    bindTabs();
    bindExtras();
    await bindDevData();   // 先取到开发者的高德 Key，首条路线即可用高德规划
    tickClock();
    setInterval(tickClock, 30000);

    // 预加载语音列表（部分浏览器首次 getVoices 为空）
    if (window.speechSynthesis) {
      speechSynthesis.getVoices();
      speechSynthesis.onvoiceschanged = () => speechSynthesis.getVoices();
    }
    $('#navVoice').classList.add('on');

    // 默认不预填起终点；仅当 URL / 宿主传入时使用
    const params = readLinkParams();
    const fromPlace = params.from ? Engine.findPlace(params.from) : null;
    const toPlace = params.to ? Engine.findPlace(params.to) : null;
    state.start = fromPlace || null;
    setEnd(toPlace || null);
    if (params.mode) setMode(params.mode);
    $('#startInput').value = state.start ? state.start.name : '';
    buildQuickDest();
    bindHostBridge();
    loadPathNet();
    buildBusStops();
    if (state.start && state.end) runRoute();
    else if (state.end) planFromCurrentLocation();   // 分享链接只有终点：按当前位置规划
    renderSearch();
    applyZoomDetail();
  }

  init();
})();
