/* 珞珈导航 · 本地服务器
   GPS 定位要求"安全上下文"，直接用 file:// 打开浏览器会拒绝定位；
   通过 http://localhost 访问即可正常获取 GPS 与语音合成。 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 8123;
// 线上部署（run.sh 会设置 PUBLIC_MODE=1）：不弹浏览器、不开放开发者写接口
const PUBLIC_MODE = process.env.PUBLIC_MODE === '1';
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

/* 开发者工具 dev.html 通过 file:// 打开，跨域访问本机服务，所以 /api/* 一律放开 CORS */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

/* 高德 Key 来源（优先级从高到低）：
   1) 线上管理员通过 /admin 一次性设置（保存在实例临时目录，重启不丢，重新部署需重设）；
   2) 环境变量 AMAP_KEY；
   3) 本地 assets/amapkey.json（dev.html 保存）。
   服务端只代调接口，Key 不通过任何接口返回。 */
const KEY_FILE = path.join(ROOT, 'assets/amapkey.json');
const TMP_KEY_FILE = path.join(process.env.TMPDIR || '/tmp', 'luojia-amapkey.json');
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim() || crypto.randomBytes(9).toString('hex');
let runtimeKey = (process.env.AMAP_KEY || '').trim();

(function restoreRuntimeKey() {
  if (runtimeKey) return;
  try {
    const j = JSON.parse(fs.readFileSync(TMP_KEY_FILE, 'utf8'));
    if (j && typeof j.key === 'string') runtimeKey = j.key.trim();
  } catch (e) { /* 首次启动还没有设置 */ }
})();

function storedKey(cb) {
  if (runtimeKey) { cb(runtimeKey); return; }
  fs.readFile(KEY_FILE, 'utf8', (err, txt) => {
    if (err) { cb(''); return; }
    try {
      const j = JSON.parse(txt);
      cb(j && typeof j.key === 'string' ? j.key.trim() : '');
    } catch (e) {
      cb('');
    }
  });
}

/* 高德路径转发：浏览器直连 restapi.amap.com 会被 CORS 拦，交给本机服务转一手。
   walking / driving 走 v3，bicycling 走 v4；Key 不打印、不返回。 */
function proxyAmap(req, res, mode) {
  const q = new URL(req.url, 'http://localhost').searchParams;
  const origin = q.get('origin');
  const destination = q.get('destination');
  const keyIn = (q.get('key') || '').trim();
  if (!origin || !destination) {
    sendJson(res, 400, { status: '0', info: '缺少 origin / destination' });
    return;
  }

  const forward = key => {
    if (!key) {
      sendJson(res, 400, { status: '0', info: '未配置高德 Key，请在 dev.html 中保存' });
      return;
    }
    const base = mode === 'bicycling'
      ? 'https://restapi.amap.com/v4/direction/bicycling?'
      : 'https://restapi.amap.com/v3/direction/' + mode + '?';
    const target = base
      + 'origin=' + encodeURIComponent(origin)
      + '&destination=' + encodeURIComponent(destination)
      + '&key=' + encodeURIComponent(key);

    const up = https.get(target, { timeout: 8000 }, r => {
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => {
        res.writeHead(r.statusCode || 502, Object.assign({
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store'
        }, CORS));
        res.end(Buffer.concat(chunks));
      });
    });
    up.on('timeout', () => {
      up.destroy(new Error('timeout'));
    });
    up.on('error', () => {
      if (res.headersSent) return;
      res.writeHead(502, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS));
      res.end(JSON.stringify({ status: '0', info: '高德接口请求失败，请检查网络' }));
    });
  };

  if (keyIn) forward(keyIn);
  else storedKey(forward);
}

/* 开发者工具写入的数据文件（dev.html 通过 file:// 打开后经此保存） */
const DEV_FILES = {
  placeinfo: 'assets/placeinfo.json',
  busfeed: 'assets/busfeed.json',
  amapkey: 'assets/amapkey.json',
  feedback: 'assets/feedback.json',
  gateaccess: 'assets/gateaccess.json',
  closures: 'assets/closures.json'
};

/* ---------- 用户建议：主页面提交，dev.html 汇总查看 ---------- */
const FEEDBACK_LIMIT = 500;
const fbRate = new Map();

function feedbackFile() {
  // 线上实例的系统目录通常只读，退回临时目录；本地则直接写 assets
  return PUBLIC_MODE
    ? path.join(process.env.TMPDIR || '/tmp', 'luojia-feedback.json')
    : path.join(ROOT, 'assets/feedback.json');
}

