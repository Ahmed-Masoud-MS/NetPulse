'use strict';
/* NetPulse - home network & PC monitor. Data comes from /data.json (rebuilt every 2 minutes by the
   collector) and /api/live (quick reading every 5 seconds) served by the local NetPulse service. */

// The Mac service adds data-os="mac" to the page (and loads mac.js and mac.css). Without it this is the Windows app.
const MAC = document.documentElement.dataset.os === 'mac', PC = MAC ? 'Mac' : 'PC';
const RANGES = { '6h': 6*3600e3, '24h': 24*3600e3, '7d': 7*24*3600e3 };
const RANGE_NAME = { '6h': '6 hours', '24h': '24 hours', '7d': '7 days' };
const LIMIT = 16384, HIGH = 5000;
const EVT = {
  4231: { label: 'TCP ports ran out', sev: 'crit', proto: 'tcp' },
  4266: { label: 'UDP ports ran out', sev: 'crit', proto: 'udp' },
  4227: { label: 'TCP port reuse blocked', sev: 'warn', proto: 'tcp' }
};
const FRIENDLY = {
  msedge: 'Microsoft Edge', msedgewebview2: 'Edge WebView (Teams, Outlook, apps)', chrome: 'Google Chrome',
  nvcontainer: 'NVIDIA app', svchost: 'Windows services',
  OneDrive: 'OneDrive', 'OneDrive.Sync.Service': 'OneDrive sync', 'ms-teams': 'Microsoft Teams', msrdc: 'Remote Desktop',
  System: 'Windows system', obs64: 'OBS Studio', firefox: 'Firefox', Code: 'VS Code', node: 'Node.js',
  gamingservicesnet: 'Xbox / Store downloads', 'WinStore.App': 'Microsoft Store', Idle: 'Closed (waiting)',
  'Memory Compression': 'Windows memory compression', Taskmgr: 'Task Manager', explorer: 'File Explorer',
  powershell: 'PowerShell (incl. NetPulse)', Windows365: 'Windows App (remote PC)', dwm: 'Windows display', MsMpEng: 'Microsoft Defender',
  MoUsoCoreWorker: 'Windows Update', TiWorker: 'Windows Update installer',
  gamingservices: 'Xbox Gaming Services', XboxPcAppFT: 'Xbox app'
};

/* ---------- helpers ---------- */
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtN = n => n == null || isNaN(n) ? '–' : Math.round(n).toLocaleString();
const fmt1 = n => n == null || isNaN(n) ? '–' : (Math.round(n * 10) / 10).toLocaleString();
const fmtFull = t => t.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmtTime = t => t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDay = t => t.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
const fmtTick = (t, span) => span <= 26*3600e3 ? fmtTime(t) : t.toLocaleDateString([], { month: 'short', day: 'numeric' });
const fmtMB = mb => mb == null ? '–' : mb >= 1000 ? (mb/1000).toFixed(mb >= 10000 ? 1 : 2) + ' GB' : (mb >= 10 ? Math.round(mb) : mb.toFixed(1)) + ' MB';
const friendly = k => FRIENDLY[k] || (/^CodeSetup/i.test(k) ? 'VS Code updater' : /^pid\d+$/.test(k) ? 'System process' : k);
const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : null;
const sum = a => a.reduce((s, v) => s + v, 0);
const clamp = v => Math.max(0, Math.min(100, v));
const pad = n => String(n).padStart(2, '0');
const isoLocal = t => `${t.getFullYear()}-${pad(t.getMonth()+1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`;
const toDate = s => new Date(String(s).replace(' ', 'T'));
const grade = v => v == null ? 'info' : v >= 80 ? 'good' : v >= 60 ? 'warn' : 'crit';
function ago(t){ const m = Math.round((Date.now() - t)/60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m/60) + ' h ago' : Math.round(m/1440) + ' d ago'; }
function niceStep(v){ if (v <= 0) return 1; const p = Math.pow(10, Math.floor(Math.log10(v))); const f = v/p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p; }
function topOf(apps){ let best = null; for (const [k, v] of Object.entries(apps || {})) if (!best || v > best[1]) best = [k, v]; return best; }
function parseApps(s){
  const m = {};
  (s || '').split(',').forEach(p => { const i = p.lastIndexOf('='); if (i < 0) return;
    const k = p.slice(0, i).trim(), v = parseInt(p.slice(i+1), 10); if (k && !isNaN(v)) m[k] = (m[k] || 0) + v; });
  return m;
}
let toastTimer;
function toast(msg){ const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4500); }

/* ---------- settings & UI state ---------- */
const S = { plan: 70, theme: 'auto', notify: false };
try { Object.assign(S, JSON.parse(localStorage.getItem('np-settings') || '{}')); } catch (e) {}
const ui = { tab: 'overview', range: '24h', app: 'cpu' };
try { Object.assign(ui, JSON.parse(localStorage.getItem('np-ui') || '{}')); } catch (e) {}
// collection settings kept by the local service (changed on the Data page)
let CFG = { interval: 2, speedEvery: 120, scanEvery: 30, usageEvery: 15, keepMonths: 12, capGB: 0, cycleDay: 1, capAlert: 80, cableVia: 'router', pausedUntil: '' };
const isPaused = () => CFG.pausedUntil === 'forever' || (CFG.pausedUntil && new Date(CFG.pausedUntil) > new Date());
const gapMs = () => Math.max(6, CFG.interval * 2.5) * 60e3, staleMs = () => (CFG.interval * 2 + 6) * 60e3;
const everyText = m => m >= 60 ? (m === 60 ? 'hour' : m / 60 + ' hours') : m + ' minutes';
async function loadConfig(){ try { const r = await fetch('/api/config', { cache: 'no-store' }); if (r.ok) { Object.assign(CFG, await r.json()); document.dispatchEvent(new Event('np-config')); if (D) { ingest(D); renderAll(); } } } catch (e) {} }
const hashTab = location.hash.slice(1);
if (['overview', 'internet', 'data', 'pc', 'devices', 'tools', 'history'].includes(hashTab)) ui.tab = hashTab;
if (!RANGES[ui.range]) ui.range = '24h';
const saveSettings = () => { try { localStorage.setItem('np-settings', JSON.stringify(S)); } catch (e) {} };
const saveUi = () => { try { localStorage.setItem('np-ui', JSON.stringify(ui)); } catch (e) {} };
function applyTheme(){ const r = document.documentElement; if (S.theme === 'auto') r.removeAttribute('data-theme'); else r.setAttribute('data-theme', S.theme); }
applyTheme();

/* ---------- data ---------- */
let D = null, entries = [], recs = [], outages = [], portEvents = [], wifiEvents = [], markers = [], manualPts = [], generated = new Date(0), last = null, lastRec = null;
// drops where even the router stopped answering happen on the local link: this computer's Wi-Fi, its cable, or a Wi-Fi extender it is cabled to
const LINK_NAME = { wifi: 'Wi-Fi link', cable: 'Cable link', extender: 'Extender Wi-Fi link' };
const causeShort = o => o.router ? LINK_NAME[o.via] : 'Internet provider';
const causeLong = o => o.router ? (o.via === 'wifi' ? `Wi-Fi link: this ${PC} lost its Wi-Fi connection to the router`
  : o.via === 'cable' ? `Cable link: this ${PC} could not reach the router (cable, port or router)`
  : 'Extender Wi-Fi link: the extender lost its wireless connection to the main router') : 'Internet provider: router fine, internet unreachable';
