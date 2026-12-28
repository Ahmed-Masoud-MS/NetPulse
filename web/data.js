'use strict';
/* NetPulse - Data page: how much internet this computer uses, by time, app and network.
   Source: /usage.json (Windows: the system's own usage history, kept longer by NetPulse; Mac: NetPulse's counts). */
(() => {
const APP_NAMES = {
  '(system)': 'System and unattributed', curl: 'curl (incl. NetPulse speed checks)', msedge: 'Microsoft Edge', msedgewebview2: 'Edge WebView (embedded web pages)',
  chrome: 'Google Chrome', firefox: 'Firefox', code: 'VS Code', onedrive: 'OneDrive', 'onedrive.sync.service': 'OneDrive sync', 'ms-teams': 'Microsoft Teams', msteams: 'Microsoft Teams',
  MSTeams: 'Microsoft Teams', 'Microsoft.GamingServices': 'Xbox and Store game downloads', 'MicrosoftCorporationII.Windows365': 'Windows App (remote PC)', msrdc: 'Remote Desktop',
  'Microsoft.OutlookForWindows': 'Outlook', outlook: 'Outlook (classic)', 'Microsoft.AAD.BrokerPlugin': 'Microsoft sign-in', 'Microsoft.WindowsStore': 'Microsoft Store', sdxhelper: 'Microsoft 365 updates',
  officeclicktorun: 'Microsoft 365 updates', 'Microsoft.Todos': 'Microsoft To Do', 'MicrosoftWindows.Client.CBS': 'Windows features', 'MicrosoftWindows.Client.WebExperience': 'Windows widgets',
  svchost: 'Windows services', system: 'Windows system', explorer: 'File Explorer', zoom: 'Zoom', steam: 'Steam', powershell: 'PowerShell', msmpeng: 'Microsoft Defender', obs64: 'OBS Studio', node: 'Node.js', git: 'Git'
};
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const appName = k => { if (APP_NAMES[k]) return APP_NAMES[k]; if (MAC) return friendly(k); let n = k.replace(/^[0-9A-F]{6,}\./, ''); if (/^[A-Za-z0-9]+\.[A-Za-z]/.test(n) && !/\s/.test(n)) n = n.split('.').slice(1).join(' ').replace(/([a-z])([A-Z])/g, '$1 $2'); return cap(n); };
window.NPAppName = k => APP_NAMES[k] || APP_NAMES[k.toLowerCase()] || (FRIENDLY[k] || appName(k));

const DEF = { period: '7d', from: '', to: '', shift: 0, group: 'auto', dir: 'total', net: '', app: '', split: 'dir', chart: 'bars', compare: false, table: false };
const st = Object.assign({}, DEF);
try { Object.assign(st, JSON.parse(localStorage.getItem('np-data') || '{}')); } catch (e) {}
st.shift = 0;
const save = () => { try { localStorage.setItem('np-data', JSON.stringify(st)); } catch (e) {} };
const back = [];
let U = null, hours = [], appDays = [], appHours = [], firstDay = null, appHourFrom = Infinity;

/* ---------- dates ---------- */
const HOUR = 36e5;
const day0 = (d, add = 0) => { const x = new Date(d); x.setHours(0, 0, 0, 0); x.setDate(x.getDate() + add); return x; };
const month0 = (d, add = 0) => new Date(d.getFullYear(), d.getMonth() + add, 1);
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const cycle0 = (d, add = 0) => { const c = CFG.cycleDay || 1; const x = new Date(d.getFullYear(), d.getMonth(), c); if (x > d) x.setMonth(x.getMonth() - 1); x.setMonth(x.getMonth() + add); return x; };
const PERIODS = { today: 'Today', yesterday: 'Yesterday', '24h': 'Last 24 hours', '7d': 'Last 7 days', '30d': 'Last 30 days', '90d': 'Last 90 days', month: 'This month', lastmonth: 'Last month', cycle: 'Billing cycle', all: 'Everything', custom: 'Custom dates' };
function range(shift = st.shift){
  const n = new Date(), p = st.period;
  if (p === 'today' || p === 'yesterday') { const a = day0(n, shift - (p === 'yesterday' ? 1 : 0)); return [a, day0(a, 1)]; }
  if (p === '24h') { const e = new Date(n); e.setMinutes(0, 0, 0); const b = +e + HOUR + shift * 864e5; return [new Date(b - 864e5), new Date(b)]; }
  if (p === 'month' || p === 'lastmonth') { const a = month0(n, shift - (p === 'lastmonth' ? 1 : 0)); return [a, month0(a, 1)]; }
  if (p === 'cycle') { const a = cycle0(n, shift); return [a, cycle0(n, shift + 1)]; }
  if (p === 'all') return [firstDay || day0(n), day0(n, 1)];
  if (p === 'custom' && st.from && st.to) { const a = toDate(st.from + ' 00:00'), b = day0(toDate(st.to + ' 00:00'), 1), len = Math.round((b - a) / 864e5); return [day0(a, shift * len), day0(b, shift * len)]; }
  const d = { '7d': 7, '30d': 30, '90d': 90 }[p] || 7; return [day0(n, 1 - d + shift * d), day0(n, 1 + shift * d)];
}
const days = ([a, b]) => Math.round((b - a) / 864e5);
const autoGroup = r => days(r) <= 2 ? 'hour' : days(r) <= 62 ? 'day' : days(r) <= 200 ? 'week' : 'month';
function floorTo(t, g){ const d = new Date(t); if (g === 'hour') { d.setMinutes(0, 0, 0); return d; } d.setHours(0, 0, 0, 0); if (g === 'week') d.setDate(d.getDate() - (d.getDay() + 6) % 7); if (g === 'month') d.setDate(1); return d; }
function nextOf(d, g){ if (g === 'hour') return new Date(+d + HOUR); const x = new Date(d); if (g === 'day') x.setDate(x.getDate() + 1); else if (g === 'week') x.setDate(x.getDate() + 7); else x.setMonth(x.getMonth() + 1); return x; }
const D1 = { month: 'short', day: 'numeric' };
function rangeText([a, b]){ const e = new Date(+b - 1), y = e.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {};
  if (st.period === '24h') return `${fmtFull(a)} to ${fmtFull(b)}`;
  return ymd(a) === ymd(e) ? a.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }) : `${a.toLocaleDateString([], Object.assign({}, D1, y))} to ${e.toLocaleDateString([], Object.assign({}, D1, y))}`; }