function readFeedback(cb) {
  fs.readFile(feedbackFile(), 'utf8', (err, txt) => {
    if (err) { cb({ items: [] }); return; }
    try {
      const j = JSON.parse(txt);
      cb(j && Array.isArray(j.items) ? j : { items: [] });
    } catch (e) {
      cb({ items: [] });
    }
  });
}

function handleFeedback(req, res) {
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, info: '请使用 POST' }); return; }
  const ip = req.socket.remoteAddress || '';
  const now = Date.now();
  if (now - (fbRate.get(ip) || 0) < 20000) {
    // 用 200 返回业务错误，避免浏览器控制台出现 429 噪声
    sendJson(res, 200, { ok: false, info: '提交有点频繁，请稍后再试' });
    return;
  }
  let body = '';
  req.on('data', c => {
    body += c;
    if (body.length > 6000) req.destroy();
  });
  req.on('end', () => {
    let d;
    try { d = JSON.parse(body); } catch (e) {
      sendJson(res, 400, { ok: false, info: '格式错误' });
      return;
    }
    const text = String(d.text || '').trim();
    if (!text) { sendJson(res, 400, { ok: false, info: '内容不能为空' }); return; }
    const item = {
      id: 'f' + now.toString(36) + Math.random().toString(36).slice(2, 6),
      time: new Date(now).toISOString(),
      type: String(d.type || '其他').slice(0, 20),
      text: text.slice(0, 1000),
      contact: String(d.contact || '').slice(0, 80),
      route: String(d.route || '').slice(0, 120),
      ua: String(req.headers['user-agent'] || '').slice(0, 160)
    };
    readFeedback(fb => {
      fb.items.unshift(item);
      if (fb.items.length > FEEDBACK_LIMIT) fb.items = fb.items.slice(0, FEEDBACK_LIMIT);
      const write = () => {
        fbRate.set(ip, now);
        sendJson(res, 200, { ok: true, id: item.id });
      };
      try {
        fs.mkdirSync(path.dirname(feedbackFile()), { recursive: true });
      } catch (e) { /* 忽略，下面写入会报错 */ }
      fs.writeFile(feedbackFile(), JSON.stringify(fb, null, 2), err => {
        if (err) { sendJson(res, 500, { ok: false, info: '保存失败，请稍后再试' }); return; }
        write();
      });
    });
  });
  req.on('error', () => sendJson(res, 500, { ok: false, info: '读取请求失败' }));
}

function sendJson(res, code, obj) {
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }, CORS));
  res.end(JSON.stringify(obj));
}