const RE = /^(!!! HIGH )?(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s+TCP=(\d+) UDP=(\d+) TimeWait=(\d+) \| TCP apps: (.*?) \| UDP apps: (.*?) \| TimeWait to: (.*)$/;

let PLATFORM = 'windows';
let naps = [];                  // times this computer was asleep or off (Mac only, stays empty on Windows)
const napIn = (a, b) => naps.find(n => n.from < b && n.to > a);
function ingest(j){
  D = j;
  PLATFORM = j.platform || 'windows';
  $('footDir').textContent = j.dataDir ? ` (${j.dataDir})` : '';
  const old = (j.lines || []).map(l => { const m = RE.exec(l); if (!m) return null;
    return { t: toDate(m[2]), tcp: +m[3], udp: +m[4], tw: +m[5], tcpApps: parseApps(m[6]), udpApps: parseApps(m[7]) }; }).filter(Boolean);
  const neu = (j.records || []).map(r => ({
    t: toDate(r.t), tcp: r.tcp, udp: r.udp, tw: r.tw, tcpApps: r.tcpApps || {}, udpApps: r.udpApps || {},
    ping: r.ping || null, dns: r.dns, rx: r.rx, tx: r.tx, rxMB: r.rxMB, txMB: r.txMB, rxPeak: r.rxPeak, txPeak: r.txPeak,
    speed: r.speed || null, vm: r.vm, vmApp: r.vmApp, link: r.link, sys: r.sys || null, conn: r.conn || 'wired', wifi: r.wifi || null,
    alerts: r.alerts || [], devicesOnline: r.devicesOnline, v: r.v, span: r.span, vpn: r.vpn
  }));
  entries = old.concat(neu).sort((a, b) => a.t - b.t);
  naps = (j.asleep || []).map(n => ({ from: +toDate(n.from), to: +toDate(n.to), kind: n.kind }));
  if (MAC) macRecords(entries);
  recs = entries.filter(e => e.ping);
  outages = [];
  recs.forEach(r => [].concat(r.ping.outages || []).forEach(o => outages.push({ t: toDate(o.start), secs: o.secs, router: !!o.router, ongoing: !!o.ongoing, via: r.conn === 'wifi' ? 'wifi' : CFG.cableVia === 'extender' ? 'extender' : 'cable' })));
  wifiEvents = []; const seen = new Set();
  recs.forEach(r => [].concat((r.wifi && r.wifi.events) || []).forEach(e => { const k = e.t + e.kind; if (seen.has(k)) return; seen.add(k);
    wifiEvents.push({ t: toDate(e.t), kind: e.kind || 'disconnected', reason: e.reason || '' }); }));
  wifiEvents.sort((a, b) => a.t - b.t);
  portEvents = (j.events || []).map(e => ({ t: new Date(e.time), id: e.id })).filter(e => EVT[e.id]).sort((a, b) => a.t - b.t);
  markers = outages.map(o => ({ t: o.t, html: `▲ Internet dropped ${o.secs}s${o.ongoing ? '+' : ''} · ${fmtTime(o.t)}<br><span class="muted">${esc(causeShort(o))}</span>` }))
    .concat(wifiEvents.map(e => ({ t: e.t, html: `▲ Wi-Fi ${esc(e.kind)} · ${fmtTime(e.t)}<br><span class="muted">${esc(e.reason || 'no reason given')}</span>` })))
    .concat(portEvents.filter(e => EVT[e.id].sev === 'crit').map(e => ({ t: e.t, html: `▲ ${EVT[e.id].label} · ${fmtTime(e.t)}<br><span class="muted">An app on this PC opened too many connections</span>` })))
    .sort((a, b) => a.t - b.t);
  const manualFromFile = (j.manual || []).map(m => ({ t: toDate(m.t), speed: { down: m.down, server: m.server, ping: m.ping }, manual: true }));
  const fileTimes = new Set(manualFromFile.map(m => +m.t));
  manualPts = manualFromFile.concat(manualPts.filter(m => !fileTimes.has(+m.t) && m.t > generated)).sort((a, b) => a.t - b.t);
  generated = new Date(j.generatedAt);
  last = entries[entries.length - 1]; lastRec = recs[recs.length - 1];
}
const nowRef = () => Math.max(Date.now(), +generated);
const inRange = list => { const from = nowRef() - RANGES[ui.range]; return list.filter(x => x.t >= from); };
const allSpeeds = () => entries.filter(e => e.speed).map(e => ({ t: e.t, speed: e.speed, manual: false })).concat(manualPts).sort((a, b) => a.t - b.t);
const critPorts = list => list.filter(e => EVT[e.id].sev === 'crit');

async function loadData(){
  try {
    const r = await fetch('/data.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (D && j.generatedAt === D.generatedAt) { renderBanner(); return; }
    ingest(j); renderAll();
  } catch (e) {
    if (!D) { $('banner').hidden = false; $('banner').textContent = "Can't load data yet. The NetPulse service may still be starting. It will retry automatically."; }
  }
}

/* ---------- scores & verdict ---------- */
function computeScores(){
  const rs = inRange(recs), sp = inRange(allSpeeds()).map(p => p.speed.down), peaks = rs.map(r => r.rxPeak).filter(v => v != null);
  const best = Math.max(0, ...sp, ...peaks), typical = sp.length ? mean(sp) : null;
  const speed = sp.length || peaks.some(v => v > 1) ? clamp(Math.round(best / S.plan * 100)) : null;
  const outs = inRange(outages), ports = critPorts(inRange(portEvents)), drops = outs.length + ports.length;
  let stab = null, loss = null, jit = null, spikes = 0;
  if (rs.length) {
    loss = mean(rs.map(r => r.ping.netLoss)); jit = mean(rs.map(r => r.ping.netJit).filter(v => v != null)) || 0;
    spikes = sum(rs.map(r => r.ping.spikes || 0));
    stab = clamp(Math.round(100 - drops * 6 - loss * 6 - Math.max(0, jit - 15) - spikes / rs.length * 4));
  } else if (drops) stab = clamp(100 - drops * 6);
  const ss = rs.filter(r => r.sys && r.sys.cpuAvg != null);
  let pc = null, cpu = null, ramPk = null, gMax = null, thr = 0;
  if (ss.length) {
    cpu = mean(ss.map(r => r.sys.cpuAvg)); ramPk = Math.max(...ss.map(r => r.sys.ramPct || 0));
    const temps = ss.map(r => r.sys.gpu && r.sys.gpu.temp).filter(v => v != null); gMax = temps.length ? Math.max(...temps) : null;
    thr = ss.filter(r => (r.sys.cpuMax || 0) > 60 && r.sys.perfMin != null && r.sys.perfMin < 90).length;
    pc = clamp(Math.round(100 - Math.max(0, cpu - 40) * 1.2 - Math.max(0, ramPk - 80) * 2.5 - (gMax >= 83 ? 25 : gMax >= 75 ? 10 : 0) - thr * 5));
  }
  return { speed, best, typical, stab, drops, loss, jit, spikes, pc, cpu, ramPk, gMax, thr, outs, ports };
}

/* ---------- overview dashboard ---------- */
let firstPaint = true;
function ringWrap(size, stroke, value, g, center){
  const r = (size - stroke) / 2, c = 2 * Math.PI * r, off = value == null ? c : c * (1 - value / 100), h = size / 2;
  return `<div class="ringwrap" style="width:${size}px;height:${size}px">
    <svg class="ring ${g}${firstPaint ? ' anim' : ''}" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" style="--c:${c.toFixed(1)}" aria-hidden="true">
      <circle class="trk" cx="${h}" cy="${h}" r="${r}" stroke-width="${stroke}"/>
      <circle class="arc" cx="${h}" cy="${h}" r="${r}" stroke-width="${stroke}" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(-90 ${h} ${h})"/>
    </svg><div class="ring-center">${center}</div></div>`;
}
function renderHealth(sc){
  const parts = [sc.speed, sc.stab, sc.pc].filter(v => v != null);
  // one weak area pulls the overall score down: half average, half the weakest
  const overall = parts.length ? Math.round(mean(parts) * 0.5 + Math.min(...parts) * 0.5) : null, g = grade(overall);
  $('ringMain').innerHTML = ringWrap(150, 13, overall, g, `<div class="rc-num">${overall ?? '–'}</div><div class="rc-lbl">of 100</div>`);
  $('verdict').textContent = overall == null ? 'Collecting data…' : overall >= 80 ? 'All good' : overall >= 60 ? 'Some issues' : 'Needs attention';
  const rn = RANGE_NAME[ui.range], bits = [];
  bits.push(sc.drops ? `${sc.drops} drop${sc.drops > 1 ? 's' : ''} in the last ${rn}.` : `No drops in the last ${rn}.`);
  if (sc.speed != null) bits.push(`Best speed ${fmt1(sc.best)} of ${S.plan} Mbps.`);
  if (sc.pc != null) bits.push(sc.pc >= 80 ? `${PC} running smoothly.` : sc.pc >= 60 ? `${PC} busy at times.` : `${PC} overloaded or hot.`);
  $('summary').textContent = overall == null ? 'Gathering the first measurements. This takes a few minutes.' : bits.join(' ');
  $('updated').textContent = D ? `Updated ${ago(generated)} · last ${rn}` : '';
  const mini = [
    ['Speed', sc.speed, sc.speed == null ? 'no reading yet' : `best ${fmt1(sc.best)} Mbps`],
    ['Stability', sc.stab, sc.stab == null ? 'waiting' : `${sc.drops} drop${sc.drops === 1 ? '' : 's'} · ${fmt1(sc.loss ?? 0)}% loss`],
    [`This ${PC}`, sc.pc, sc.pc == null ? 'waiting' : `CPU ${fmtN(sc.cpu)}% · RAM ${fmtN(sc.ramPk)}%`]
  ];
  $('rings').innerHTML = mini.map(([l, v, s]) => `<div class="mini-ring">${ringWrap(58, 6, v, grade(v), `<div class="rc-num sm">${v ?? '–'}</div>`)}
    <div style="min-width:0"><div class="mr-label">${l}</div><div class="mr-sub">${s}</div></div></div>`).join('');
}
function drawGauge(testing){
  const sp = allSpeeds(), lastSp = sp[sp.length - 1], v = lastSp ? lastSp.speed.down : null;
  const best = Math.max(0, ...inRange(recs).map(r => r.rxPeak || 0), ...inRange(sp).map(p => p.speed.down));
  const pct = v == null ? 0 : Math.min(1, v / S.plan), bestPct = Math.min(1, best / S.plan);
  const g = v == null ? 'info' : pct >= .8 ? 'good' : pct >= .5 ? 'warn' : 'crit';
  const cx = 120, cy = 122, r = 96, arc = `M${cx - r},${cy} A${r},${r} 0 0 1 ${cx + r},${cy}`;
  let ticks = '';
  for (let i = 0; i <= 10; i++) { const a = i / 10 * Math.PI, c = Math.cos(a), s = Math.sin(a), r1 = r - 13, r2 = r - (i % 5 ? 19 : 25);
    ticks += `<line x1="${(cx - r1 * c).toFixed(1)}" y1="${(cy - r1 * s).toFixed(1)}" x2="${(cx - r2 * c).toFixed(1)}" y2="${(cy - r2 * s).toFixed(1)}" class="gtick"/>`; }
  const bx = cx - r * Math.cos(bestPct * Math.PI), by = cy - r * Math.sin(bestPct * Math.PI);
  $('gauge').innerHTML = `<path d="${arc}" class="gtrk"/><path d="${arc}" class="garc ${g}" pathLength="100" stroke-dasharray="${(pct * 100).toFixed(1)} 100"/>${ticks}
    ${best > 0 ? `<circle cx="${bx.toFixed(1)}" cy="${by.toFixed(1)}" r="6" class="gbest"><title>Best seen ${fmt1(best)} Mbps</title></circle>` : ''}
    <g class="needle${testing ? ' testing' : ''}" style="transform:rotate(${(pct * 180).toFixed(1)}deg)"><line x1="${cx}" y1="${cy}" x2="${cx - r + 30}" y2="${cy}"/><circle cx="${cx}" cy="${cy}" r="7"/></g>
    <text x="${cx - r}" y="${cy + 20}" class="glbl" text-anchor="middle">0</text><text x="${cx + r}" y="${cy + 20}" class="glbl" text-anchor="middle">${S.plan}</text>`;
  if (testing) { $('gaugeVal').innerHTML = 'Testing<small>…</small>'; $('gaugeSub').textContent = 'Downloading for 5 seconds'; return; }
  $('gaugeVal').innerHTML = v == null ? '–' : `${fmt1(v)}<small> Mbps</small>`;
  $('gaugeSub').textContent = v == null ? 'No speed check yet' : `${Math.round(pct * 100)}% of your ${S.plan} Mbps plan · ${lastSp.manual ? 'manual' : 'auto'}, ${fmtTime(lastSp.t)}`;
  $('gaugeBest').innerHTML = best > 0 ? `<i></i>Best seen ${fmt1(best)} Mbps (last ${RANGE_NAME[ui.range]})` : '';
}
function miniSpark(svg, tip, pts, fmtV){
  const W = svg.clientWidth || 240, H = 48; svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.innerHTML = '';
  if (!pts.length) return;
  const x1 = nowRef(), x0 = Math.min(+pts[0].t, x1 - 30*60e3), hi = Math.max(...pts.map(p => p.v)) * 1.18 || 1;
  const X = t => (t - x0) / (x1 - x0) * W, Y = v => H - 3 - v / hi * (H - 10);
  const segs = []; let cur = [];
  pts.forEach((p, i) => { if (i && p.t - pts[i-1].t > gapMs()) { segs.push(cur); cur = []; } cur.push(p); });
  if (cur.length) segs.push(cur);
  segs.forEach(s => {
    if (s.length === 1) { el('circle', { cx: X(s[0].t), cy: Y(s[0].v), r: 2.5, class: 'ms-dot' }, svg); return; }
    el('path', { d: `M${X(s[0].t).toFixed(1)},${H} ` + s.map(p => `L${X(p.t).toFixed(1)},${Y(p.v).toFixed(1)}`).join(' ') + ` L${X(s[s.length-1].t).toFixed(1)},${H} Z`, class: 'ms-area' }, svg);
    el('path', { d: s.map((p, i) => (i ? 'L' : 'M') + X(p.t).toFixed(1) + ',' + Y(p.v).toFixed(1)).join(''), class: 'ms-line' }, svg);
  });
  const cross = el('line', { y1: 0, y2: H, class: 'ms-cross', visibility: 'hidden' }, svg), dot = el('circle', { r: 4, class: 'ms-dot', visibility: 'hidden' }, svg);
  svg.onpointermove = ev => {
    const r = svg.getBoundingClientRect(), t = x0 + (ev.clientX - r.left) / r.width * (x1 - x0);
    let best = pts[0]; for (const p of pts) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
    const x = X(best.t); cross.setAttribute('x1', x); cross.setAttribute('x2', x); dot.setAttribute('cx', x); dot.setAttribute('cy', Y(best.v));
    cross.setAttribute('visibility', 'visible'); dot.setAttribute('visibility', 'visible');
    tip.hidden = false; tip.textContent = `${fmtTime(best.t)} · ${fmtV(best.v)}`;
    tip.style.left = Math.min(r.width - tip.offsetWidth / 2 - 4, Math.max(tip.offsetWidth / 2 + 4, x / W * r.width)) + 'px';
  };
  svg.onpointerleave = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); };
}
function renderKpis(){
  const ser = get => inRange(recs).map(r => ({ t: r.t, v: get(r) })).filter(p => p.v != null && !isNaN(p.v));
  const lastV = a => a.length ? a[a.length - 1].v : null, avgV = a => mean(a.map(p => p.v)), maxV = a => a.length ? Math.max(...a.map(p => p.v)) : null;
  const rx = ser(r => r.rxPeak), ping = ser(r => r.ping.netAvg), loss = ser(r => r.ping.netLoss), data = ser(r => r.rxMB != null ? r.rxMB + (r.txMB || 0) : null);
  const cpu = ser(r => r.sys ? r.sys.cpuAvg : null), ram = ser(r => r.sys ? r.sys.ramPct : null), gpu = ser(r => r.sys && r.sys.gpu ? r.sys.gpu.temp : null);
  const sig = ser(r => r.wifi ? (r.wifi.sigAvg ?? r.wifi.signal) : null), wl = lastRec && lastRec.wifi;
  const tot = sum(data.map(p => p.v)), s = lastRec && lastRec.sys;
  const cards = [
    ['Download', rx, fmt1(lastV(rx)), 'Mbps', `best ${fmt1(maxV(rx))} Mbps`, v => fmt1(v) + ' Mbps'],
    ['Ping', ping, fmtN(lastV(ping)), 'ms', `average ${fmtN(avgV(ping))} ms`, v => fmtN(v) + ' ms'],
    ['Packet loss', loss, fmt1(lastV(loss)), '%', `average ${fmt1(avgV(loss))}% · max ${fmt1(maxV(loss))}%`, v => fmt1(v) + '%'],
    ['Data used', data, tot >= 1000 ? (tot / 1000).toFixed(2) : fmtN(tot), tot >= 1000 ? 'GB' : 'MB', `in the last ${RANGE_NAME[ui.range]}`, v => fmtMB(v)],
    ['CPU', cpu, fmtN(lastV(cpu)), '%', `average ${fmtN(avgV(cpu))}% · peak ${fmtN(maxV(cpu))}%`, v => fmtN(v) + '%'],
    ['Memory', ram, fmtN(lastV(ram)), '%', s && s.ramUsedGB ? `${fmt1(s.ramUsedGB)} of ${fmt1(s.ramTotalGB)} GB` : '', v => fmtN(v) + '%'],
    PLATFORM === 'mac'
      ? ['Battery', ser(r => r.sys && r.sys.battery ? r.sys.battery.pct : null), fmtN(s && s.battery ? s.battery.pct : null), '%', s && s.battery ? esc(s.battery.state || '') : 'no battery', v => fmtN(v) + '%']
      : ['GPU temperature', gpu, fmtN(lastV(gpu)), '°C', `max ${fmtN(maxV(gpu))} °C`, v => fmtN(v) + ' °C'],
    ['Wi-Fi signal', sig, fmtN(lastV(sig)), '%', wl ? `${esc(wl.band || '')} · ch ${wl.ch ?? '–'} · ${fmtN(wl.rx)} Mbps` : 'not on Wi-Fi', v => fmtN(v) + '%']
  ];
  if (MAC) macCards(cards, ser);
  $('kpis').innerHTML = cards.map(([label, pts, big, unit, sub]) => `<div class="card kpi"><div class="kpi-top"><span class="kpi-label">${label}</span></div>
    <div class="kpi-val">${pts.length ? big : '–'}<small> ${pts.length ? unit : ''}</small></div><div class="kpi-sub">${pts.length ? sub : 'waiting for data'}</div>
    <div class="kpi-spark"><svg preserveAspectRatio="none" aria-hidden="true"></svg><div class="kpi-tip" hidden></div></div></div>`).join('');
  $('kpis').querySelectorAll('.kpi').forEach((c, i) => miniSpark(c.querySelector('svg'), c.querySelector('.kpi-tip'), cards[i][1], cards[i][5]));
}
const fmtDur = s => s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)}h ${Math.round(s % 3600 / 60)}m`;
function drawStrip(){
  const x1 = nowRef(), x0 = x1 - RANGES[ui.range], N = { '6h': 72, '24h': 96, '7d': 84 }[ui.range], B = (x1 - x0) / N;
  const bk = Array.from({ length: N }, (_, i) => ({ t0: x0 + i * B, recs: [], outs: [], ports: [], wev: [] }));
  const put = (list, key) => list.forEach(x => { const i = Math.floor((x.t - x0) / B); if (i >= 0 && i < N) bk[i][key].push(x); });
  put(inRange(recs), 'recs'); put(inRange(outages), 'outs'); put(critPorts(inRange(portEvents)), 'ports'); put(inRange(wifiEvents), 'wev');
  let mon = 0, down = 0;
  bk.forEach(b => {
    b.loss = b.recs.length ? mean(b.recs.map(r => r.ping.netLoss)) : null;
    b.ping = b.recs.length ? mean(b.recs.map(r => r.ping.netAvg).filter(v => v != null)) : null;
    b.spikes = sum(b.recs.map(r => r.ping.spikes || 0));
    b.st = b.outs.length || b.ports.length || b.wev.length ? 'crit' : !b.recs.length ? (napIn(b.t0, b.t0 + B) ? 'sleep' : 'none') : (b.loss > 1 || b.ping > 120 || b.spikes > 3 * b.recs.length) ? 'warn' : 'good';
    const ws = b.recs.map(r => r.wifi && r.wifi.signal).filter(v => v != null); b.sig = ws.length ? mean(ws) : null;
    mon += sum(b.recs.map(r => r.span ?? 60 * CFG.interval)); down += sum(b.outs.map(o => o.secs));          // one check stands for one interval
  });
  const rs = inRange(recs), outs = inRange(outages);
  const st = (l, v, u) => `<div class="tl-stat"><div class="l">${l}</div><div class="v">${v}<small>${u ? ' ' + u : ''}</small></div></div>`;
  $('tlStats').innerHTML = rs.length ? st('Longest drop', outs.length ? Math.max(...outs.map(o => o.secs)) : 0, 's') +
    st('Average ping', fmtN(mean(rs.map(r => r.ping.netAvg).filter(v => v != null))), 'ms') +
    st('Packet loss', fmt1(mean(rs.map(r => r.ping.netLoss))), '%') +
    st('Lag spikes', fmtN(sum(rs.map(r => r.ping.spikes || 0))), '> 150 ms') : '';
  const up = mon ? Math.max(0, 100 - down / mon * 100) : null;
  $('uptimeBig').innerHTML = up == null ? '' : `<div class="up-num">${up >= 99.995 ? '100' : up.toFixed(up >= 99 ? 2 : 1)}%</div><div class="up-lbl">uptime</div>`;
  $('uptimeDesc').textContent = mon ? `Monitored ${fmtDur(mon)} in the last ${RANGE_NAME[ui.range]} · ${down ? fmtDur(down) + ' without internet' : 'no downtime'}` : 'Waiting for data';
  $('strip').innerHTML = bk.map((b, i) => `<span class="sb ${b.st}" data-i="${i}"></span>`).join('');
  const span = x1 - x0;
  $('stripAxis').innerHTML = `<span>${fmtTick(new Date(x0), span)}</span><span>${fmtTick(new Date(x0 + span / 2), span)}</span><span>now</span>`;
  const tip = $('stripTip'), card = tip.parentElement;
  $('strip').onpointermove = ev => {
    const i = ev.target.dataset ? ev.target.dataset.i : null; if (i == null) { tip.hidden = true; return; }
    const b = bk[i], label = { good: 'Good', warn: 'Laggy', crit: 'Dropped', none: 'No data', sleep: (napIn(b.t0, b.t0 + B) || {}).kind === 'off' ? 'Turned off' : 'Asleep' }[b.st];
    tip.innerHTML = `<div class="tt-time">${fmtFull(new Date(b.t0))} – ${fmtTime(new Date(b.t0 + B))}</div>` + row('box st-' + b.st, 'Status', label) +
      (b.ping != null ? row('', 'Average ping', fmtN(b.ping) + ' ms') + row('', 'Packet loss', fmt1(b.loss) + '%') : '') +
      (b.sig != null ? row('', 'Wi-Fi signal', fmtN(b.sig) + '%') : '') +
      (b.outs.length ? row('', 'Drops', `${b.outs.length} (${sum(b.outs.map(o => o.secs))}s)`) : '') + (b.ports.length ? row('', 'Ports ran out', b.ports.length) : '') +
      (b.wev.length ? row('', 'Wi-Fi disconnects', b.wev.length) : '');
    tip.hidden = false;
    const cr = card.getBoundingClientRect(), px = ev.clientX - cr.left, tw = tip.offsetWidth;
    tip.style.left = Math.max(8, Math.min(cr.width - tw - 8, px - tw / 2)) + 'px';
    tip.style.top = (ev.target.getBoundingClientRect().top - cr.top - tip.offsetHeight - 8) + 'px';
  };
  $('strip').onpointerleave = () => { tip.hidden = true; };
}
function drawDonut(sc){
  const isp = sc.outs.filter(o => !o.router).length, lan = sc.outs.filter(o => o.router).length, pc = sc.ports.length, tot = isp + lan + pc;
  $('donutDesc').textContent = `Last ${RANGE_NAME[ui.range]}`;
  if (!tot) { $('donut').innerHTML = `<div class="nodrops"><div class="big-ico"><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></div><div><b>No drops</b><div class="muted small">The connection held up the whole time.</div></div></div>`; return; }
  const cats = [['Internet provider', isp, 's1'], ['Link to the router', lan, 's2'], ['This PC (ports)', pc, 's3']].filter(c => !MAC || c[2] !== 's3');
  const size = 148, stroke = 22, r = (size - stroke) / 2, C = 2 * Math.PI * r, h = size / 2, nz = cats.filter(c => c[1]).length;
  let acc = 0;
  const segs = cats.filter(c => c[1]).map(([name, n, cls]) => {
    const len = n / tot * C, gap = nz > 1 ? 3 : 0;
    const s = `<circle class="dseg ${cls}" cx="${h}" cy="${h}" r="${r}" stroke-width="${stroke}" stroke-dasharray="${Math.max(0.1, len - gap).toFixed(1)} ${(C - len + gap).toFixed(1)}" stroke-dashoffset="${(-acc).toFixed(1)}" transform="rotate(-90 ${h} ${h})"><title>${name}: ${n} (${Math.round(n / tot * 100)}%)</title></circle>`;
    acc += len; return s;
  }).join('');
  $('donut').innerHTML = `<div class="donut-wrap"><div class="ringwrap" style="width:${size}px;height:${size}px"><svg class="donut-svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${segs}</svg>
    <div class="ring-center"><div class="rc-num" style="font-size:30px">${tot}</div><div class="rc-lbl">drop${tot > 1 ? 's' : ''}</div></div></div>
    <ul class="dlegend">${cats.map(([name, n, cls]) => `<li><i class="sw box ${cls}"></i>${name}<b>${n}</b><span class="pct">${Math.round(n / tot * 100)}%</span></li>`).join('')}</ul></div>`;
}
const firstSentence = h => { const m = h.match(/^(.*?\.)(\s|$)/); return m ? m[1] : h; };
function renderInsights(items){
  const order = { crit: 0, warn: 1, good: 2, info: 3 };
  const top = items.slice().sort((a, b) => order[a[0]] - order[b[0]]).slice(0, 4);
  $('insights').innerHTML = top.length ? top.map(([s, h]) => `<li class="${s}"><span class="ico"></span><span>${firstSentence(h)}</span></li>`).join('') : '<li class="info"><span class="ico"></span>Gathering data…</li>';
}
function renderFeed(){
  const groups = [];
  outages.slice().sort((a, b) => a.t - b.t).forEach(o => {
    const g = groups[groups.length - 1];
    if (g && o.t - g.end < 5*60e3) { g.items.push(o); g.end = +o.t + o.secs * 1000; } else groups.push({ t: o.t, end: +o.t + o.secs * 1000, items: [o] });
  });
  const ev = groups.map(g => { const n = g.items.length, secs = sum(g.items.map(o => o.secs)), home = g.items.filter(o => o.router).length >= n / 2;
      return { t: new Date(g.end), sev: 'crit', title: n === 1 ? `Internet dropped for ${secs}s` : `${n} drops in ${Math.max(1, Math.round((g.end - g.t) / 60000))} min`,
        sub: `${home ? LINK_NAME[g.items[0].via] + ' (router not answering)' : 'Internet provider'}${n > 1 ? ` · ${secs}s offline in total` : ''}` }; })
    .concat(wifiEvents.map(e => ({ t: e.t, sev: 'warn', title: `Wi-Fi ${e.kind}`, sub: e.reason || 'Reported by Windows' })))
    .concat(critPorts(portEvents).map(e => ({ t: e.t, sev: 'crit', title: EVT[e.id].label, sub: 'An app on this PC opened too many connections' })))
    .concat(allSpeeds().map(p => ({ t: p.t, sev: p.speed.down >= S.plan * .8 ? 'good' : p.speed.down >= S.plan * .5 ? 'warn' : 'crit',
      title: `Speed check: ${fmt1(p.speed.down)} Mbps`, sub: `${Math.round(p.speed.down / S.plan * 100)}% of plan · ${p.manual ? 'manual' : 'automatic'}` })))
    .sort((a, b) => b.t - a.t).slice(0, 6);
  $('feed').innerHTML = ev.length ? ev.map(e => `<li class="${e.sev}"><span class="ico"></span><div class="feed-main"><div class="feed-title">${esc(e.title)}</div><div class="feed-sub">${esc(e.sub)}</div></div>
    <div class="feed-time" title="${fmtFull(e.t)}">${ago(e.t)}</div></li>`).join('') : '<li class="info"><span class="ico"></span>No events yet.</li>';
}
function renderBusy(){
  const s = lastRec && lastRec.sys;
  if (!s || !s.topCpu || !Object.keys(s.topCpu).length) { $('busy').innerHTML = '<p class="muted">Waiting for data…</p>'; return; }
  const rows = Object.entries(s.topCpu).slice(0, 5), max = Math.max(1, ...rows.map(r => r[1])), tr = topOf(s.topRam);
  $('busy').innerHTML = rows.map(([k, v]) => `<div class="busy-row"><span class="busy-name" title="${esc(k)}">${esc(friendly(k))}</span>
      <span class="app-bar"><span style="width:${(v / max * 100).toFixed(1)}%"></span></span><span class="busy-val">${fmt1(v)}%</span></div>`).join('') +
    `<div class="muted small mt">CPU share, last 2 minutes${tr ? ` · most memory: <b>${esc(friendly(tr[0]))}</b> (${fmtMB(tr[1])})` : ''}</div>`;
}
function renderOverview(sc){
  renderHealth(sc); drawGauge(false); renderKpis(); drawStrip(); drawDonut(sc);
  renderInsights(renderDiag(sc)); renderFeed(); renderBusy(); drawSpark();
  firstPaint = false;
}

function renderStatus(){
  let sev = 'good', text = 'Online';
  const p = lastRec && lastRec.ping, conn = last ? Math.max(last.tcp, last.udp) : 0;
  const liveDown = live.available && live.fails >= 2;
  if (liveDown) { sev = 'crit'; text = 'Offline'; }
  else if (!D) { sev = 'info'; text = 'Loading…'; }
  else if (isPaused()) { sev = 'warn'; text = 'Paused'; }
  else if (Date.now() - generated > staleMs()) { sev = 'warn'; text = 'Not collecting'; }
  else if (p && (p.longestDown >= 10 || p.netLoss >= 20)) { sev = 'crit'; text = 'Dropping'; }
  else if (conn >= 12000) { sev = 'crit'; text = 'Ports nearly full'; }
  else if (p && (p.netLoss > 2 || p.netAvg > 150 || p.netJit > 40)) { sev = 'warn'; text = 'Unstable'; }
  else if (live.available && live.pts.length && live.pts[live.pts.length - 1].ping > 150) { sev = 'warn'; text = 'Laggy'; }
  const st = $('status'); st.className = 'pill ' + sev; st.lastElementChild.textContent = text;
}
function renderBanner(){
  const b = $('banner');
  if (isPaused()) { b.hidden = false; b.textContent = `Collection is paused${CFG.pausedUntil === 'forever' ? '' : ' until ' + fmtFull(new Date(CFG.pausedUntil))}. Resume it on the Data page.`; }
  else if (D && Date.now() - generated > staleMs()) { b.hidden = false; b.textContent = `The data is ${ago(generated).replace(' ago', '')} old. The background monitor may be stopped (it only runs while you're signed in).`; }
  else b.hidden = true;
}