function bucketText(t, g){ if (g === 'hour') return `${fmtDay(t)}, ${fmtTime(t)} to ${fmtTime(new Date(+t + HOUR))}`; if (g === 'day') return t.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }); if (g === 'week') return `Week of ${t.toLocaleDateString([], D1)}`; return t.toLocaleDateString([], { month: 'long', year: 'numeric' }); }
function tickText(t, g, oneDay){ if (g === 'hour') return oneDay ? fmtTime(t).replace(':00', '') : (t.getHours() === 0 ? t.toLocaleDateString([], { weekday: 'short', day: 'numeric' }) : fmtTime(t).replace(':00', '')); if (g === 'month') return t.toLocaleDateString([], { month: 'short' }); return t.toLocaleDateString([], D1); }

/* ---------- data ---------- */
async function load(){
  try {
    const r = await fetch('/usage.json', { cache: 'no-cache' }); if (!r.ok) throw 0; const j = await r.json();
    if (U && U.syncedAt === j.syncedAt) return; U = j;
    const H = s => toDate(s + ':00');
    hours = (j.hours || []).map(x => ({ t: +H(x[0]), net: x[1], rx: x[2], tx: x[3] }));
    appDays = (j.appDays || []).map(x => ({ t: +toDate(x[0] + ' 00:00'), app: x[1], net: x[2], rx: x[3], tx: x[4] }));
    appHours = (j.appHours || []).map(x => ({ t: +H(x[0]), app: x[1], net: x[2], rx: x[3], tx: x[4] }));
    firstDay = hours.length ? day0(new Date(Math.min(...hours.map(h => h.t)))) : null;
    appHourFrom = appHours.length ? +day0(new Date(appHours.reduce((m, h) => Math.min(m, h.t), Infinity)), 1) : Infinity;
    fillSelects(); if (ui.tab === 'data') render();
  } catch (e) { if (!U) $('dEmpty').hidden = false; }
}
const val = r => st.dir === 'down' ? r.rx : st.dir === 'up' ? r.tx : r.rx + r.tx;
const netId = () => U.nets.findIndex(n => n.name === st.net), appId = () => U.apps.indexOf(st.app);
function rowsFor(r, needApp, g){
  const [a, b] = [+r[0], +r[1]], n = st.net ? netId() : -1, ap = st.app ? appId() : -1;
  const src = !(needApp || st.app) ? hours : g === 'hour' && a >= appHourFrom ? appHours : appDays;
  return { rows: src.filter(x => x.t >= a && x.t < b && (n < 0 || x.net === n) && (ap < 0 || x.app === ap)), src };
}
// a colour belongs to an app for the whole session, so filtering never repaints it
const slots = {};
function slotsFor(keys){ const used = new Set(); keys.forEach(k => { if (slots[k] && !used.has(slots[k])) used.add(slots[k]); else delete slots[k]; }); keys.forEach(k => { if (!slots[k]) { for (let i = 1; i <= 5; i++) if (!used.has(i)) { slots[k] = i; used.add(i); break; } } }); return keys.map(k => 's' + slots[k]); }