/* 线上管理员设置高德 Key 的页面：令牌来自启动日志，Key 只留在服务端内存/临时目录 */
const ADMIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>珞珈导航 · 高德 Key 设置</title>
<style>
body{margin:0;background:#f3f5f2;font:14px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#2b3a31}
.box{max-width:420px;margin:60px auto;background:#fff;border:1px solid #dfe6e1;border-radius:12px;padding:20px 22px}
h2{margin:0 0 8px;font-size:15px;color:#2f5c44}
p{margin:0 0 14px;font-size:12px;color:#78857d}
label{display:block;font-size:12px;font-weight:600;color:#2f5c44;margin:12px 0 4px}
input{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #dfe6e1;border-radius:8px;font:inherit;font-size:12.5px}
button{margin-top:14px;width:100%;padding:9px;border:0;border-radius:8px;background:#3f7458;color:#fff;font:inherit;font-size:13px;cursor:pointer}
#o{margin-top:10px;font-size:12px;color:#5b6b60;min-height:18px}
#o.ok{color:#2f5c44}#o.err{color:#8c3d34}
</style></head><body>
<div class="box">
  <h2>高德 Key 设置（仅管理员）</h2>
  <p>令牌在部署详情的「运行日志」里，搜索「管理员令牌」。保存后全站导航立即改用高德接口。</p>
  <label>管理员令牌</label><input id="t" type="password" autocomplete="off">
  <label>高德 Key（Web 服务类型）</label><input id="k" type="password" autocomplete="off">
  <button id="b">保存</button>
  <div id="o"></div>
</div>
<script>
document.getElementById('b').onclick = async () => {
  const o = document.getElementById('o');
  o.textContent = '保存中…'; o.className = '';
  try {
    const r = await fetch('api/amap/key', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: document.getElementById('t').value.trim(),
        key: document.getElementById('k').value.trim()
      })
    });
    const j = await r.json();
    o.textContent = j.ok ? '已保存，全站导航将使用高德路线' : ('失败：' + (j.info || r.status));
    o.className = j.ok ? 'ok' : 'err';
  } catch (e) {
    o.textContent = '请求失败：' + e.message; o.className = 'err';
  }
};
</script></body></html>`;

function handleSetKey(req, res) {
  if (req.method !== 'POST') { sendJson(res, 405, { ok: false, info: '请使用 POST' }); return; }
  let body = '';
  req.on('data', c => {
    body += c;
    if (body.length > 2000) req.destroy();
  });
  req.on('end', () => {
    let d;
    try { d = JSON.parse(body); } catch (e) {
      sendJson(res, 400, { ok: false, info: 'JSON 解析失败' });
      return;
    }
    if (!d || String(d.token || '') !== ADMIN_TOKEN) {
      sendJson(res, 403, { ok: false, info: '令牌不正确' });
      return;
    }
    const key = String(d.key || '').trim();
    if (!key) { sendJson(res, 400, { ok: false, info: 'Key 不能为空' }); return; }
    runtimeKey = key;
    try { fs.writeFileSync(TMP_KEY_FILE, JSON.stringify({ key }), { mode: 0o600 }); } catch (e) { /* 只读环境也能用内存值 */ }
    sendJson(res, 200, { ok: true });
  });
  req.on('error', () => sendJson(res, 500, { ok: false, info: '读取请求失败' }));
}

function handleDevRead(res, name) {
  const rel = DEV_FILES[name];
  if (!rel) { sendJson(res, 400, { ok: false, info: '未知的数据名' }); return; }
  fs.readFile(path.join(ROOT, rel), 'utf8', (err, txt) => {
    if (err) { sendJson(res, 200, { ok: true, data: null }); return; }
    try { sendJson(res, 200, { ok: true, data: JSON.parse(txt) }); }
    catch (e) { sendJson(res, 200, { ok: true, data: null, warning: '文件不是合法 JSON' }); }
  });
}

function handleDevSave(req, res, name) {
  const rel = DEV_FILES[name];
  if (!rel) { sendJson(res, 400, { ok: false, info: '未知的数据名' }); return; }
  let body = '';
  req.on('data', c => {
    body += c;
    if (body.length > 2e6) req.destroy();
  });
  req.on('end', () => {
    let data;
    try { data = JSON.parse(body); } catch (e) {
      sendJson(res, 400, { ok: false, info: 'JSON 解析失败：' + e.message });
      return;
    }
    const file = path.join(ROOT, rel);
    fs.writeFile(file, JSON.stringify(data, null, 2), 'utf8', err => {
      if (err) { sendJson(res, 500, { ok: false, info: err.message }); return; }
      sendJson(res, 200, { ok: true, path: rel });
    });
  });
  req.on('error', () => sendJson(res, 500, { ok: false, info: '读取请求失败' }));
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }
  if (u.pathname === '/api/feedback') { handleFeedback(req, res); return; }
  if (u.pathname === '/admin') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(ADMIN_HTML);
    return;
  }
  if (u.pathname === '/api/amap/key') { handleSetKey(req, res); return; }
  if (u.pathname === '/api/amap/status') {
    storedKey(key => sendJson(res, 200, { ok: true, hasKey: !!key }));
    return;
  }
  const m = req.url.match(/^\/api\/amap\/(walking|driving|bicycling)/);
  if (m) {
    proxyAmap(req, res, m[1]);
    return;
  }
  if (u.pathname.startsWith('/api/dev/')) {
    if (PUBLIC_MODE) { sendJson(res, 403, { ok: false, info: '公开环境不提供开发者接口' }); return; }
    if (u.pathname === '/api/dev/ping') { sendJson(res, 200, { ok: true }); return; }
    if (u.pathname === '/api/dev/read') { handleDevRead(res, u.searchParams.get('name')); return; }
    if (u.pathname === '/api/dev/save') { handleDevSave(req, res, u.searchParams.get('name')); return; }
  }

  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  // 开发者工具与 Key 文件不对外提供（Key 只在服务端读取，用于代调高德接口）
  if (urlPath === '/dev.html' || urlPath === '/dev' || urlPath === '/assets/amapkey.json'
    || urlPath === '/server.js' || urlPath === '/启动.bat') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }
  const file = path.join(ROOT, path.normalize(urlPath));
  if (!file.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('403');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  });
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.log(`端口 ${PORT} 已被占用，可能已经启动过，直接访问 http://localhost:${PORT}`);
  } else {
    console.log('启动失败：' + err.message);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('珞珈导航已启动，端口 ' + PORT);
  if (PUBLIC_MODE) {
    console.log('管理员令牌：' + ADMIN_TOKEN + '（到 /admin 填入高德 Key，令牌不必外传）');
    return;   // 线上环境由平台访问，不弹本机浏览器
  }
  try {
    spawn('cmd.exe', ['/c', 'start', '', `http://localhost:${PORT}`], {
      detached: true, stdio: 'ignore', windowsHide: true
    }).unref();
  } catch (e) {
    console.log('请手动在浏览器打开：http://localhost:' + PORT);
  }
});