/* ---------- diagnosis ---------- */
function renderDiag(sc){
  const rs = inRange(recs), items = [], rn = RANGE_NAME[ui.range];
  if (!rs.length) items.push(['info', 'Collecting data. Connection quality appears within a few minutes; the first speed check soon after. Or press <b>Run speed check</b>.']);
  const sp = inRange(allSpeeds()).map(p => p.speed.down);
  if (sc.speed != null) {
    const s = sc.best >= S.plan * 0.8 ? 'good' : sc.best >= S.plan * 0.5 ? 'warn' : 'crit';
    items.push([s, `<b>Speed:</b> fastest seen <b>${fmt1(sc.best)} Mbps</b>, ${Math.round(sc.best / S.plan * 100)}% of your ${S.plan} Mbps plan.` +
      (sp.length ? ` Short speed checks average ${fmt1(mean(sp))} Mbps (single downloads read lower than big downloads).` : '') +
      (s === 'crit' ? ' Far below plan. Restart the router once; if it stays low, send the speed report (History tab) to your provider.' : s === 'warn' ? ' Below plan; worth watching over a few days.' : ' Close to plan.')]);
  }
  if (rs.length || sc.ports.length) {
    const isp = sc.outs.filter(o => !o.router).length, lan = sc.outs.filter(o => o.router).length, total = sc.drops;
    if (!total) items.push(['good', `<b>Drops:</b> none in the last ${rn}.`]);
    else {
      const parts = [];
      if (isp) parts.push(`<b>${isp}</b> from the internet provider`);
      if (lan) parts.push(`<b>${lan}</b> on the link between this ${PC} and the router`);
      if (sc.ports.length) parts.push(`<b>${sc.ports.length}</b> from this PC running out of ports`);
      const longest = sc.outs.length ? Math.max(...sc.outs.map(o => o.secs)) : 0;
      items.push(['crit', `<b>Drops:</b> ${total} in the last ${rn}: ${parts.join(', ')}.` + (longest ? ` Longest: ${longest} s.` : '') +
        (isp && isp >= lan && isp >= sc.ports.length ? ' Mostly the provider. Their times are in the Drops table.' :
         lan > isp && lan >= sc.ports.length ? ` Mostly the local link between this ${PC} and the router (see the Wi-Fi chart).` :
         sc.ports.length ? ' See which app was on top in the Drops table.' : '')]);
    }
  }
  if (rs.length) {
    const pa = mean(rs.map(r => r.ping.netAvg).filter(v => v != null));
    const bad = sc.loss > 2 || pa > 120 || sc.jit > 30, meh = sc.loss > 0.5 || pa > 80 || sc.jit > 15 || sc.spikes > rs.length;
    items.push([bad ? 'crit' : meh ? 'warn' : 'good', `<b>Quality:</b> ping ${fmtN(pa)} ms, jitter ${fmt1(sc.jit)} ms, loss ${fmt1(sc.loss)}%, ${fmtN(sc.spikes)} lag spike${sc.spikes === 1 ? '' : 's'}.` +
      (bad ? ' Calls and remote sessions will stutter.' : meh ? ' Mostly fine, with some laggy moments.' : ' Good for calls and remote work.')]);
    const counted = rs.filter(r => r.rxMB != null);
    if (counted.length) { const rx = sum(counted.map(r => r.rxMB)), tx = sum(counted.map(r => r.txMB || 0));
      items.push(['info', `<b>Data:</b> this ${PC} used <b>${fmtMB(rx + tx)}</b> in the last ${rn} (${fmtMB(rx)} down, ${fmtMB(tx)} up).`]); }
  }
  if (sc.pc != null && MAC) items.push(...macInsights(sc, rs, rn));
  else if (sc.pc != null) {
    const ss = rs.filter(r => r.sys && r.sys.cpuAvg != null);
    const sv = sc.cpu > 80 || sc.ramPk > 92 ? 'crit' : sc.cpu > 50 || sc.ramPk > 85 ? 'warn' : 'good';
    items.push([sv, `<b>PC:</b> CPU ${fmtN(sc.cpu)}% on average, memory up to ${fmtN(sc.ramPk)}%.` +
      (sv === 'crit' ? ' Overloaded. Close heavy apps (This PC → Top apps).' : sv === 'warn' ? ' Busy at times.' : ' Plenty of headroom.')]);
    const board = lastRec && lastRec.sys ? lastRec.sys.boardC : null;
    const hv = (sc.gMax != null && sc.gMax >= 83) || sc.thr > 2 ? 'crit' : (sc.gMax != null && sc.gMax >= 75) || sc.thr ? 'warn' : 'good';
    items.push([hv, `<b>Heat:</b> GPU up to ${sc.gMax != null ? sc.gMax + ' °C' : 'n/a'}, motherboard ${board != null ? fmt1(board) + ' °C' : 'n/a'}.` +
      (sc.thr ? ` The CPU slowed down under load ${sc.thr} time${sc.thr > 1 ? 's' : ''}. Clean dust from the fans and keep vents clear.` : hv === 'warn' ? ' Running warm.' : ' No sign of overheating.')]);
    if (sc.outs.length) {
      const hits = sc.outs.map(o => ss.find(r => r.t >= o.t && r.t - o.t < 4*60e3)).filter(Boolean);
      if (hits.length) { const busy = hits.filter(r => (r.sys.cpuMax || 0) > 90 || (r.sys.ramPct || 0) > 92).length;
        items.push([busy ? 'warn' : 'info', busy ? `<b>Drops vs PC load:</b> ${busy} of ${hits.length} drops happened while the PC was very busy.` :
          '<b>Drops vs PC load:</b> the PC was not under heavy load during the drops, so it is not causing them.']); }
    }
  }
  const w = lastRec && lastRec.wifi;
  if (lastRec && lastRec.conn === 'wifi' && w && w.signal != null) {
    const sig = w.sigMin != null ? Math.min(w.signal, w.sigMin) : w.signal, sv = sig >= 70 ? 'good' : sig >= 50 ? 'warn' : 'crit';
    const disc = inRange(wifiEvents).length;
    items.push([disc ? 'crit' : sv, `<b>Wi-Fi:</b> ${fmtN(w.signal)}% signal on ${esc(w.band || 'Wi-Fi')}${w.ch ? ` (channel ${w.ch})` : ''}, ${fmtN(w.rx)} Mbps link.` +
      (disc ? ` Windows reported ${disc} Wi-Fi disconnect${disc > 1 ? 's' : ''} in the last ${rn}.` : '') +
      (sv === 'crit' ? (MAC ? ' Weak: move closer to the router.' : ' Weak: move the USB adapter higher or closer to the router (a short USB extension cable helps).') : sv === 'warn' ? (MAC ? ' Fair; a spot closer to the router would help.' : ' Fair; a better spot for the adapter would help.') : ' Strong and stable.')]);
  } else if (lastRec && lastRec.link && /^100 /.test(lastRec.link)) items.push(['info', '<b>Link:</b> the network card connects at 100 Mbps, ' + (CFG.cableVia === 'extender' ? 'likely the Wi-Fi extender\'s port.' : 'the limit of the cable or the port at the other end.')]);
  $('diagFull').innerHTML = items.map(([s, h]) => `<li class="${s}"><span class="ico"></span><span>${h}</span></li>`).join('');
  return items;
}