function model(){
  const r = range(); let g = st.group === 'auto' ? autoGroup(r) : st.group, note = '';
  if (g === 'hour' && days(r) > 14) { g = 'day'; note = 'Hourly bars are available for up to 14 days, so this shows days.'; }
  const needApp = st.split === 'app';
  if (g === 'hour' && (needApp || st.app) && +r[0] < appHourFrom) { g = 'day'; note = 'Per-app figures older than 8 days are kept by day, so this shows days.'; }
  const { rows } = rowsFor(r, needApp, g);
  let series;
  if (st.split === 'dir') series = [st.dir !== 'up' && { name: 'Download', cls: 's1', get: x => x.rx }, st.dir !== 'down' && { name: 'Upload', cls: 's2', get: x => x.tx }].filter(Boolean);
  else {
    const key = st.split === 'app' ? 'app' : 'net', tot = new Map(); rows.forEach(x => tot.set(x[key], (tot.get(x[key]) || 0) + val(x)));
    const top = [...tot.entries()].filter(e => e[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 5).map(e => e[0]), cls = slotsFor(top.map(k => key + k));
    series = top.map((k, i) => ({ name: key === 'app' ? appName(U.apps[k]) : U.nets[k].name, cls: cls[i], get: x => x[key] === k ? val(x) : 0 }));
    if (tot.size > top.length) series.push({ name: 'Everything else', cls: 's0', get: x => top.includes(x[key]) ? 0 : val(x) });
  }
  const now = Date.now(), bk = []; for (let t = floorTo(r[0], g); t < r[1]; t = nextOf(t, g)) bk.push({ t, v: series.map(() => 0), future: +t > now });
  const ix = new Map(bk.map((b, i) => [+b.t, i]));
  rows.forEach(x => { const i = ix.get(+floorTo(x.t, g)); if (i != null) series.forEach((s, k) => { bk[i].v[k] += s.get(x); }); });
  bk.forEach(b => { b.sum = sum(b.v); });
  let prev = null;
  if (st.compare && st.period !== 'all') { const pr = range(st.shift - 1), pb = []; for (let t = floorTo(pr[0], g); t < pr[1]; t = nextOf(t, g)) pb.push({ t, sum: 0 }); const px = new Map(pb.map((b, i) => [+b.t, i]));
    rowsFor(pr, needApp, g).rows.forEach(x => { const i = px.get(+floorTo(x.t, g)); if (i != null) pb[i].sum += val(x); }); prev = pb; }
  return { r, g, rows, series, bk, prev, note };
}
const totalOf = r => { const { rows } = rowsFor(r, false, 'day'); return { rx: sum(rows.map(x => x.rx)), tx: sum(rows.map(x => x.tx)), n: rows.length }; };

/* ---------- controls ---------- */
const opt = (v, t, on) => `<option value="${esc(v)}"${on ? ' selected' : ''}>${esc(t)}</option>`;
function fillSelects(){
  const tot = new Map(); appDays.forEach(x => tot.set(x.app, (tot.get(x.app) || 0) + x.rx + x.tx));
  const apps = [...tot.entries()].sort((a, b) => b[1] - a[1]).filter(e => e[1] >= 1).slice(0, 60);
  if (st.app && appId() < 0) st.app = ''; if (st.net && netId() < 0) st.net = '';
  $('dApp').innerHTML = opt('', 'All apps', !st.app) + apps.map(([i, v]) => opt(U.apps[i], `${appName(U.apps[i])} (${fmtMB(v)})`, U.apps[i] === st.app)).join('') + (st.app && !apps.some(e => U.apps[e[0]] === st.app) ? opt(st.app, appName(st.app), true) : '');
  $('dNet').innerHTML = opt('', 'All networks', !st.net) + U.nets.map(n => opt(n.name, n.name + ({ wifi: ' (Wi-Fi)', cable: ' (cable)', mobile: ' (mobile)' }[n.type] || ''), n.name === st.net)).join('');
  const noApps = !U.apps.length; $('dApp').disabled = noApps; const s = $('dSplit').querySelector('option[value=app]'); if (s) s.disabled = noApps; if (noApps && st.split === 'app') st.split = 'dir';
}
function syncControls(){
  $('dPeriod').value = st.period; $('dGroup').value = st.group; $('dDir').value = st.dir; $('dSplit').value = st.split; $('dNet').value = st.net; $('dApp').value = st.app;
  $('dCompare').checked = st.compare; $('dTable').checked = st.table;
  $('dCustom').hidden = st.period !== 'custom'; $('dFrom').value = st.from; $('dTo').value = st.to; $('dTo').max = $('dFrom').max = ymd(new Date()); if (firstDay) $('dFrom').min = ymd(firstDay);
  document.querySelectorAll('#dChart button').forEach(b => b.setAttribute('aria-pressed', b.dataset.c === st.chart));
  $('dNext').disabled = +range(st.shift + 1)[0] > Date.now() || st.period === 'all'; $('dPrev').disabled = st.period === 'all' || (firstDay && +range(st.shift - 1)[1] <= +firstDay);
  $('dBack').hidden = !back.length;
  const f = [st.app && ['app', appName(st.app)], st.net && ['net', st.net], st.dir !== 'total' && ['dir', st.dir === 'down' ? 'Download only' : 'Upload only']].filter(Boolean);
  $('dChips').innerHTML = f.map(([k, t]) => `<button class="fchip" data-clear="${k}">${esc(t)} <span aria-hidden="true">✕</span><span class="sr">remove filter</span></button>`).join('');
}
function change(o, keepBack){ if (!keepBack) back.length = 0; Object.assign(st, o); save(); render(); }
$('dPeriod').onchange = e => { const p = e.target.value; if (p === 'custom' && !st.from) { const [a, b] = range(); Object.assign(st, { from: ymd(a), to: ymd(new Date(Math.min(+b - 1, Date.now()))) }); } change({ period: p, shift: 0 }); };
$('dFrom').onchange = $('dTo').onchange = e => { let a = $('dFrom').value, b = $('dTo').value; if (!a || !b) return; if (a > b) { if (e.target.id === 'dFrom') b = a; else a = b; } change({ from: a, to: b, shift: 0 }); };
$('dPrev').onclick = () => change({ shift: st.shift - 1 }); $('dNext').onclick = () => change({ shift: st.shift + 1 });
$('dGroup').onchange = e => change({ group: e.target.value }); $('dDir').onchange = e => change({ dir: e.target.value }); $('dSplit').onchange = e => change({ split: e.target.value });
$('dNet').onchange = e => change({ net: e.target.value }); $('dApp').onchange = e => change({ app: e.target.value, split: e.target.value && st.split === 'app' ? 'dir' : st.split });
$('dCompare').onchange = e => change({ compare: e.target.checked }); $('dTable').onchange = e => change({ table: e.target.checked });
$('dChart').onclick = e => { const c = e.target.closest('button'); if (c) change({ chart: c.dataset.c }); };
$('dReset').onclick = () => change(Object.assign({}, DEF));
$('dBack').onclick = () => { const b = back.pop(); if (b) change(b, true); };
$('dChips').onclick = e => { const b = e.target.closest('[data-clear]'); if (b) change({ [b.dataset.clear]: b.dataset.clear === 'dir' ? 'total' : '' }); };
function drill(b, g){ if (g === 'hour') return; const e = new Date(Math.min(+nextOf(b.t, g) - 1, Date.now())); back.push(Object.assign({}, st)); change({ period: 'custom', from: ymd(b.t), to: ymd(e), shift: 0, group: 'auto', chart: st.chart === 'heat' ? 'bars' : st.chart }, true); }

/* ---------- charts ---------- */
const yFmt = v => v === 0 ? '0' : v >= 1000 ? (Math.round(v / 100) / 10).toLocaleString() + ' GB' : Math.round(v) + ' MB';
function frame(maxV, H){
  const c = setup('dPlot', H), m = { l: 58, r: 14, t: 14, b: 28 }, unit = maxV >= 1000 ? 1000 : 1, step = niceStep(Math.max(maxV, 1) * 1.08 / unit / 4) * unit, yMax = step * Math.ceil(Math.max(maxV, 1) * 1.02 / step);
  const Y = v => m.t + (1 - v / yMax) * (H - m.t - m.b);
  for (let v = 0; v <= yMax + 1e-6; v += step) { el('line', { x1: m.l, x2: c.W - m.r, y1: Y(v), y2: Y(v), class: v === 0 ? 'base' : 'gl' }, c.svg); el('text', { x: m.l - 8, y: Y(v) + 4, class: 'tick', 'text-anchor': 'end' }, c.svg).textContent = yFmt(v); }
  return { c, m, Y, H };
}
function xLabels(f, bk, g, X){ const w = (f.c.W - f.m.l - f.m.r) / bk.length, every = Math.max(1, Math.ceil((g === 'hour' ? 52 : 58) / w)), one = days(range()) <= 1;
  bk.forEach((b, i) => { if (i % every === 0) el('text', { x: X(i) + w / 2, y: f.H - 8, class: 'tick', 'text-anchor': 'middle' }, f.c.svg).textContent = tickText(b.t, g, one); }); }
function tipHtml(M, i, cum){ const b = M.bk[i]; return `<div class="tt-time">${bucketText(b.t, M.g)}</div>` + M.series.map((s, k) => b.v[k] > 0 || M.series.length < 3 ? row('box ' + s.cls, esc(s.name), fmtMB(b.v[k])) : '').join('') +
  (M.series.length > 1 ? row('', 'Total', fmtMB(b.sum)) : '') + (cum != null ? row('', 'So far', fmtMB(cum)) : '') + (M.prev && M.prev[i] ? row('', 'Period before', fmtMB(M.prev[i].sum)) : '') + (M.g !== 'hour' && st.chart !== 'heat' ? '<div class="tt-sub">Click to open</div>' : ''); }
function hits(f, M, X, w, extra){ M.bk.forEach((b, i) => { const h = el('rect', { x: X(i), y: f.m.t, width: w, height: f.H - f.m.t - f.m.b, class: 'dhit' + (M.g === 'hour' ? '' : ' go') }, f.c.svg);
  h.addEventListener('pointermove', ev => placeTip(f.c, ev, tipHtml(M, i, extra ? extra[i] : null))); h.addEventListener('pointerleave', () => { f.c.tip.hidden = true; }); h.addEventListener('click', () => drill(b, M.g)); }); }
function drawBars(M){
  const f = frame(Math.max(...M.bk.map(b => b.sum), ...(M.prev || []).map(b => b.sum), 0), 300), w = (f.c.W - f.m.l - f.m.r) / M.bk.length, X = i => f.m.l + i * w, bw = Math.max(1.5, Math.min(w - 2, w * 0.82, 56));
  M.bk.forEach((b, i) => { let acc = 0; const x = X(i) + (w - bw) / 2, top = b.v.reduce((l, v, k) => v > 0 ? k : l, -1);
    b.v.forEach((v, k) => { if (v <= 0) return; const y1 = f.Y(acc), y0 = f.Y(acc + v); acc += v; const gap = k === top ? 0 : Math.min(2, (y1 - y0) / 2), h = Math.max(0.6, y1 - y0 - gap);
      el('path', { d: k === top ? roundTop(x, y1 - Math.max(0.6, y1 - y0), bw, Math.max(0.6, y1 - y0), 4) : `M${x},${y0 + gap} h${bw} v${h} h${-bw} Z`, class: 'bar ' + M.series[k].cls }, f.c.svg); }); });
  if (M.prev) M.prev.forEach((b, i) => { if (i < M.bk.length && b.sum > 0) el('line', { x1: X(i) + (w - bw) / 2 - 1, x2: X(i) + (w + bw) / 2 + 1, y1: f.Y(b.sum), y2: f.Y(b.sum), class: 'dprev' }, f.c.svg); });
  xLabels(f, M.bk, M.g, X); hits(f, M, X, w);
}
function drawLines(M, cumulative){
  const live = M.bk.filter(b => !b.future), n = live.length; let data = M.series.map((s, k) => live.map(b => b.v[k])), cum = null, names = M.series;
  if (cumulative) { let a = 0; cum = live.map(b => a += b.sum); data = [cum]; names = [{ name: 'Running total', cls: 's1' }]; }
  const capMB = cumulative && st.period === 'cycle' && CFG.capGB && !st.app && !st.net && st.dir === 'total' ? CFG.capGB * 1000 : 0;
  let pc = null; if (M.prev) { let a = 0; pc = M.prev.slice(0, M.bk.length).map(b => cumulative ? a += b.sum : b.sum); }
  const f = frame(Math.max(0, ...data.flat(), ...(pc || []), capMB), 300), w = (f.c.W - f.m.l - f.m.r) / M.bk.length, X = i => f.m.l + i * w, P = (v, i) => `${(X(i) + w / 2).toFixed(1)},${f.Y(v).toFixed(1)}`;
  if (capMB) { el('line', { x1: f.m.l, x2: f.c.W - f.m.r, y1: f.Y(capMB), y2: f.Y(capMB), class: 'thresh' }, f.c.svg); el('text', { x: f.m.l + 6, y: f.Y(capMB) - 6, class: 'rlabel' }, f.c.svg).textContent = `Your allowance: ${CFG.capGB.toLocaleString()} GB`; }
  if (pc) el('path', { d: 'M' + pc.map(P).join('L'), class: 'dprev' }, f.c.svg);
  data.forEach((d, k) => { if (cumulative && n > 1) el('path', { d: `M${P(0, 0)}L${d.map(P).join('L')}L${P(0, n - 1)}Z`, class: 'darea' }, f.c.svg);
    if (n > 1) el('path', { d: 'M' + d.map(P).join('L'), class: 'line ' + names[k].cls }, f.c.svg); if (n <= 31) d.forEach((v, i) => el('circle', { cx: X(i) + w / 2, cy: f.Y(v), r: n > 1 ? 3 : 4.5, class: 'dot ' + names[k].cls }, f.c.svg)); });
  xLabels(f, M.bk, M.g, X); hits(f, M, X, w, cum);
}
function drawHeat(M){
  // one row per day, one column per hour of the day
  const a = day0(M.r[0]), b = new Date(Math.min(+M.r[1], +day0(new Date(), 1))), list = []; for (let d = new Date(a); d < b && list.length < 400; d = day0(d, 1)) list.push(d);
  const shown = list.slice(-31), from = +shown[0], cell = new Map(); rowsFor([shown[0], b], false, 'hour').rows.forEach(x => { if (x.t >= from) cell.set(x.t, (cell.get(x.t) || 0) + val(x)); });
  if (st.app && from < appHourFrom) { $('dPlot').innerHTML = '<p class="muted pad">The heatmap needs hourly figures. Per app, these are kept for 8 days: pick a shorter period, or clear the app filter.</p>'; return; }
  const ch = shown.length > 16 ? 15 : 22, m = { l: 86, t: 22, r: 10, b: 8 }, H = m.t + shown.length * (ch + 2) + m.b, c = setup('dPlot', H), w = (c.W - m.l - m.r) / 24;
  const vs = [...cell.values()].filter(v => v > 0).sort((x, y) => x - y), q = p => vs.length ? vs[Math.min(vs.length - 1, Math.floor(p * vs.length))] : 0, cut = [0, q(.2), q(.45), q(.7), q(.9)];
  for (let h = 0; h < 24; h += c.W < 560 ? 6 : 3) el('text', { x: m.l + h * w, y: 13, class: 'tick' }, c.svg).textContent = fmtTime(new Date(2000, 0, 1, h)).replace(':00', '');
  shown.forEach((d, i) => { const y = m.t + i * (ch + 2); el('text', { x: m.l - 8, y: y + ch / 2 + 4, class: 'tick', 'text-anchor': 'end' }, c.svg).textContent = d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
    for (let h = 0; h < 24; h++) { const t = new Date(d); t.setHours(h); if (+t > Date.now()) continue; const v = cell.get(+t) || 0, l = v <= 0 ? 0 : v >= cut[4] ? 5 : v >= cut[3] ? 4 : v >= cut[2] ? 3 : v >= cut[1] ? 2 : 1;
      const r = el('rect', { x: m.l + h * w + 1, y, width: Math.max(2, w - 2), height: ch, rx: 3, class: 'hc h' + l }, c.svg);
      r.addEventListener('pointermove', ev => placeTip(c, ev, `<div class="tt-time">${bucketText(t, 'hour')}</div>` + row('', st.dir === 'down' ? 'Download' : st.dir === 'up' ? 'Upload' : 'Data used', v ? fmtMB(v) : 'nothing'))); r.addEventListener('pointerleave', () => { c.tip.hidden = true; });
      r.addEventListener('click', () => drill({ t: d }, 'day')); } });
  $('dLegend').innerHTML = `<span>Less</span>${[0, 1, 2, 3, 4, 5].map(i => `<i class="sw box h${i}"></i>`).join('')}<span>More</span>${list.length > 31 ? '<span class="muted">Showing the last 31 days of this period</span>' : ''}`;
}

/* ---------- page ---------- */
function render(){
  if (!U) return; $('dEmpty').hidden = true; syncControls();
  const M = model(), dir = st.dir, T = { rx: sum(M.rows.map(x => x.rx)), tx: sum(M.rows.map(x => x.tx)) }, tot = dir === 'down' ? T.rx : dir === 'up' ? T.tx : T.rx + T.tx;
  $('dTitle').textContent = rangeText(M.r);
  const start = Math.max(+M.r[0], firstDay ? +firstDay : 0), elapsed = Math.max(1, Math.ceil((Math.min(+M.r[1], Date.now()) - start) / 864e5));
  // like for like: a period still running is compared with the same stretch of the one before
  let cmp = null; if (st.period !== 'all') { const p = range(st.shift - 1), full = +M.r[1] <= Date.now(), end = full ? p[1] : new Date(Math.min(+p[1], +p[0] + (Date.now() - M.r[0]))); if (!firstDay || +p[0] >= +firstDay) { const v = sum(rowsFor([p[0], end], false, 'day').rows.map(val)); if (v > 1) cmp = { pct: Math.round((tot - v) / v * 100), v, full }; } }
  const peak = M.bk.reduce((m, b) => !m || b.sum > m.sum ? b : m, null);
  const tiles = [
    { label: st.app ? appName(st.app) : dir === 'down' ? 'Downloaded' : dir === 'up' ? 'Uploaded' : 'Data used', value: fmtMB(tot), note: cmp ? `${cmp.pct > 0 ? '▲' : cmp.pct < 0 ? '▼' : ''} ${Math.abs(cmp.pct).toLocaleString()}% vs ${fmtMB(cmp.v)} ${cmp.full ? 'the period before' : 'by this point last time'}` : 'no earlier period to compare' },
    { label: 'Download', value: fmtMB(T.rx), note: T.rx + T.tx ? Math.round(T.rx / (T.rx + T.tx) * 100) + '% of the total' : '' },
    { label: 'Upload', value: fmtMB(T.tx), note: T.rx + T.tx ? Math.round(T.tx / (T.rx + T.tx) * 100) + '% of the total' : '' },
    days(M.r) > 1 ? { label: 'Average per day', value: fmtMB(tot / elapsed), note: `over ${elapsed} day${elapsed > 1 ? 's' : ''}` } : null,
    { label: `Busiest ${M.g}`, value: peak && peak.sum ? fmtMB(peak.sum) : '–', note: peak && peak.sum ? bucketText(peak.t, M.g) : 'no data' }
  ];
  if (CFG.capGB) { const a = cycle0(new Date()), b = cycle0(new Date(), 1), sv = [st.net, st.app]; st.net = st.app = ''; const u = totalOf([a, b]); [st.net, st.app] = sv; const used = (u.rx + u.tx) / 1000, pr = used / Math.max(1, (Date.now() - a) / 864e5) * days([a, b]);
    tiles.push({ label: 'Allowance this cycle', value: `${Math.round(used / CFG.capGB * 100)}% <small>of ${CFG.capGB.toLocaleString()} GB</small>`, note: `${fmt1(used)} GB used, on track for ${fmtN(pr)} GB by ${b.toLocaleDateString([], D1)}`, meter: used / CFG.capGB }); }
  $('dTiles').innerHTML = tileHtml(tiles.filter(Boolean));
  const multi = M.series.length > 1, cum = st.chart === 'total';
  $('dLegend').innerHTML = (cum ? '<span><i class="sw s1"></i>Running total</span>' : M.series.map(s => `<span><i class="sw box ${s.cls}"></i>${esc(s.name)}</span>`).join('')) + (M.prev ? '<span><i class="sw dp"></i>Period before</span>' : '');
  $('dNote').textContent = M.note; $('dNote').hidden = !M.note;
  if (!M.rows.length) $('dPlot').innerHTML = '<p class="muted pad">Nothing recorded for this selection. Try a longer period or clear a filter.</p>';
  else if (st.chart === 'heat') drawHeat(M); else if (st.chart === 'bars') drawBars(M); else drawLines(M, cum);
  $('dTableBox').hidden = !st.table;
  if (st.table) $('dTbl').innerHTML = `<thead><tr><th>${cap(M.g)}</th>${multi ? M.series.map(s => `<th class="num">${esc(s.name)}</th>`).join('') : ''}<th class="num">Total</th></tr></thead><tbody>` +
    M.bk.filter(b => b.sum > 0).reverse().map(b => `<tr><td>${bucketText(b.t, M.g)}</td>${multi ? b.v.map(v => `<td class="num">${v ? fmtMB(v) : ''}</td>`).join('') : ''}<td class="num"><b>${fmtMB(b.sum)}</b></td></tr>`).join('') + '</tbody>';
  // who used it
  const sv = st.app; st.app = ''; const ar = rowsFor(M.r, true, days(M.r) <= 2 ? 'hour' : 'day').rows; st.app = sv;
  const by = new Map(); ar.forEach(x => { const e = by.get(x.app) || { rx: 0, tx: 0 }; e.rx += x.rx; e.tx += x.tx; by.set(x.app, e); });
  const list = [...by.entries()].map(([k, e]) => ({ k, rx: e.rx, tx: e.tx, v: val(e) })).filter(e => e.v > 0.05).sort((a, b) => b.v - a.v), at = sum(list.map(e => e.v)) || 1, mx = list.length ? list[0].v : 1, more = $('dApps').dataset.all === '1';
  $('dApps').innerHTML = !U.apps.length ? `<p class="muted">${MAC ? 'Per-app figures start with the next check.' : 'Per-app figures are not available on this computer.'}</p>` : list.length ? list.slice(0, more ? 60 : 10).map(e => `<button class="uapp${U.apps[e.k] === st.app ? ' on' : ''}" data-app="${esc(U.apps[e.k])}" title="${fmtMB(e.rx)} down, ${fmtMB(e.tx)} up"><span class="uname">${esc(appName(U.apps[e.k]))}</span><span class="app-bar"><span style="width:${(e.v / mx * 100).toFixed(1)}%"></span></span><span class="uval">${fmtMB(e.v)}</span><span class="upct">${e.v / at >= .01 ? Math.round(e.v / at * 100) + '%' : '<1%'}</span></button>`).join('') + (list.length > 10 ? `<button class="linkbtn mt" id="dMore">${more ? 'Show fewer' : `Show all ${Math.min(60, list.length)} apps`}</button>` : '') : '<p class="muted">No app used data in this period.</p>';
  const sn = st.net; st.net = ''; const nr = rowsFor(M.r, false, 'day').rows; st.net = sn;
  const nb = U.nets.map((n, i) => ({ n, v: sum(nr.filter(x => x.net === i).map(val)) })).filter(e => e.v > 0).sort((a, b) => b.v - a.v), nt = sum(nb.map(e => e.v)) || 1;
  $('dNets').innerHTML = nb.length ? nb.map(e => `<button class="uapp${e.n.name === st.net ? ' on' : ''}" data-net="${esc(e.n.name)}"><span class="uname">${esc(e.n.name)}</span><span class="app-bar"><span style="width:${(e.v / nb[0].v * 100).toFixed(1)}%"></span></span><span class="uval">${fmtMB(e.v)}</span><span class="upct">${Math.round(e.v / nt * 100)}%</span></button>`).join('') : '<p class="muted">No network used in this period.</p>';
  $('dSync').textContent = `Updated ${ago(toDate(U.syncedAt))}. ` + (firstDay ? `History goes back to ${firstDay.toLocaleDateString([], { month: 'long', day: 'numeric' })}.` : '');
  last = M;
}
let last = null;
$('dApps').onclick = e => { if (e.target.id === 'dMore') { $('dApps').dataset.all = $('dApps').dataset.all === '1' ? '' : '1'; render(); return; } const b = e.target.closest('[data-app]'); if (b) change({ app: b.dataset.app === st.app ? '' : b.dataset.app, split: 'dir' }); };
$('dNets').onclick = e => { const b = e.target.closest('[data-net]'); if (b) change({ net: b.dataset.net === st.net ? '' : b.dataset.net }); };
$('dCsv').onclick = () => { if (!last) return; const M = last, r1 = v => Math.round(v * 100) / 100;
  download(`netpulse-data-${ymd(M.r[0])}-to-${ymd(new Date(+M.r[1] - 1))}.csv`, [['Start', 'Period'].concat(M.series.map(s => s.name + ' (MB)'), 'Total (MB)')].concat(M.bk.filter(b => b.sum > 0).map(b => [isoLocal(b.t), M.g].concat(b.v.map(r1), r1(b.sum))))); };
$('dCsvApps').onclick = () => { if (!last) return; const [a, b] = last.r, m = new Map(); rowsFor(last.r, true, 'day').rows.forEach(x => { const e = m.get(x.app) || [0, 0]; e[0] += x.rx; e[1] += x.tx; m.set(x.app, e); });
  download(`netpulse-apps-${ymd(a)}-to-${ymd(new Date(+b - 1))}.csv`, [['App', 'Download (MB)', 'Upload (MB)', 'Total (MB)']].concat([...m.entries()].sort((x, y) => y[1][0] + y[1][1] - x[1][0] - x[1][1]).map(([k, v]) => [appName(U.apps[k]), Math.round(v[0] * 100) / 100, Math.round(v[1] * 100) / 100, Math.round((v[0] + v[1]) * 100) / 100]))); };

/* ---------- collection controls ---------- */
const CTRL = ['interval', 'speedEvery', 'scanEvery', 'usageEvery', 'keepMonths', 'cycleDay', 'capAlert'];
function renderControls(){
  CTRL.forEach(k => { $('c-' + k).value = String(CFG[k]); }); if (document.activeElement !== $('c-capGB')) $('c-capGB').value = CFG.capGB || '';
  const each = MAC ? 10 : 15, mb = CFG.speedEvery ? each * 1440 / CFG.speedEvery * 30 : 0; $('cSpeedNote').textContent = mb ? `Uses up to ${fmtMB(mb)} a month (${each} MB per check).` : 'Off. The "Run speed check" button still works.';
  const p = isPaused(); $('cPause').hidden = !!p; $('cResume').hidden = !p;
  $('cState').className = 'pill ' + (p ? 'warn' : 'good'); $('cState').lastElementChild.textContent = p ? (CFG.pausedUntil === 'forever' ? 'Paused until you resume' : 'Paused until ' + fmtFull(new Date(CFG.pausedUntil))) : 'Collecting';
}
async function saveCfg(o, msg){ try { CFG = Object.assign(CFG, await api('/api/config', o)); renderControls(); renderStatus(); renderBanner(); if (ui.tab === 'data') render(); if (msg) toast(msg); } catch (e) { toast('Could not save: ' + e.message); renderControls(); } }
CTRL.forEach(k => { $('c-' + k).onchange = e => saveCfg({ [k]: +e.target.value }, 'Saved.'); });
$('c-cycleDay').innerHTML = Array.from({ length: 28 }, (_, i) => opt(i + 1, 'Day ' + (i + 1))).join('');
$('c-capGB').onchange = e => { const v = Math.max(0, Math.round(+e.target.value || 0)); saveCfg({ capGB: v }, v ? `Allowance set to ${v.toLocaleString()} GB.` : 'Allowance removed.'); };
$('cPause').onchange = e => { const v = e.target.value, d = new Date(); e.target.value = ''; if (!v) return; if (v === 'tomorrow') { d.setDate(d.getDate() + 1); d.setHours(8, 0, 0, 0); } else if (v !== 'forever') d.setMinutes(d.getMinutes() + +v);
  saveCfg({ pausedUntil: v === 'forever' ? 'forever' : `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:00` }, 'Collection paused.'); };
$('cResume').onclick = () => saveCfg({ pausedUntil: '' }, 'Collecting again.');
async function sync(full, btn, label){ btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Updating…'; const was = U && U.syncedAt;
  try { await api('/api/usage/sync', full ? { full: true } : { full: false }); for (let i = 0; i < (full ? 60 : 20); i++) { await new Promise(r => setTimeout(r, 2000)); await load(); if (U && U.syncedAt !== was) { toast('Data usage is up to date.'); break; } } } catch (e) { toast(e.message); } finally { btn.disabled = false; btn.textContent = label; } }
$('cSync').onclick = e => sync(false, e.currentTarget, 'Update now'); $('cFull').onclick = e => sync(true, e.currentTarget, 'Re-read full history');

document.addEventListener('np-tab', e => { if (e.detail === 'data') { load(); render(); renderControls(); } });
document.addEventListener('np-config', () => { renderControls(); if (ui.tab === 'data') render(); });
let rs; window.addEventListener('resize', () => { if (ui.tab === 'data') { clearTimeout(rs); rs = setTimeout(render, 150); } });
load(); renderControls(); setInterval(() => { if (!document.hidden) load(); }, 60000);
})();