/* ---------- tiles ---------- */
function tileHtml(tiles){
  return tiles.map(t => `<div class="card tile"><div class="label">${t.label}</div><div class="value">${t.value}</div><div class="note">${t.note || ''}</div>
    ${t.meter != null ? `<div class="meter"><span style="width:${Math.min(100, Math.max(1, t.meter * 100)).toFixed(1)}%"></span></div>` : ''}</div>`).join('');
}
function vmTile(){
  const on = lastRec && lastRec.vm > 0, app = lastRec && lastRec.vmApp;
  return { label: 'Remote session', value: lastRec ? (on ? 'Connected' : app ? 'Not connected' : 'Not open') : '–',
    note: lastRec ? (on ? 'session active' : app ? 'Windows App open; click Reconnect' : 'Windows App is closed') : '' };
}
function dataToday(){
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const today = recs.filter(r => r.t >= d0 && r.rxMB != null);
  return { n: today.length, rx: sum(today.map(r => r.rxMB)), tx: sum(today.map(r => r.txMB || 0)) };
}
function renderNetTiles(){
  const p = lastRec && lastRec.ping, lastSp = allSpeeds().slice(-1)[0], dt = dataToday();
  const d24 = nowRef() - 864e5;
  const drops24 = outages.filter(o => o.t >= d24).length + critPorts(portEvents).filter(e => e.t >= d24).length;
  $('netTiles').innerHTML = tileHtml([
    { label: 'Ping', value: p && p.netAvg != null ? fmtN(p.netAvg) + ' <small>ms</small>' : '–', note: p ? `worst ${p.netMax ?? '–'} ms · loss ${fmt1(p.netLoss)}%` : '' },
    { label: 'Last speed check', value: lastSp ? fmt1(lastSp.speed.down) + ' <small>Mbps</small>' : '–',
      note: lastSp ? `${Math.round(lastSp.speed.down / S.plan * 100)}% of ${S.plan} Mbps` : 'none yet', meter: lastSp ? lastSp.speed.down / S.plan : null },
    { label: 'Drops · 24 hours', value: String(drops24), note: drops24 ? 'see table below' : 'none' },
    (() => { const w = lastRec && lastRec.wifi;
      return lastRec && lastRec.conn === 'wifi' && w
        ? { label: 'Wi-Fi', value: fmtN(w.signal) + ' <small>% signal</small>', note: `${esc(w.band || '')} · ch ${w.ch ?? '–'} · ${fmtN(w.rx)} Mbps link`, meter: w.signal != null ? w.signal / 100 : null }
        : { label: 'Connection', value: lastRec ? 'Cable' : '–', note: lastRec && lastRec.link ? lastRec.link + ' link' : '' }; })(),
    { label: 'Open connections', value: last ? fmtN(last.tcp + last.udp) : '–',
      note: last ? `${(Math.max(last.tcp, last.udp) / LIMIT * 100).toFixed(1)}% of the port limit` : '', meter: last ? Math.max(last.tcp, last.udp) / LIMIT : null },
    MAC && !recs.some(r => r.vm || r.vmApp) ? null : vmTile()
  ].filter(Boolean));
}
function renderPcTiles(){
  const s = lastRec && lastRec.sys, g = s && s.gpu;
  const tempTag = (v, warm, hot) => v == null ? '' : v >= hot ? '<span class="tag crit">hot</span>' : v >= warm ? '<span class="tag warn">warm</span>' : '<span class="tag good">normal</span>';
  $('pcTiles').innerHTML = tileHtml([
    { label: 'CPU', value: s && s.cpuAvg != null ? fmtN(s.cpuAvg) + ' <small>%</small>' : '–', note: s ? `peak ${fmtN(s.cpuMax)}% in the last 2 min` : '', meter: s && s.cpuAvg != null ? s.cpuAvg / 100 : null },
    { label: 'Memory', value: s && s.ramPct != null ? fmtN(s.ramPct) + ' <small>%</small>' : '–', note: s ? `${fmt1(s.ramUsedGB)} of ${fmt1(s.ramTotalGB)} GB` : '', meter: s && s.ramPct != null ? s.ramPct / 100 : null },
    PLATFORM === 'mac'
      ? { label: 'Battery', value: s && s.battery ? fmtN(s.battery.pct) + ' <small>%</small>' : '–', note: s && s.battery ? esc(s.battery.state || '') : 'no battery (desktop Mac)', meter: s && s.battery ? s.battery.pct / 100 : null }
      : { label: 'GPU temperature', value: g && g.temp != null ? fmtN(g.temp) + ' <small>°C</small>' + tempTag(g.temp, 75, 83) : '–', note: g ? `load ${g.util ?? '–'}% · ${fmt1(g.power)} W · fan ${g.fan ?? '–'}%` : 'no NVIDIA data' },
    { label: 'CPU speed', value: s && s.perfAvg != null ? fmtN(s.perfAvg) + ' <small>% of base</small>' : '–',
      note: s && s.perfAvg != null ? (s.perfAvg >= 100 ? 'turbo: not overheating' : s.cpuAvg > 50 ? 'slowed under load: check heat' : 'idle power saving') : '' },
    PLATFORM === 'mac'
      ? { label: 'Thermal state', value: s && s.thermal ? esc(s.thermal) : '–', note: 'macOS heat / speed-limit status' }
      : { label: 'Motherboard', value: s && s.boardC != null ? fmt1(s.boardC) + ' <small>°C</small>' + tempTag(s.boardC, 60, 75) : '–', note: 'thermal sensor' },
    { label: 'Disk C: free', value: s && s.diskFreeGB != null ? fmtN(s.diskFreeGB) + ' <small>GB</small>' : '–', note: s && s.diskFreeGB < 20 ? 'low: free up space' : 'plenty of space' }
  ]);
}

/* ---------- chart engine ---------- */
const NS = 'http://www.w3.org/2000/svg';
function el(tag, attrs, parent){ const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (parent) parent.appendChild(e); return e; }
function domain(extra){
  const x1 = nowRef(); let x0 = x1 - RANGES[ui.range];
  const f = [inRange(entries)[0], inRange(markers)[0], extra && inRange(extra)[0]].filter(Boolean).map(x => +x.t);
  if (f.length) { const m = Math.min(...f); x0 = Math.max(x0, m - 0.04 * (x1 - m)); }
  if (x1 - x0 < 30*60e3) x0 = x1 - 30*60e3;
  return [x0, x1];
}
function setup(id, H){
  const box = $(id); box.innerHTML = '';
  const tip = document.createElement('div'); tip.className = 'tip'; tip.hidden = true; box.appendChild(tip);
  const W = Math.max(280, box.clientWidth);
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img' }); box.insertBefore(svg, tip);
  return { box, tip, svg, W, H };
}
function placeTip(c, ev, html){
  c.tip.innerHTML = html; c.tip.hidden = false;
  const bw = c.box.clientWidth, px = ev.clientX - c.box.getBoundingClientRect().left, tw = c.tip.offsetWidth;
  c.tip.style.left = (px + 16 + tw > bw ? Math.max(0, px - 16 - tw) : px + 16) + 'px';
}
const fmtAxisNum = v => v >= 1000 ? (v/1000).toLocaleString() + 'k' : String(Math.round(v * 10) / 10);
const row = (cls, label, val) => `<div class="tt-row">${cls ? `<i class="sw ${cls}"></i>` : ''}${label}<b>${val}</b></div>`;

function lineChart(id, cfg){
  const c = setup(id, cfg.h || 230), m = { l: 46, r: 46, t: 18, b: 28 };
  const all = cfg.pts || entries, [x0, x1] = domain(cfg.pts), pts = inRange(all);
  const vals = []; cfg.series.forEach(s => pts.forEach(p => { const v = s.get(p); if (v != null) vals.push(v); }));
  const top = Math.max(cfg.floor || 1, ...vals.map(v => v * 1.15), cfg.ref && cfg.ref.always ? cfg.ref.v * 1.12 : 0);
  const step = cfg.fixedMax ? cfg.fixedMax / 4 : niceStep(top / 4), yMax = cfg.fixedMax || step * Math.ceil(top / step);
  const { svg, W, H } = c, span = x1 - x0;
  const X = t => m.l + (t - x0) / span * (W - m.l - m.r), Y = v => m.t + (1 - v / yMax) * (H - m.t - m.b);
  for (let v = 0; v <= yMax + 1e-9; v += step) {
    el('line', { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), class: v === 0 ? 'base' : 'gl' }, svg);
    el('text', { x: m.l - 8, y: Y(v) + 4, class: 'tick', 'text-anchor': 'end' }, svg).textContent = (cfg.fmtY || fmtAxisNum)(v);
  }
  const n = Math.max(2, Math.floor((W - m.l - m.r) / 110));
  for (let i = 0; i <= n; i++) { const t = new Date(x0 + span * i / n);
    el('text', { x: X(t), y: H - 8, class: 'tick', 'text-anchor': i === 0 ? 'start' : i === n ? 'end' : 'middle' }, svg).textContent = fmtTick(t, span); }
  if (cfg.ref && cfg.ref.v <= yMax) {
    el('line', { x1: m.l, x2: W - m.r, y1: Y(cfg.ref.v), y2: Y(cfg.ref.v), class: cfg.ref.cls || 'ref' }, svg);
    el('text', { x: m.l + 6, y: Y(cfg.ref.v) - 6, class: 'rlabel' }, svg).textContent = cfg.ref.label;
  }
  const asleep = span < 8 * 864e5 ? naps.filter(n => n.to > x0 && n.from < x1) : [];
  asleep.forEach(n => { const a = X(Math.max(x0, n.from)); el('rect', { x: a, y: m.t, width: Math.max(1, X(Math.min(x1, n.to)) - a), height: H - m.t - m.b, class: 'nap' }, svg); });
  const mk = cfg.markers ? inRange(markers) : [];
  mk.forEach(e => { const x = X(e.t);
    el('line', { x1: x, x2: x, y1: m.t, y2: H - m.b, class: 'evline' }, svg);
    el('path', { d: `M${x-5},${m.t-9} L${x+5},${m.t-9} L${x},${m.t-1} Z`, class: 'evmark' }, svg); });
  if (!vals.length) el('text', { x: (m.l + W - m.r) / 2, y: (m.t + H - m.b) / 2, class: 'empty', 'text-anchor': 'middle' }, svg).textContent = cfg.empty || 'No data in this range yet';
  const labels = [];
  cfg.series.slice().reverse().forEach(s => {
    const gap = Math.max(s.gap || 0, gapMs() / 60e3) * 60e3, sp = pts.filter(p => s.get(p) != null);
    const segs = []; let cur = [];
    sp.forEach((p, i) => { if (i && p.t - sp[i-1].t > gap) { segs.push(cur); cur = []; } cur.push(p); });
    if (cur.length) segs.push(cur);
    segs.forEach(sg => {
      if (sg.length > 1) el('path', { d: sg.map((p, i) => (i ? 'L' : 'M') + X(p.t).toFixed(1) + ',' + Y(s.get(p)).toFixed(1)).join(''), class: 'line ' + s.cls }, svg);
      if (s.dots || sg.length === 1) sg.forEach(p => el('circle', { cx: X(p.t), cy: Y(s.get(p)), r: s.dots ? 4.5 : 3, class: 'dot ' + s.cls }, svg));
    });
    if (sp.length && s.short) { const lp = sp[sp.length - 1]; labels.push({ text: s.short, x: X(lp.t) + 8, y: Y(s.get(lp)) + 4 }); }
  });
  labels.sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) if (labels[i].y - labels[i-1].y < 13) labels[i].y = labels[i-1].y + 13;
  labels.forEach(l => { el('text', { x: Math.min(l.x, W - 4), y: l.y, class: 'dlabel', 'text-anchor': l.x > W - 30 ? 'end' : 'start' }, svg).textContent = l.text; });
  const cand = pts.filter(p => cfg.series.some(s => s.get(p) != null));
  const cross = el('line', { y1: m.t, y2: H - m.b, class: 'cross', visibility: 'hidden' }, svg);
  const hd = cfg.series.map(s => el('circle', { r: 5, class: 'hdot ' + s.cls, visibility: 'hidden' }, svg));
  const ov = el('rect', { x: m.l, y: 0, width: W - m.l - m.r, height: H - m.b, fill: 'transparent' }, svg);
  const hide = () => { c.tip.hidden = true; [cross, ...hd].forEach(e => e.setAttribute('visibility', 'hidden')); };
  ov.addEventListener('pointermove', ev => {
    const r = svg.getBoundingClientRect(), mx = (ev.clientX - r.left) * (W / r.width), t = x0 + (mx - m.l) / (W - m.l - m.r) * span;
    let best = null, bd = Infinity; for (const p of cand) { const d = Math.abs(p.t - t); if (d < bd) { bd = d; best = p; } }
    if (best && Math.abs(X(best.t) - mx) > 40) best = null;
    const near = mk.filter(e => Math.abs(X(e.t) - mx) < 8);
    const nap = best ? null : asleep.find(n => t >= n.from && t <= n.to);
    if (!best && !near.length && !nap) { hide(); return; }
    let html = nap ? `<div class="tt-time">${nap.kind === 'off' ? 'Turned off' : 'Asleep'}</div><div class="tt-sub">${fmtFull(new Date(nap.from))} to ${fmtTime(new Date(nap.to))}</div>` : '';
    if (best) {
      const bx = X(best.t); cross.setAttribute('x1', bx); cross.setAttribute('x2', bx); cross.setAttribute('visibility', 'visible');
      cfg.series.forEach((s, i) => { const v = s.get(best);
        if (v == null) hd[i].setAttribute('visibility', 'hidden'); else { hd[i].setAttribute('cx', bx); hd[i].setAttribute('cy', Y(v)); hd[i].setAttribute('visibility', 'visible'); } });
      html = `<div class="tt-time">${fmtFull(best.t)}</div>` + cfg.tip(best);
    } else [cross, ...hd].forEach(e => e.setAttribute('visibility', 'hidden'));
    near.forEach(e => { html += `<div class="tt-evt">${e.html}</div>`; });
    placeTip(c, ev, html);
  });
  ov.addEventListener('pointerleave', hide);
}
function roundTop(x, y, w, h, r){ r = Math.min(r, w / 2, h); return `M${x},${y+h} L${x},${y+r} Q${x},${y} ${x+r},${y} L${x+w-r},${y} Q${x+w},${y} ${x+w},${y+r} L${x+w},${y+h} Z`; }

function drawSpeed(){
  const pts = entries.concat(manualPts).sort((a, b) => a.t - b.t);
  lineChart('cSpeed', {
    pts, floor: 20, ref: { v: S.plan, label: `Your plan · ${S.plan} Mbps`, always: true }, empty: 'No speed readings yet',
    series: [ { short: 'Check', cls: 's1', dots: true, gap: Math.max(45, CFG.speedEvery * 1.5), get: p => p.speed ? p.speed.down : null },
              { short: 'Peak', cls: 's2', get: p => p.rxPeak != null ? p.rxPeak : null } ],
    fmtY: v => String(v),
    tip: p => (p.speed ? row('dot s1', p.manual ? 'Speed check (manual)' : 'Speed check', fmt1(p.speed.down) + ' Mbps') + `<div class="tt-sub">${Math.round(p.speed.down / S.plan * 100)}% of plan · ${esc(p.speed.server || '')}</div>` : '') +
      (p.rxPeak != null ? row('s2', 'Real download peak', fmt1(p.rxPeak) + ' Mbps') : '') + (p.rx != null ? row('', 'Average use', fmt1(p.rx) + ' Mbps') : '')
  });
}
function drawPing(){
  lineChart('cPing', {
    floor: 100, markers: true, ref: { v: 150, label: 'Lag · 150 ms', cls: 'thresh' },
    series: [ { short: 'Avg', cls: 's1', get: p => p.ping ? p.ping.netAvg : null }, { short: 'Worst', cls: 's2', get: p => p.ping ? p.ping.netMax : null } ],
    tip: p => p.ping ? row('s1', 'Average ping', p.ping.netAvg + ' ms') + row('s2', 'Worst ping', p.ping.netMax + ' ms') + row('', 'Jitter', p.ping.netJit + ' ms') +
      row('', 'Packet loss', fmt1(p.ping.netLoss) + '%') + `<div class="tt-sub">Router ${p.ping.gwAvg ?? '–'} ms · DNS ${p.dns != null ? p.dns + ' ms' : 'failed'}</div>` : ''
  });
}
function drawWifi(){
  lineChart('cWifi', {
    fixedMax: 100, markers: true, ref: { v: 50, label: 'Weak below 50%', cls: 'thresh' }, empty: `Wi-Fi readings appear while this ${PC} is on Wi-Fi`,
    series: [ { short: 'Avg', cls: 's1', get: p => p.wifi ? (p.wifi.sigAvg ?? p.wifi.signal ?? null) : null },
              { short: 'Low', cls: 's2', get: p => p.wifi && p.wifi.sigMin != null ? p.wifi.sigMin : null } ],
    fmtY: v => v + '%',
    tip: p => { const w = p.wifi; if (!w) return '';
      return row('s1', 'Signal', fmtN(w.sigAvg ?? w.signal) + '%') + (w.sigMin != null ? row('s2', 'Lowest', fmtN(w.sigMin) + '%') : '') +
        row('', 'Link speed', fmtN(w.rx) + ' Mbps') + `<div class="tt-sub">${esc(w.band || '')} · channel ${w.ch ?? '–'} · ${w.rssi ?? '–'} dBm${w.roams ? ' · switched access point' : ''}</div>`; }
  });
}
function drawConn(){
  lineChart('cConn', {
    floor: 400, markers: true, ref: { v: HIGH, label: 'High · 5,000', cls: 'thresh' },
    series: [ { short: 'TCP', cls: 's1', get: p => p.tcp }, { short: 'UDP', cls: 's2', get: p => p.udp } ],
    tip: p => { const ta = topOf(p.tcpApps), ua = topOf(p.udpApps);
      return row('s1', 'TCP', fmtN(p.tcp)) + row('s2', 'UDP', fmtN(p.udp)) + (ta ? `<div class="tt-sub">Top: ${esc(friendly(ta[0]))} (${fmtN(ta[1])})</div>` : '') +
        (ua ? `<div class="tt-sub">Top UDP: ${esc(friendly(ua[0]))} (${fmtN(ua[1])})</div>` : ''); }
  });
}
function drawLoad(){
  lineChart('cLoad', {
    fixedMax: 100, ref: { v: 90, label: 'Very busy · 90%', cls: 'thresh' }, empty: 'PC data appears with the next check',
    series: [ { short: 'CPU', cls: 's1', get: p => p.sys ? p.sys.cpuAvg : null }, { short: 'RAM', cls: 's2', get: p => p.sys ? p.sys.ramPct : null } ],
    fmtY: v => v + '%',
    tip: p => { const s = p.sys; if (!s) return ''; const tc = topOf(s.topCpu), tr = topOf(s.topRam);
      return row('s1', 'CPU', fmtN(s.cpuAvg) + '% (peak ' + fmtN(s.cpuMax) + '%)') + row('s2', 'Memory', `${fmtN(s.ramPct)}% · ${fmt1(s.ramUsedGB)} GB`) +
        (tc ? `<div class="tt-sub">Top CPU: ${esc(friendly(tc[0]))} (${fmt1(tc[1])}%)</div>` : '') + (tr ? `<div class="tt-sub">Top memory: ${esc(friendly(tr[0]))} (${fmtMB(tr[1])})</div>` : ''); }
  });
}
function drawHeat(){
  lineChart('cHeat', {
    floor: 50, ref: { v: 83, label: 'GPU hot · 83 °C', cls: 'thresh' },
    empty: PLATFORM === 'mac' ? 'macOS only shares temperatures with admin tools; see Thermal state above' : 'Temperatures appear with the next check',
    series: [ { short: 'GPU', cls: 's1', get: p => p.sys && p.sys.gpu ? p.sys.gpu.temp : null }, { short: 'Board', cls: 's2', get: p => p.sys ? p.sys.boardC : null } ],
    fmtY: v => v + '°',
    tip: p => { const s = p.sys; if (!s) return ''; const g = s.gpu || {};
      return (g.temp != null ? row('s1', 'GPU', g.temp + ' °C') : '') + (s.boardC != null ? row('s2', 'Motherboard', fmt1(s.boardC) + ' °C') : '') +
        (g.util != null ? row('', 'GPU load', g.util + '%') : '') + (g.fan != null ? row('', 'GPU fan', g.fan + '%') : '') + (s.perfAvg != null ? row('', 'CPU speed', fmtN(s.perfAvg) + '% of base') : ''); }
  });
}
function drawUsage(){
  const daily = ui.range === '7d', B = daily ? 864e5 : 36e5;
  $('usageDesc').textContent = `Per ${daily ? 'day' : 'hour'}. This ${PC} only; speed checks are not counted.`;
  const floorB = t => { const d = new Date(t); daily ? d.setHours(0, 0, 0, 0) : d.setMinutes(0, 0, 0); return +d; };
  const map = new Map();
  inRange(recs).filter(r => r.rxMB != null).forEach(r => { const k = floorB(r.t); const b = map.get(k) || { t0: k, rx: 0, tx: 0 }; b.rx += r.rxMB; b.tx += r.txMB || 0; map.set(k, b); });
  const bars = [...map.values()].sort((a, b) => a.t0 - b.t0);
  const c = setup('cUsage', 230), m = { l: 52, r: 16, t: 18, b: 28 };
  let [x0, x1] = domain(); x0 = floorB(x0); x1 = floorB(x1) + B;
  const maxV = Math.max(1, ...bars.map(b => (b.rx + b.tx) * 1.15)), step = niceStep(maxV / 4), yMax = step * Math.ceil(maxV / step);
  const fmtY = v => v === 0 ? '0' : v >= 1000 ? (v/1000).toLocaleString() + ' GB' : v + ' MB';
  const { svg, W, H } = c;
  const X = t => m.l + (t - x0) / (x1 - x0) * (W - m.l - m.r), Y = v => m.t + (1 - v / yMax) * (H - m.t - m.b);
  for (let v = 0; v <= yMax + 1e-9; v += step) {
    el('line', { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), class: v === 0 ? 'base' : 'gl' }, svg);
    el('text', { x: m.l - 8, y: Y(v) + 4, class: 'tick', 'text-anchor': 'end' }, svg).textContent = fmtY(v);
  }
  const nb = Math.round((x1 - x0) / B), every = Math.max(1, Math.ceil(nb / Math.max(2, Math.floor((W - m.l - m.r) / 70))));
  for (let i = 0; i < nb; i += every) { const t = x0 + i * B;
    el('text', { x: X(t + B / 2), y: H - 8, class: 'tick', 'text-anchor': 'middle' }, svg).textContent = daily ? new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric' }) : fmtTime(new Date(t)); }
  if (!bars.length) { el('text', { x: (m.l + W - m.r) / 2, y: (m.t + H - m.b) / 2, class: 'empty', 'text-anchor': 'middle' }, svg).textContent = 'Counting starts with the next check'; return; }
  const bw = Math.max(3, (W - m.l - m.r) / nb - 4);
  bars.forEach(b => {
    const x = X(b.t0 + B / 2) - bw / 2, yRx = Y(b.rx), yTop = Y(b.rx + b.tx), base = Y(0), hRx = base - yRx, hTx = Math.max(0, yRx - yTop - 2);
    if (b.tx > 0 && hTx >= 1) { el('path', { d: roundTop(x, yTop, bw, hTx, 4), class: 'bar s2' }, svg); if (hRx > 0) el('rect', { x, y: yRx, width: bw, height: hRx, class: 'bar s1' }, svg); }
    else if (hRx > 0) el('path', { d: roundTop(x, yRx, bw, hRx, 4), class: 'bar s1' }, svg);
    const hit = el('rect', { x: x - 2, y: m.t, width: bw + 4, height: H - m.t - m.b, fill: 'transparent' }, svg);
    hit.addEventListener('pointermove', ev => placeTip(c, ev, `<div class="tt-time">${daily ? fmtDay(new Date(b.t0)) : fmtDay(new Date(b.t0)) + ', ' + fmtTime(new Date(b.t0)) + '–' + fmtTime(new Date(b.t0 + B))}</div>` +
      row('box s1', 'Download', fmtMB(b.rx)) + row('box s2', 'Upload', fmtMB(b.tx)) + row('', 'Total', fmtMB(b.rx + b.tx))));
    hit.addEventListener('pointerleave', () => { c.tip.hidden = true; });
  });
}

/* ---------- tables ---------- */
const APP_MODES = {
  cpu: { get: p => p.sys && p.sys.topCpu, fmt: v => fmt1(v) + '%', desc: 'Highest CPU share each app used in the selected range. Protected Windows processes are not shown.' },
  ram: { get: p => p.sys && p.sys.topRam, fmt: v => fmtMB(v), desc: 'Most memory each app used in the selected range.' },
  tcp: { get: p => { const m = Object.assign({}, p.tcpApps || {}); for (const [k, v] of Object.entries(p.udpApps || {})) m[k] = (m[k] || 0) + v; return m; },
         fmt: v => fmtN(v), desc: 'Most network connections each app held. Thousands means it can make the internet stop.' }
};
function drawApps(){
  if (!APP_MODES[ui.app]) ui.app = 'cpu';
  const mode = APP_MODES[ui.app], agg = {};
  $('appsDesc').textContent = mode.desc;
  inRange(entries).forEach(p => { for (const [k, v] of Object.entries(mode.get(p) || {})) { const a = agg[k] || (agg[k] = { peak: 0, t: null }); if (v > a.peak) { a.peak = v; a.t = p.t; } } });
  const rows = Object.entries(agg).sort((a, b) => b[1].peak - a[1].peak).slice(0, 8), max = rows.length ? rows[0][1].peak : 1;
  $('apps').innerHTML = rows.length ? rows.map(([k, a]) => `<div class="app" title="Peak ${mode.fmt(a.peak)} at ${fmtFull(a.t)}">
      <div class="app-name">${esc(friendly(k))}<span class="proc">${esc(k)} · peak ${fmtFull(a.t)}</span></div>
      <div class="app-bar"><span style="width:${(a.peak / max * 100).toFixed(1)}%"></span></div><div class="app-val">${mode.fmt(a.peak)}</div></div>`).join('')
    : '<p class="muted">No data in this range yet.</p>';
  document.querySelectorAll('#appSeg button').forEach(b => b.setAttribute('aria-pressed', b.dataset.p === ui.app));
}
function problemRows(){
  return outages.map(o => ({ t: o.t, what: `Internet down ${o.secs}s${o.ongoing ? '+' : ''}`, sev: 'crit', secs: o.secs, cause: causeLong(o) }))
    .concat(wifiEvents.map(e => ({ t: e.t, what: `Wi-Fi ${e.kind}`, sev: 'warn', secs: null, cause: 'Windows: ' + (e.reason || 'no reason given') })))
    .concat(portEvents.map(e => { const info = EVT[e.id];
      let before = null; for (let i = entries.length - 1; i >= 0; i--) if (entries[i].t <= e.t) { before = entries[i]; break; }
      if (before && e.t - before.t > 5*60e3) before = null;
      const top = before ? topOf(info.proto === 'udp' ? before.udpApps : before.tcpApps) : null;
      return { t: e.t, what: info.label, sev: info.sev, secs: null,
        cause: before ? `This PC: ${info.proto.toUpperCase()} ${fmtN(before[info.proto])}${top ? `, top app ${friendly(top[0])} (${fmtN(top[1])})` : ''}` : 'An app on this PC (before monitoring started)' }; }))
    .sort((a, b) => b.t - a.t);
}
function drawProblems(){
  const rows = problemRows();
  $('problems').innerHTML = rows.length ? '<thead><tr><th>When</th><th>What happened</th><th>Likely cause</th></tr></thead><tbody>' +
    rows.map(r => `<tr><td style="white-space:nowrap">${fmtFull(r.t)}</td><td><span class="pill ${r.sev}" style="font-size:12px;padding:2px 8px"><span class="ico"></span>${esc(r.what)}</span></td><td>${esc(r.cause)}</td></tr>`).join('') + '</tbody>'
    : '<tbody><tr><td class="muted">No drops recorded. 🎉</td></tr></tbody>';
}
function drawSpeedLog(){
  const sp = allSpeeds().reverse().slice(0, 150);
  $('speedLogDesc').textContent = `Latest first. Your plan: ${S.plan} Mbps (change in Settings).`;
  $('speedLog').innerHTML = sp.length ? '<thead><tr><th>When</th><th class="num">Download</th><th>Of plan</th><th>Type</th></tr></thead><tbody>' +
    sp.map(r => { const pct = r.speed.down / S.plan * 100;
      return `<tr><td style="white-space:nowrap">${fmtFull(r.t)}</td><td class="num"><b>${fmt1(r.speed.down)}</b> Mbps</td>
        <td style="white-space:nowrap">${Math.round(pct)}%<span class="minibar" style="width:${Math.min(60, Math.max(2, pct * 0.6)).toFixed(0)}px"></span></td>
        <td class="muted">${r.manual ? 'manual' : 'automatic'}</td></tr>`; }).join('') + '</tbody>'
    : '<tbody><tr><td class="muted">No speed checks yet. Press "Run speed check" on the Overview.</td></tr></tbody>';
}
function drawDaily(){
  const map = new Map();
  recs.filter(r => r.rxMB != null).forEach(r => { const d = new Date(r.t); d.setHours(0, 0, 0, 0); const k = +d;
    const b = map.get(k) || { d, rx: 0, tx: 0 }; b.rx += r.rxMB; b.tx += r.txMB || 0; map.set(k, b); });
  const days = [...map.values()].sort((a, b) => b.d - a.d), max = Math.max(1, ...days.map(d => d.rx + d.tx)), today = new Date().setHours(0, 0, 0, 0);
  $('daily').innerHTML = days.length ? '<thead><tr><th>Day</th><th class="num">Download</th><th class="num">Upload</th><th class="num">Total</th><th></th></tr></thead><tbody>' +
    days.map(d => `<tr><td>${fmtDay(d.d)}${+d.d === today ? ' <span class="muted">(today)</span>' : ''}</td><td class="num">${fmtMB(d.rx)}</td><td class="num">${fmtMB(d.tx)}</td><td class="num"><b>${fmtMB(d.rx + d.tx)}</b></td>
      <td><span class="minibar" style="width:${Math.max(2, (d.rx + d.tx) / max * 80).toFixed(0)}px;margin-left:0"></span></td></tr>`).join('') + '</tbody>'
    : '<tbody><tr><td class="muted">Counting starts with the next check.</td></tr></tbody>';
}
function drawEventLog(){
  const evs = problemRows().map(r => ({ t: r.t, sev: r.sev, what: r.what, detail: r.cause }))
    .concat(allSpeeds().map(p => ({ t: p.t, sev: p.speed.down >= S.plan * .8 ? 'good' : p.speed.down >= S.plan * .5 ? 'warn' : 'crit',
      what: `Speed check ${fmt1(p.speed.down)} Mbps`, detail: `${Math.round(p.speed.down / S.plan * 100)}% of plan · ${p.manual ? 'manual' : 'automatic'}${p.speed.server ? ' · ' + p.speed.server : ''}` })))
    .concat(recs.filter(r => r.wifi && r.wifi.roams).map(r => ({ t: r.t, sev: 'info', what: 'Wi-Fi switched access point', detail: `${r.wifi.roams}x · now ${r.wifi.band || ''} channel ${r.wifi.ch ?? '–'}` })))
    .concat(recs.filter(r => r.ping.netLoss >= 5).map(r => ({ t: r.t, sev: 'warn', what: `High packet loss ${fmt1(r.ping.netLoss)}%`, detail: `router loss ${fmt1(r.ping.gwLoss)}% · ping ${fmtN(r.ping.netAvg)} ms` })))
    .concat(allAlerts().filter(a => !/^(drop|wifidisc)$/.test(a.key)).map(a => ({ t: a.t, sev: 'warn', what: 'Alert: ' + a.title, detail: a.body })))
    .sort((a, b) => b.t - a.t).slice(0, 300);
  $('eventLog').innerHTML = evs.length ? '<thead><tr><th>When</th><th>Event</th><th>Details</th></tr></thead><tbody>' +
    evs.map(e => `<tr><td style="white-space:nowrap">${fmtFull(e.t)}</td><td><span class="pill ${e.sev}" style="font-size:12px;padding:2px 8px"><span class="ico"></span>${esc(e.what)}</span></td><td>${esc(e.detail)}</td></tr>`).join('') + '</tbody>'
    : '<tbody><tr><td class="muted">No events yet.</td></tr></tbody>';
}
function drawRecent(){
  const rows = recs.slice(-120).reverse().map(p => `<tr><td style="white-space:nowrap">${fmtFull(p.t)}</td>
      <td>${p.conn === 'wifi' ? `Wi-Fi ${p.wifi && p.wifi.signal != null ? fmtN(p.wifi.signal) + '%' : ''}` : 'Cable'}</td>
      <td class="num">${p.ping.netAvg != null ? fmtN(p.ping.netAvg) + ' ms' : '–'}</td><td class="num">${fmt1(p.ping.netLoss)}%</td>
      <td class="num">${p.rxPeak != null ? fmt1(p.rxPeak) : '–'}</td><td class="num">${p.rxMB != null ? fmtMB(p.rxMB + (p.txMB || 0)) : '–'}</td>
      <td class="num">${p.sys && p.sys.cpuAvg != null ? fmtN(p.sys.cpuAvg) + '%' : '–'}</td><td class="num">${p.sys && p.sys.ramPct != null ? fmtN(p.sys.ramPct) + '%' : '–'}</td></tr>`);
  $('recent').innerHTML = '<thead><tr><th>Time</th><th>Link</th><th class="num">Ping</th><th class="num">Loss</th><th class="num">Peak Mbps</th><th class="num">Data</th><th class="num">CPU</th><th class="num">RAM</th></tr></thead><tbody>' +
    (rows.join('') || '<tr><td class="muted" colspan="8">No checks yet.</td></tr>') + '</tbody>';
}

/* ---------- CSV export ---------- */
function toCsv(rows){ return rows.map(r => r.map(v => { const s = v == null ? '' : String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',')).join('\r\n'); }
function download(name, rows){
  const blob = new Blob(['\ufeff' + toCsv(rows)], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const stamp = () => { const d = new Date(); return `${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}`; };
$('csvSpeed').onclick = () => download(`netpulse-speed-${stamp()}.csv`, [['Time', 'Download (Mbps)', `% of ${S.plan} Mbps plan`, 'Server', 'Type']]
  .concat(allSpeeds().map(r => [isoLocal(r.t), r.speed.down, Math.round(r.speed.down / S.plan * 100), r.speed.server || '', r.manual ? 'manual' : 'automatic'])));
$('csvDrops').onclick = () => download(`netpulse-drops-${stamp()}.csv`, [['Time', 'What happened', 'Duration (s)', 'Likely cause']]
  .concat(problemRows().map(r => [isoLocal(r.t), r.what, r.secs, r.cause])));
$('csvAll').onclick = () => download(`netpulse-log-${stamp()}.csv`, [['Time', 'Connection', 'Wi-Fi signal %', 'Wi-Fi lowest %', 'Wi-Fi band', 'Wi-Fi channel', 'Wi-Fi link (Mbps)', ...(MAC ? [] : ['Wi-Fi disconnects']),
    'Ping avg (ms)', 'Ping worst (ms)', 'Jitter (ms)', 'Loss %', 'Router loss %', 'Router ping (ms)', 'Download avg (Mbps)', 'Download peak (Mbps)', 'Data down (MB)', 'Data up (MB)', 'Speed check (Mbps)',
    'TCP', 'UDP', 'CPU %', 'RAM %', ...(MAC ? ['Memory pressure %', 'Battery %', 'Power (W)', 'Heat', 'Disk free (GB)'] : ['GPU °C', 'Board °C'])]]
  .concat(recs.map(r => { const w = r.wifi || {};
    return [isoLocal(r.t), r.conn === 'wifi' ? 'Wi-Fi' : 'Cable', w.signal ?? '', w.sigMin ?? '', w.band || '', w.ch ?? '', w.rx ?? '', ...(MAC ? [] : [[].concat(w.events || []).length || '']),
      r.ping.netAvg, r.ping.netMax, r.ping.netJit, r.ping.netLoss, r.ping.gwLoss, r.ping.gwAvg, r.rx, r.rxPeak, r.rxMB, r.txMB, r.speed ? r.speed.down : '',
      r.tcp, r.udp, r.sys ? r.sys.cpuAvg : '', r.sys ? r.sys.ramPct : '', ...(MAC ? macCsv(r.sys || {}) : [r.sys && r.sys.gpu ? r.sys.gpu.temp : '', r.sys ? r.sys.boardC : ''])]; })));

/* ---------- live view ---------- */
const live = { pts: [], fails: 0, downAt: null, available: null };
function drawSpark(){
  const svg = $('spark'), W = Math.max(120, svg.clientWidth || 300), H = svg.clientHeight || 56;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.innerHTML = '';
  const N = 72, pts = live.pts.slice(-N), vals = pts.map(p => p.ping).filter(v => v != null);
  const yMax = Math.max(80, ...vals.map(v => v * 1.2)), X = i => W - (pts.length - 1 - i) * (W / (N - 1)), Y = v => H - 3 - v / yMax * (H - 8);
  let seg = [];
  const flush = () => { if (seg.length > 1) {
      el('path', { d: `M${X(seg[0][0])},${H} ` + seg.map(([i, v]) => `L${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(' ') + ` L${X(seg[seg.length-1][0])},${H} Z`, class: 'area' }, svg);
      el('path', { d: seg.map(([i, v], k) => (k ? 'L' : 'M') + X(i).toFixed(1) + ',' + Y(v).toFixed(1)).join(''), class: 'ln' }, svg); }
    else if (seg.length === 1) el('circle', { cx: X(seg[0][0]), cy: Y(seg[0][1]), r: 2.5, fill: 'var(--s1)' }, svg);
    seg = []; };
  pts.forEach((p, i) => { if (p.ping == null) { flush(); el('line', { x1: X(i), x2: X(i), y1: H - 14, y2: H, class: 'fail' }, svg); } else seg.push([i, p.ping]); });
  flush();
}
async function notify(title, body){
  toast(`${title}: ${body}`);
  if (!S.notify || !('Notification' in window) || Notification.permission !== 'granted') return;
  try { const reg = await navigator.serviceWorker.getRegistration(); if (reg) reg.showNotification(title, { body, icon: '/icon-192.png', tag: 'netpulse' }); else new Notification(title, { body, icon: '/icon-192.png' }); } catch (e) {}
}
async function pollLive(){
  if (document.hidden && !S.notify) return;
  let j;
  try { const r = await fetch('/api/live', { cache: 'no-store' }); if (!r.ok) throw 0; j = await r.json(); }
  catch (e) {
    live.available = false; $('liveDot').className = 'live-dot idle';
    $('liveNote').textContent = 'live view unavailable (service not running)'; $('speedBtn').disabled = true; return;
  }
  if (live.available === false) $('speedBtn').disabled = false;
  live.available = true;
  live.pts.push({ t: Date.now(), ping: j.ping }); if (live.pts.length > 200) live.pts.shift();
  $('livePing').textContent = j.ping != null ? j.ping : 'No reply';
  $('liveRouter').textContent = j.router != null ? j.router + ' ms' : 'no reply';
  $('liveCpu').textContent = j.cpu != null ? j.cpu + '%' : '–';
  $('liveRam').textContent = j.ram != null ? Math.round(j.ram) + '%' : '–';
  $('liveWifi').textContent = j.wifi != null ? j.wifi + '%' : 'cable';
  if (j.ping == null) {
    live.fails++;
    if (live.fails === 2) { live.downAt = Date.now() - 5000; notify('Internet dropped', j.router == null ? 'The router is not answering either: the Wi-Fi link dropped.' : 'Router is fine; the internet is unreachable (provider).'); }
  } else {
    if (live.downAt) notify('Back online', `The internet was down for about ${Math.max(5, Math.round((Date.now() - live.downAt) / 1000))} seconds.`);
    live.fails = 0; live.downAt = null;
  }
  $('liveDot').className = 'live-dot' + (live.fails >= 2 ? ' off' : '');
  $('liveNote').textContent = live.fails >= 2 ? 'internet unreachable' : 'every 5 seconds';
  drawSpark(); renderStatus();
}

/* ---------- speed check button ---------- */
$('speedBtn').onclick = async () => {
  const btn = $('speedBtn'); btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Testing… (5 s)';
  if (ui.tab === 'overview') drawGauge(true);
  try {
    const r = await fetch('/api/speedcheck', { method: 'POST', headers: { 'X-NetPulse': '1' } });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'failed');
    manualPts.push({ t: toDate(j.t), speed: { down: j.down, server: j.server, ping: j.ping }, manual: true });
    const pct = Math.round(j.down / S.plan * 100);
    $('speedNote').innerHTML = `<b>${fmt1(j.down)} Mbps</b>, ${pct}% of your ${S.plan} Mbps plan. Big downloads usually go faster than this short check.`;
    renderAll();
  } catch (e) { $('speedNote').textContent = 'Speed check failed: ' + e.message; if (ui.tab === 'overview') drawGauge(false); }
  finally { btn.disabled = false; btn.textContent = 'Run speed check'; }
};

/* ---------- dialogs & links ---------- */
$('helpBtn').onclick = () => $('help').showModal();
$('fullBtn').onclick = () => $('analysis').showModal();
document.querySelectorAll('dialog [data-close]').forEach(b => b.addEventListener('click', () => b.closest('dialog').close()));
document.querySelectorAll('dialog').forEach(d => d.addEventListener('click', e => { if (e.target === d) d.close(); }));
document.querySelectorAll('[data-goto]').forEach(b => b.addEventListener('click', () => showTab(b.dataset.goto)));

/* ---------- local service actions ---------- */
async function api(path, body){
  const r = await fetch(path, { method: 'POST', headers: Object.assign({ 'X-NetPulse': '1' }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : '' });
  let j = {}; try { j = await r.json(); } catch (e) {}
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}

/* ---------- devices ---------- */
let devData = null;
const DEV_ICONS = {
  router: '<svg viewBox="0 0 24 24"><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 16.5h.01M11 16.5h.01M5.5 7.5a9 9 0 0 1 13 0M8.3 10.3a5 5 0 0 1 7.4 0"/></svg>',
  pc: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
  phone: '<svg viewBox="0 0 24 24"><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/></svg>',
  ap: '<svg viewBox="0 0 24 24"><path d="M4.5 10a11 11 0 0 1 15 0M8 13.5a6 6 0 0 1 8 0M12 17.5h.01"/></svg>',
  other: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/></svg>'
};
const devKind = d => d.role === 'Router' ? 'router' : d.role === 'This PC' ? 'pc' : d.role && /extender|access point/i.test(d.role) ? 'ap' : d.private ? 'phone' : 'other';
const devName = d => d.label || (d.role === 'Router' ? 'Router' : d.role === 'This PC' ? `This ${PC} (${d.host || ''})` : d.role || d.host || (d.private ? 'Phone or laptop' : 'Unknown device'));
async function loadDevices(){ try { const r = await fetch('/api/devices', { cache: 'no-store' }); devData = await r.json(); } catch (e) { devData = null; } renderDevices(); }
function renderDevices(){
  const list = devData && devData.devices ? [].concat(devData.devices) : [];
  const ipNum = ip => ip ? ip.split('.').reduce((a, b) => a * 256 + (+b), 0) : 0;
  const order = d => d.role === 'Router' ? 0 : d.role === 'This PC' ? 1 : d.online ? 2 : 3;
  list.sort((a, b) => order(a) - order(b) || ipNum(a.ip) - ipNum(b.ip));
  const firsts = list.map(d => +toDate(d.firstSeen)).filter(Boolean), minFirst = firsts.length ? Math.min(...firsts) : 0;
  const isNew = d => { const f = +toDate(d.firstSeen); return f > minFirst + 120e3 && Date.now() - f < 864e5; };
  $('devTiles').innerHTML = tileHtml([
    { label: 'Online now', value: String(list.filter(d => d.online).length), note: `including this ${PC} and the router` },
    { label: 'Known devices', value: String(list.length), note: 'ever seen on this network' },
    { label: 'New today', value: String(list.filter(isNew).length), note: 'first seen in the last 24 hours' },
    { label: 'Last scan', value: devData && devData.scannedAt ? fmtTime(toDate(devData.scannedAt)) : '–', note: devData && devData.subnet ? 'network ' + devData.subnet : 'not scanned yet' }
  ]);
  $('devDesc').textContent = (CFG.scanEvery ? `Scanned automatically every ${everyText(CFG.scanEvery)}. ` : 'Automatic scans are off. ') + 'Name your devices so you recognise them; a new device triggers an alert.';
  $('devList').innerHTML = list.length ? list.map(d => {
    const hints = [d.ip, d.mac, d.private && !d.role ? 'private address (phones and laptops use these)' : null, d.host && d.label ? d.host : null, d.rtt != null && d.online ? d.rtt + ' ms' : null].filter(Boolean).join(' · ');
    return `<div class="dev${d.online ? '' : ' offline'}"><div class="dev-ico">${DEV_ICONS[devKind(d)]}</div>
      <div style="min-width:0"><div class="dev-name">${esc(devName(d))}<span class="badge ${d.online ? 'on' : 'off'}">${d.online ? 'Online' : 'Offline'}</span>${isNew(d) ? '<span class="badge new">New</span>' : ''}</div><div class="dev-sub">${esc(hints)}</div></div>
      <div class="dev-seen">First seen ${d.firstSeen ? fmtFull(toDate(d.firstSeen)) : '–'}<br><span class="muted">Last seen ${d.lastSeen ? ago(toDate(d.lastSeen)) : '–'}</span></div>
      <button class="btn" data-rename="${esc(d.mac)}">Rename</button></div>`; }).join('')
    : '<p class="muted">No scan yet. Press <b>Scan now</b>.</p>';
}
$('devList').addEventListener('click', async e => {
  const b = e.target.closest('[data-rename]'); if (!b || !devData) return;
  const d = [].concat(devData.devices || []).find(x => x.mac === b.dataset.rename); if (!d) return;
  const name = prompt('Name this device (leave empty to clear):', d.label || ''); if (name === null) return;
  try { await api('/api/devices/name', { mac: d.mac, label: name.trim().slice(0, 40) }); toast('Saved.'); loadDevices(); } catch (err) { toast('Could not save: ' + err.message); }
});
$('scanBtn').onclick = async () => {
  const b = $('scanBtn'); b.disabled = true; b.innerHTML = '<span class="spinner"></span> Scanning…';
  try { devData = await api('/api/devices/scan'); renderDevices(); const n = [].concat(devData.newDevices || []).length; toast(n ? `${n} new device${n > 1 ? 's' : ''} found.` : 'Scan complete.'); }
  catch (err) { toast('Scan failed: ' + err.message); } finally { b.disabled = false; b.textContent = 'Scan now'; }
};

/* ---------- tools: health check, quick fixes, alerts ---------- */
let lastCheck = null;
const FIX_LABEL = { moreports: 'Give apps more ports',  reconnect: 'Reconnect Wi-Fi', flushdns: 'Clear DNS cache', fastdns: 'Use fast DNS' };
function renderChecks(){
  if (!lastCheck) return;
  const rs = [].concat(lastCheck.results || []), bad = rs.filter(r => r.sev !== 'good'), worst = rs.some(r => r.sev === 'crit') ? 'crit' : bad.length ? 'warn' : 'good';
  $('checkSummary').innerHTML = `<div class="check-sum ${worst}"><span class="ico" style="width:14px;height:14px"></span><div><b>${worst === 'good' ? 'All good' : `${bad.length} thing${bad.length > 1 ? 's need' : ' needs'} attention`}</b>
    <div class="small muted">${rs.length - bad.length} of ${rs.length} checks passed · ${fmtTime(new Date(lastCheck.t))}</div></div></div>`;
  let area = null; const out = [];
  rs.forEach(r => { if (r.area !== area) { area = r.area; out.push(`<li class="c-area">${esc(area)}</li>`); }
    out.push(`<li class="${r.sev}"><span class="ico"></span><div class="c-main"><div class="c-name">${esc(r.name)}</div><div class="c-detail">${esc(r.detail)}</div></div>${r.fix ? `<button class="btn" data-fix="${esc(r.fix)}">${FIX_LABEL[r.fix] || 'Fix'}</button>` : ''}</li>`); });
  $('checkList').innerHTML = out.join('');
}
$('checkBtn').onclick = async () => {
  const b = $('checkBtn'); b.disabled = true; b.innerHTML = '<span class="spinner"></span> Checking…';
  try { lastCheck = await api('/api/check'); renderChecks(); } catch (err) { toast('Check failed: ' + err.message); } finally { b.disabled = false; b.textContent = 'Check everything'; }
};
const allAlerts = () => recs.flatMap(r => [].concat(r.alerts || []).map(a => ({ t: r.t, key: a.key, title: a.title, body: a.body }))).sort((a, b) => b.t - a.t);
function renderAlertList(){
  const a = allAlerts().slice(0, 12);
  $('alertList').innerHTML = a.length ? a.map(x => `<li class="${/^(drop|wifidisc|ports|gpuhot|disk|loss)/.test(x.key) ? 'crit' : 'warn'}"><span class="ico"></span><div class="feed-main"><div class="feed-title">${esc(x.title)}</div><div class="feed-sub">${esc(x.body)}</div></div><div class="feed-time" title="${fmtFull(x.t)}">${ago(x.t)}</div></li>`).join('')
    : '<li class="good"><span class="ico"></span><div class="feed-main"><div class="feed-title">No alerts</div><div class="feed-sub">Nothing has needed your attention.</div></div></li>';
}
async function loadAlerts(){ try { const j = await (await fetch('/api/alerts', { cache: 'no-store' })).json(); $('alertsOn').checked = !!j.enabled; } catch (e) {} renderAlertList(); }
$('alertsOn').onchange = async e => { try { const j = await api('/api/alerts', { enabled: e.target.checked }); toast(j.enabled ? 'Alerts are on.' : 'Alerts are off.'); } catch (err) { toast('Could not save: ' + err.message); e.target.checked = !e.target.checked; } };
$('testAlert').onclick = async () => { try { const j = await api('/api/alerts/test'); toast(j.ok ? `Test alert sent. Look at the ${MAC ? 'top' : 'bottom'}-right of your screen.` : 'The notification was blocked. Check Focus / Do not disturb.'); } catch (err) { toast('Failed: ' + err.message); } };

/* ---------- tabs, range, rendering ---------- */
function renderTab(){
  const sc = computeScores();
  if (ui.tab === 'overview') renderOverview(sc);
  if (ui.tab === 'internet') { renderNetTiles(); drawSpeed(); drawPing(); drawWifi(); drawUsage(); drawConn(); drawProblems(); drawSpeedLog(); }
  if (ui.tab === 'pc' && MAC) drawMacPage();
  else if (ui.tab === 'pc') { renderPcTiles(); drawLoad(); drawHeat(); drawApps(); }
  if (ui.tab === 'history') { drawEventLog(); drawDaily(); drawRecent(); }
  if (ui.tab === 'devices') loadDevices();
  if (ui.tab === 'tools') { loadAlerts(); renderChecks(); }
}
function renderAll(){ renderStatus(); renderBanner(); renderTab(); }
function showTab(name){
  ui.tab = name; saveUi();
  document.querySelectorAll('.tab-btn').forEach(b => b.setAttribute('aria-selected', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach(s => { s.hidden = s.id !== 'tab-' + name; });
  $('rangeSeg').style.visibility = ['history', 'devices', 'tools', 'data'].includes(name) ? 'hidden' : '';
  if (location.hash.slice(1) !== name) history.replaceState(null, '', '#' + name);
  if (D) renderTab();
  document.dispatchEvent(new CustomEvent('np-tab', { detail: name }));
}
document.querySelectorAll('.tab-btn').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
window.addEventListener('hashchange', () => { const h = location.hash.slice(1); if (h && h !== ui.tab && $('tab-' + h)) showTab(h); });
function syncRange(){ document.querySelectorAll('#rangeSeg button').forEach(b => b.setAttribute('aria-pressed', b.dataset.r === ui.range)); }
$('rangeSeg').addEventListener('click', e => { const r = e.target.dataset.r; if (!r) return; ui.range = r; saveUi(); syncRange(); if (D) renderTab(); });
$('appSeg').addEventListener('click', e => { const p = e.target.dataset.p; if (!p) return; ui.app = p; saveUi(); drawApps(); });
let rt; window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => D && renderTab(), 150); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadData(); pollLive(); } });

/* ---------- settings ---------- */
const dlg = $('settings');
$('settingsBtn').onclick = () => { $('setPlan').value = S.plan; $('setTheme').value = S.theme; $('setNotify').checked = S.notify; $('setCable').value = CFG.cableVia; dlg.showModal(); };
$('setCable').onchange = async e => { try { Object.assign(CFG, await api('/api/config', { cableVia: e.target.value })); if (D) { ingest(D); renderAll(); } toast('Saved.'); } catch (err) { toast('Could not save: ' + err.message); } };
$('closeSettings').onclick = $('doneSettings').onclick = () => dlg.close();
$('setPlan').onchange = e => { const v = parseFloat(e.target.value); if (v > 0) { S.plan = v; saveSettings(); if (D) renderTab(); } };
$('setTheme').onchange = e => { S.theme = e.target.value; saveSettings(); applyTheme(); };
$('setNotify').onchange = async e => {
  if (e.target.checked) {
    if (!('Notification' in window)) { toast('Notifications are not supported here.'); e.target.checked = false; return; }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('Notifications were blocked. Allow them in the browser site settings.'); e.target.checked = false; return; }
  }
  S.notify = e.target.checked; saveSettings();
  if (S.notify) toast('You will be notified when the internet drops.');
};

/* ---------- install as an app ---------- */
let installEvt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('installBtn').hidden = false; });
$('installBtn').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('installBtn').hidden = true; };
window.addEventListener('appinstalled', () => { $('installBtn').hidden = true; toast(MAC ? 'NetPulse is installed. Open it from Spotlight or keep it in the Dock.' : 'NetPulse is installed. Open it from the Start menu or taskbar.'); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

/* ---------- start ---------- */
function start(){ syncRange(); showTab(ui.tab); loadConfig(); loadData(); pollLive(); }
if (MAC) document.addEventListener('DOMContentLoaded', start); else start();          // on the Mac, wait until mac.js is loaded
setInterval(loadData, 60000);
setInterval(pollLive, 5000);
setInterval(() => { if (D) { renderBanner(); if (ui.tab === 'overview') $('updated').textContent = `Updated ${ago(generated)} · showing the last ${RANGE_NAME[ui.range]}`; } }, 30000);
