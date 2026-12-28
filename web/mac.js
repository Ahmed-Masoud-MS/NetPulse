'use strict';
/* NetPulse for Mac - loaded only by the Mac service, after app.js, data.js and tools.js.
   It puts the Mac wording on the page, builds the "This Mac" page and replaces the few parts that work differently on macOS.
   Windows never loads this file. */
(() => {
/* ---------- wording: the Mac text sits next to the Windows text in index.html ---------- */
document.querySelectorAll('[data-mac]').forEach(e => { e.innerHTML = e.dataset.mac; });
document.querySelectorAll('[data-mac-only]').forEach(e => { e.hidden = false; });
Object.assign(FRIENDLY, { 'zoom.us': 'Zoom', Python: 'Python (incl. NetPulse)', '(system)': 'System and unattributed' });
Object.assign(FIX_LABEL, { slow: 'See what is using it', space: 'See what fills it' });
RANGES['30d'] = 30 * 864e5; RANGES['1y'] = 365 * 864e5; RANGE_NAME['30d'] = '30 days'; RANGE_NAME['1y'] = 'year';

const strained = s => s && (s.memLevel === 'warn' || s.memLevel === 'critical');
const MEM_WORDS = { normal: 'plenty of room', warn: 'under strain', critical: 'nearly out of memory' };
const gb = mb => mb >= 1000 ? fmt1(mb / 1024) + ' GB' : Math.round(mb) + ' MB';
const diskLow = s => s && s.diskFreeGB != null && (s.diskFreeGB < 20 || (s.diskSizeGB && s.diskFreeGB / s.diskSizeGB < .1));
const fillingUp = t => t.fullInDays != null && t.fullInDays <= 30;
const tag = (text, sev) => `<span class="tag ${sev}">${esc(text)}</span>`;
const days = n => `${n.toLocaleString()} day${n === 1 ? '' : 's'}`;

/* ---------- records written by earlier versions ---------- */
window.macRecords = list => list.forEach((e, i) => {
  if (e.span == null) e.span = i ? Math.min(300, (e.t - list[i - 1].t) / 1000) : 120;
  // they stored memory pressure as "memory used", and a processor speed macOS never gave them
  if (e.sys && (e.v || 0) < 4) e.sys = Object.assign({}, e.sys, { memPressure: e.sys.ramPct, ramPct: null, ramUsedGB: null, perfAvg: null, perfMin: null });
});
window.macCsv = s => [s.memPressure, s.battery ? s.battery.pct : null, s.watts, s.thermalLevel != null ? s.thermal : null, s.diskFreeGB];

/* ---------- long-term figures from the local service ---------- */
let info = null, infoRange = '', infoKey = '';
if (!['now', 'today', '7d', '30d'].includes(ui.macApps)) ui.macApps = 'now';
if (!['cpu', 'mem', 'disk', 'energy', 'conn', 'data'].includes(ui.macSort)) ui.macSort = 'cpu';
async function loadInfo(){
  const wanted = () => ['7d', '30d', '1y'].includes(ui.macSpan) ? ui.macSpan : '24h', range = wanted(), key = range + '|' + (+generated);
  if (key === infoKey) return false;
  infoKey = key;
  try {
    const r = await fetch('/api/mac?range=' + range, { cache: 'no-store' }); if (!r.ok) throw 0;
    const j = await r.json(); if (range !== wanted()) return false;
    info = j; infoRange = range; return true;
  } catch (e) { infoKey = ''; return false; }
}
const facts = () => (info && info.facts) || {};

/* ---------- score: macOS fills memory on purpose, so pressure counts, not "memory used" ---------- */
const baseScores = computeScores;
computeScores = () => {
  const sc = baseScores(), ss = inRange(recs).filter(r => r.sys && r.sys.cpuAvg != null);
  if (!ss.length) return sc;
  const share = test => ss.filter(r => test(r.sys)).length / ss.length, ram = ss.map(r => r.sys.ramPct).filter(v => v != null);
  sc.ramPk = ram.length ? Math.max(...ram) : null;
  sc.pc = clamp(Math.round(100 - Math.max(0, sc.cpu - 40) * 1.2 - share(strained) * 40 - share(s => s.memLevel === 'critical') * 40 - share(s => s.thermalLevel >= 2) * 50));
  return sc;
};

/* ---------- Overview ---------- */
/* the eight cards are all about the Mac: the internet has its own card further down */
window.macCards = (cards, ser) => {
  const s = (lastRec && lastRec.sys) || {}, n = gNow(), sys = k => ser(r => r.sys ? r.sys[k] : null), lastV = a => a.length ? a[a.length - 1].v : null, avgV = a => mean(a.map(p => p.v)), maxV = a => a.length ? Math.max(...a.map(p => p.v)) : null;
  const cpu = sys('cpuAvg'), used = sys('ramUsedGB'), press = sys('memPressure'), swap = sys('swapGB'), chip = sys('chipC'), gpu = sys('gpuLoad'), disk = sys('diskFreeGB'), bat = ser(r => r.sys && r.sys.battery ? r.sys.battery.pct : null), watts = sys('watts');
  const tight = inRange(recs).filter(r => r.sys && strained(r.sys)), lv = n.h ?? s.thermalLevel, t = (info && info.trend) || {}, total = n.total ?? s.ramTotalGB;
  cards.splice(0, cards.length,
    ['Processor', cpu, fmtN(n.cpu ?? lastV(cpu)), '%', `average ${fmtN(avgV(cpu))}% · peak ${fmtN(maxV(sys('cpuMax')))}%`, v => fmtN(v) + '%'],
    ['Memory in use', used, fmt1(n.used ?? lastV(used)), 'GB', `${total ? `of ${fmt1(total)} GB · ` : ''}${MEM_WORDS[n.level || s.memLevel] || ''}`, v => fmt1(v) + ' GB'],
    ['Memory pressure', press, fmtN(n.press ?? lastV(press)), '%', tight.length ? `under strain for ${fmtDur(timeOf(tight))}` : 'never under strain', v => fmtN(v) + '%'],
    ['Swap (memory on the disk)', swap, fmt1(n.swap ?? lastV(swap)), 'GB', `peak ${fmt1(maxV(swap))} GB · much slower than memory`, v => fmt1(v) + ' GB'],
    ['Chip temperature', chip, fmtN(n.chip ?? lastV(chip)), '°C', `peak ${fmtN(maxV(chip))} °C${lv != null ? ' · ' + HEAT_WORD[lv].toLowerCase() : ''}`, v => fmtN(v) + ' °C'],
    ['Graphics', gpu, fmtN(n.gpu ?? lastV(gpu)), '%', `average ${fmtN(avgV(gpu))}% · peak ${fmtN(maxV(gpu))}%`, v => fmtN(v) + '%'],
    ['Free disk space', disk, fmtN(lastV(disk)), 'GB', (s.diskSizeGB ? `of ${fmtN(s.diskSizeGB)} GB` : '') + (t.fullInDays ? ` · full in about ${days(t.fullInDays)}` : ''), v => fmtN(v) + ' GB'],
    bat.length ? ['Battery', bat, fmtN(lastV(bat)), '%', s.battery ? esc(s.battery.state || '') : '', v => fmtN(v) + '%']
      : ['Power use', watts, fmtN(lastV(watts)), 'W', `average ${fmtN(avgV(watts))} W`, v => fmtN(v) + ' W']);
};
window.macInsights = (sc, rs, rn) => {
  const ss = rs.filter(r => r.sys && r.sys.cpuAvg != null), s = (lastRec && lastRec.sys) || {}, out = [];
  const time = list => fmtDur(sum(list.map(r => r.span || 120))), c = topOf(s.topCpu), m = topOf(s.topRam), tight = ss.filter(r => strained(r.sys)), hot = ss.filter(r => r.sys.thermalLevel >= 2);
  out.push([sc.cpu > 80 ? 'crit' : sc.cpu > 50 ? 'warn' : 'good', `<b>Processor:</b> ${fmtN(sc.cpu)}% busy on average over the last ${rn}.` + (c ? ` Busiest app now: ${esc(friendly(c[0]))} (${fmt1(c[1])}%).` : '')]);
  if (tight.length) out.push([tight.some(r => r.sys.memLevel === 'critical') ? 'crit' : 'warn', `<b>Memory:</b> under strain for ${time(tight)} in the last ${rn}.` + (m ? ` Biggest user now: ${esc(friendly(m[0]))} (${gb(m[1])}).` : '')]);
  else if (ss.some(r => r.sys.memLevel)) out.push(['good', '<b>Memory:</b> enough room the whole time. A Mac fills its memory on purpose, so a high "used" number is normal.']);
  if (hot.length) out.push(['crit', `<b>Heat:</b> your Mac was hot for ${time(hot)}, and macOS slowed it down. Give it some air, or close heavy apps.`]);
  else if (ss.some(r => r.sys.thermalLevel != null)) out.push(['good', `<b>Heat:</b> no sign of overheating.${s.chipC != null ? ` Chip at ${fmtN(s.chipC)} °C in the last check.` : ''}`]);
  else if (ss.some(r => r.v >= 4)) out.push(['info', '<b>Heat:</b> macOS did not report it in the last checks.']);
  const f = facts(), t = (info && info.trend) || {};
  if (f.hasBattery && f.maxPct) out.push([f.worn ? 'warn' : 'good', `<b>Battery:</b> holds ${f.maxPct}% of what it did when new.` + (f.worn ? ' Consider a battery service.' : '')]);
  if (f.smart && !/^(Verified|Not Supported)$/.test(f.smart)) out.push(['crit', `<b>Disk health:</b> the disk reports "${esc(f.smart)}". Back up your files now.`]);
  if (s.diskFreeGB != null) out.push([diskLow(s) ? (s.diskFreeGB < 8 ? 'crit' : 'warn') : fillingUp(t) ? 'warn' : 'good', `<b>Disk:</b> ${fmtN(s.diskFreeGB)} GB free.` + (t.fullInDays ? ` At this pace it is full in about ${days(t.fullInDays)}.` : '')]);
  if (lastRec && lastRec.vpn) out.push(['info', '<b>VPN:</b> a VPN is on, so speed and ping include the detour it takes.']);
  const hits = sc.outs.map(o => ss.find(r => r.t >= o.t && r.t - o.t < 4 * 60e3)).filter(Boolean);
  if (hits.length) { const busy = hits.filter(r => (r.sys.cpuMax || 0) > 90 || strained(r.sys)).length;
    out.push([busy ? 'warn' : 'info', busy ? `<b>Drops and load:</b> ${busy} of ${hits.length} drops happened while the Mac was very busy.` : '<b>Drops and load:</b> the Mac was not under heavy load during the drops, so it is not causing them.']); }
  return out;
};

/* ---------- right after waking up, old data is normal ---------- */
let wokeAt = 0, asked = 0;
const stale = () => D && !isPaused() && Date.now() - generated > staleMs(), justWoke = () => stale() && Date.now() - wokeAt < 6 * 60e3;
const baseBanner = renderBanner, baseStatus = renderStatus;
renderBanner = () => {
  baseBanner();
  if (justWoke()) $('banner').textContent = 'Your Mac just woke up. The first new check is ready in about 2 minutes.';
  if (stale() && Date.now() - asked > 20e3) {
    asked = Date.now();
    fetch('/api/awake', { cache: 'no-store' }).then(r => r.json()).then(j => { wokeAt = j.seconds == null ? 0 : Date.now() - j.seconds * 1000; if (justWoke()) { renderBanner(); renderStatus(); } }).catch(() => {});
  }
};
renderStatus = () => {
  baseStatus(); const st = $('status');
  if (justWoke() && st.lastElementChild.textContent === 'Not collecting') { st.className = 'pill info'; st.lastElementChild.textContent = 'Just woke up'; }
};

/* ---------- This Mac page: where the numbers come from ----------
   Live: the local service measures every 2 seconds while this page is open (/api/mac/live) and keeps the last hour.
   24 hours: the 2 minute checks in data.json. Longer: hourly and daily figures from /api/mac. */
RANGES.live = 5 * 60e3; RANGES['1h'] = 3600e3; RANGE_NAME.live = '5 minutes'; RANGE_NAME['1h'] = 'hour';
const VIEWS = [['sum', 'Summary'], ['cpu', 'Processor'], ['mem', 'Memory'], ['disk', 'Disk'], ['heat', 'Heat'], ['power', 'Battery']];
const SPANS = [['live', 'Live'], ['1h', '1 hour'], ['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days'], ['1y', '1 year']];
const VIEW_SORT = { sum: 'cpu', cpu: 'cpu', mem: 'mem', disk: 'disk', heat: 'energy', power: 'energy' };
if (!VIEWS.some(v => v[0] === ui.macView)) ui.macView = 'sum';
if (!SPANS.some(s => s[0] === ui.macSpan)) ui.macSpan = 'live';
const L = { pts: [], hour: [], hourAt: 0, apps: [], appsAt: 0, st: {}, ok: null, busy: false, paused: 0 };
const clock = () => L.paused || Date.now();                          // stands still while the page is paused
let zoom = null;                                                    // {x0, x1}: one moment opened from the Summary, instead of the chosen range
const span = () => zoom ? 'zoom' : ui.macSpan;
/* your limits: kept by the local service, which sends its alerts at the same ones */
const lim = (k, std) => CFG[k] == null ? std : CFG[k], cpuLimit = () => lim('limCpu', 90) || 90, busyFrom = () => Math.round(cpuLimit() * 2 / 3);
const limitLine = () => ({ v: cpuLimit(), label: lim('limCpu', 90) ? `Your limit, ${cpuLimit()}%` : 'Very busy, 90%' });
const put = (id, html) => { const e = $(id); if (e && e.npHtml !== html) { e.npHtml = html; e.innerHTML = html; } };        // only touches the page when something changed
const any = (pts, k) => pts.some(p => p[k] != null), warmth = () => any(L.pts, 'tchip') || any(L.pts, 'btemp');
const lastLive = () => { const p = L.pts[L.pts.length - 1]; return p && clock() - p.t < 40e3 ? p : null; };
const recent = (k, s) => mean(L.pts.filter(p => p[k] != null && p.t > clock() - s * 1000).map(p => p[k]));
const fromLive = p => Object.assign(p, { t: new Date(p.t), cpu: p.u == null ? null : Math.round((p.u + p.s) * 10) / 10, cpuMax: p.hi, top: p.a });
let flatOf = null, flatPts = [];
const flat = () => { if (flatOf !== entries) { flatOf = entries; flatPts = entries.filter(e => e.sys).map(e => { const s = e.sys;
  return { t: e.t, cpu: s.cpuAvg, cpuMax: s.cpuMax, gpu: s.gpuLoad, ram: s.ramPct, press: s.memPressure, swap: s.swapGB, bat: s.battery ? s.battery.pct : null, watts: s.watts, btemp: s.batTempC,
    disk: s.diskFreeGB, io: s.diskMBs, dr: s.diskRead, dw: s.diskWrite, tchip: s.chipC, tgpu: s.gpuC, tssd: s.ssdC, h: s.thermalLevel, top: topOf(s.topCpu), topMem: topOf(s.topRam) }; }); } return flatPts; };
/* {pts, x0, x1, gap}: the points of the chosen range, its edges, and how far apart two points may be before the line breaks. pts is null while loading. */
function slice(){
  const r = span(), x1 = zoom ? zoom.x1 : clock(); let pts, gap = gapMs(), x0 = zoom ? zoom.x0 : x1 - RANGES[r];
  if (zoom) pts = flat().filter(p => p.t <= x1);
  else if (r === 'live') { pts = L.pts; gap = 40e3; }
  else if (r === '1h' && !L.hourAt && L.ok !== false && !L.paused) pts = null;
  else if (r === '1h') { const fine = L.hour.length ? L.hour : L.pts, first = fine.length ? fine[0].t : x1; pts = flat().filter(p => p.t < first - 20e3).concat(fine); }
  else if (r === '24h') pts = flat();
  else { pts = info && infoRange === r ? (info.points || []).map(p => Object.assign({}, p, { t: new Date(Math.min(toDate(p.t), x1)), dr: p.ior, dw: p.iow, h: p.therm })) : null; gap = r === '1y' ? 96 * 3600e3 : 150 * 60e3; }
  if (pts) { pts = pts.filter(p => p.t >= x0 && p.t <= x1); if (pts.length && !['live', '1h', 'zoom'].includes(r)) x0 = Math.max(x0, pts[0].t - .04 * (x1 - pts[0].t), x1 - RANGES[r]); }
  return { pts, x0: Math.min(x0, x1 - 60e3), x1, gap };
}

/* ---------- one chart for all dashboards: areas, lines, stacks, and a tooltip that stays while the chart moves on ---------- */
const pointer = {};
function plot(id, o){
  if (!$(id)) return;
  const { pts, x0, x1, gap } = o.data || slice(), c = setup(id, o.h || 230), { svg, W, H, box } = c, mini = !!o.mini, live = !o.data && span() === 'live', series = o.series.filter(s => pts && any(pts, s.k)), m = mini ? { l: o.left || 46, r: 6, t: 8, b: 22 } : { l: 50, r: series.length > 1 ? 58 : 14, t: 14, b: 28 };
  const list = (pts || []).filter(p => series.some(s => p[s.k] != null)), top = p => o.stack ? sum(series.map(s => p[s.k] || 0)) : Math.max(...series.map(s => Math.max(p[s.k] ?? 0, s.band ? p[s.k + 'Hi'] ?? 0 : 0)));
  const peak = Math.max(o.floor || 1, ...list.map(p => top(p) * (o.step ? 1 : 1.12))), step = o.max ? o.max / (mini ? 2 : 4) : o.step || niceStep(peak / (mini ? 2 : 4)), yMax = o.max || step * Math.ceil(peak / step);
  const X = t => m.l + (t - x0) / (x1 - x0) * (W - m.l - m.r), Y = v => m.t + (1 - Math.min(v, yMax) / yMax) * (H - m.t - m.b);
  svg.setAttribute('aria-label', o.label);
  if ($(id + 'L')) put(id + 'L', series.length > 1 || mini || (o.ref && series.length) ? series.map(s => `<span><i class="sw ${s.cls}"></i>${s.name}</span>`).join('') + (o.ref ? `<span><i class="sw rf"></i>${o.ref.label}</span>` : '') : '');
  for (let v = 0; v <= yMax + 1e-9; v += step) {
    el('line', { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v), class: v === 0 ? 'base' : 'gl' }, svg);
    el('text', { x: m.l - 8, y: Y(v) + 4, class: 'tick', 'text-anchor': 'end' }, svg).textContent = o.axis(v);
  }
  const slim = W < 480, n = live ? (mini ? 1 : 5) : Math.max(2, Math.min(mini ? 3 : 7, Math.floor((W - m.l - m.r) / 110)));
  for (let i = 0; i <= n; i++) { const t = x0 + (x1 - x0) * i / n;
    el('text', { x: X(t), y: H - (mini ? 5 : 8), class: 'tick', 'text-anchor': i === 0 ? 'start' : i === n ? 'end' : 'middle' }, svg).textContent = live ? (i === n ? 'now' : `${5 * (n - i) / n} min${i || (slim && !mini) ? '' : ' ago'}`) : fmtTick(new Date(t), x1 - x0); }
  const asleep = x1 - x0 < 8 * 864e5 ? naps.filter(z => z.to > x0 && z.from < x1) : [];
  asleep.forEach(z => { const a = X(Math.max(x0, z.from)); el('rect', { x: a, y: m.t, width: Math.max(1, X(Math.min(x1, z.to)) - a), height: H - m.t - m.b, class: 'nap' }, svg); });
  if (zoom && !o.data && !mini) { const a = X(Math.max(x0, zoom.a)); el('rect', { x: a, y: m.t, width: Math.max(2, X(Math.min(x1, zoom.b)) - a), height: H - m.t - m.b, class: 'mark' }, svg); }       // the moment you clicked
  if (o.ref && o.ref.v <= yMax) el('line', { x1: m.l, x2: W - m.r, y1: Y(o.ref.v), y2: Y(o.ref.v), class: 'ref' }, svg);
  if (!list.length) el('text', { x: (m.l + W - m.r) / 2, y: (m.t + H - m.b) / 2, class: 'empty', 'text-anchor': 'middle' }, svg).textContent = !pts ? 'Loading…' : live && L.pts.length < 3 ? 'Measuring…' : o.empty || 'Nothing measured in this time yet';
  const under = new Map(), ends = [];                               // stacked: where the series below ended
  series.forEach(s => {
    const own = list.filter(p => p[s.k] != null), segs = []; let cur = [];
    own.forEach((p, i) => { if (i && p.t - own[i - 1].t > gap) { segs.push(cur); cur = []; } cur.push(p); });
    if (cur.length) segs.push(cur);
    const lo = p => o.stack ? under.get(p) || 0 : 0, hi = p => lo(p) + p[s.k], at = (f, g) => g.map(p => `${X(p.t).toFixed(1)},${Y(f(p)).toFixed(1)}`);
    segs.forEach(g => {
      if (g.length < 2) { el('circle', { cx: X(g[0].t), cy: Y(hi(g[0])), r: 3, class: 'dot ' + s.cls }, svg); return; }
      if (s.band && g.some(p => p[s.k + 'Hi'] != null)) el('path', { d: `M${at(p => p[s.k + 'Hi'] ?? p[s.k], g).join('L')}L${at(p => p[s.k + 'Lo'] ?? p[s.k], g).reverse().join('L')}Z`, class: 'fa ' + s.cls }, svg);
      else if (s.area) el('path', { d: `M${at(hi, g).join('L')}L${at(lo, g).reverse().join('L')}Z`, class: 'fa ' + s.cls }, svg);
      el('path', { d: 'M' + at(hi, g).join('L'), class: 'line ' + s.cls }, svg);
    });
    if (own.length && series.length > 1 && !mini) { const e = own[own.length - 1]; ends.push({ text: s.short || s.name, y: Y(hi(e)) + 4 }); }
    if (o.stack) own.forEach(p => under.set(p, hi(p)));
  });
  ends.sort((a, b) => a.y - b.y); ends.forEach((e, i) => { if (i && e.y - ends[i - 1].y < 13) e.y = ends[i - 1].y + 13; });
  const over = ends.length ? Math.max(0, ends[ends.length - 1].y - (H - m.b + 2)) : 0;
  ends.forEach(e => { el('text', { x: W - m.r + 8, y: e.y - over, class: 'dlabel' }, svg).textContent = e.text; });
  const cross = el('line', { y1: m.t, y2: H - m.b, class: 'cross', visibility: 'hidden' }, svg), dots = series.map(s => el('circle', { r: 5, class: 'hdot ' + s.cls, visibility: 'hidden' }, svg));
  const hide = () => { c.tip.hidden = true; [cross, ...dots].forEach(e => e.setAttribute('visibility', 'hidden')); };
  const show = x => {
    const b = svg.getBoundingClientRect(), mx = (x - b.left) * (W / b.width), t = x0 + (mx - m.l) / (W - m.l - m.r) * (x1 - x0); let best = null;
    for (const p of list) if (!best || Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
    if (best && Math.abs(X(best.t) - mx) > (o.data && o.data.gap > 864e5 ? 90 : 40)) best = null;
    const nap = best ? null : asleep.find(z => t >= z.from && t <= z.to);
    if (!best) { hide(); if (nap) placeTip(c, { clientX: x }, `<div class="tt-time">${nap.kind === 'off' ? 'Turned off' : 'Asleep'}</div><div class="tt-sub">${fmtFull(new Date(nap.from))} to ${fmtTime(new Date(nap.to))}</div>`); return; }
    const bx = X(best.t); let acc = 0;
    cross.setAttribute('x1', bx); cross.setAttribute('x2', bx); cross.setAttribute('visibility', 'visible');
    series.forEach((s, i) => { const v = best[s.k]; if (v == null) { dots[i].setAttribute('visibility', 'hidden'); return; }
      acc = o.stack ? acc + v : v; dots[i].setAttribute('cx', bx); dots[i].setAttribute('cy', Y(acc)); dots[i].setAttribute('visibility', 'visible'); });
    const range = s => best[s.k + 'Hi'] != null && best[s.k + 'Hi'] !== best[s.k + 'Lo'] ? `<div class="tt-sub">between ${o.fmt(best[s.k + 'Lo'])} and ${o.fmt(best[s.k + 'Hi'])}</div>` : '';
    placeTip(c, { clientX: x }, `<div class="tt-time">${x1 - x0 <= 3700e3 ? best.t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : fmtFull(best.t)}</div>` +
      series.map(s => best[s.k] == null ? '' : row(s.cls, s.name, o.fmt(best[s.k])) + range(s)).join('') + (o.more ? o.more(best) : ''));
  };
  box.onpointermove = ev => { pointer[id] = ev.clientX; show(ev.clientX); };
  box.onpointerleave = () => { delete pointer[id]; hide(); };
  if (pointer[id] != null) show(pointer[id]);
}

/* ---------- building blocks ---------- */
const HEAT_WORD = ['Normal', 'Warm', 'Hot', 'Very hot'], HEAT_SEV = ['good', 'warn', 'crit', 'crit'], LEVELS = ['normal', 'warn', 'critical'];
const heatNote = lv => lv >= 2 ? 'macOS is slowing it down to cool off' : lv === 1 ? 'heavy work may run a little slower' : 'not slowed down';
const MEM_TAG = { normal: ['fine', 'good'], warn: ['strained', 'warn'], critical: ['full', 'crit'] };
const memTag = level => MEM_TAG[level] ? tag(...MEM_TAG[level]) : '';
const deg = v => fmtN(v) + ' °C', mbs = v => (v >= 1000 ? fmt1(v / 1000) + ' GB' : v < 10 ? fmt1(v) + ' MB' : fmtN(v) + ' MB') + '/s';
const unit = text => text.replace(/ (\S+)$/, ' <small>$1</small>');
const barRow = (name, share, value, title) => `<div class="busy-row" title="${esc(title || name)}"><span class="busy-name">${name}</span><span class="app-bar"><span style="width:${Math.max(1, Math.min(100, share)).toFixed(0)}%"></span></span><span class="busy-val">${value}</span></div>`;
const factRow = (name, value, note) => `<li><div><span>${name}</span><b>${value}</b></div>${note ? `<p>${note}</p>` : ''}</li>`;
/* the last check, brought up to date with the live readings */
function nowSys(){
  const s = Object.assign({}, (lastRec && lastRec.sys) || {}), p = lastLive(), m = L.st.mem || {}, map = k => Object.fromEntries(L.apps.filter(a => a[k] > 0).map(a => [a.n, a[k]]));
  if (!p) return lastRec && lastRec.sys ? s : null;
  Object.assign(s, { cpuAvg: recent('cpu', 30), memLevel: LEVELS[p.ml] || s.memLevel, ramPct: p.ram ?? s.ramPct, ramUsedGB: m.used ?? s.ramUsedGB, ramTotalGB: m.total ?? s.ramTotalGB, swapGB: p.swap ?? s.swapGB,
    thermalLevel: p.h ?? s.thermalLevel, chipC: p.tchip ?? null, moving: recent('si', 30) + recent('so', 30), lowPower: L.st.saver ?? s.lowPower, uptimeDays: L.st.up ?? s.uptimeDays });
  if (s.thermalLevel != null) s.thermal = HEAT_WORD[s.thermalLevel];
  if (L.apps.length) Object.assign(s, { topCpu: map('cpu'), topRam: map('mem') });
  const d = (L.st.drives || [])[0]; if (d) Object.assign(s, { diskFreeGB: d.free, diskSizeGB: d.size });
  return s;
}
const busiest = () => { const a = L.apps.slice().sort((x, y) => y.cpu - x.cpu)[0]; return a && a.cpu > 0 ? a : null; };
const weekRecs = () => recs.filter(r => r.sys && r.t > Date.now() - 7 * 864e5);
const timeOf = list => sum(list.map(r => r.span || 120));

/* hour by hour for the last 7 days */
function heatmap(id, key, bins, fmt, what, intro){
  const w = info && info.week && info.week[key]; if (!$(id)) return;
  put(id + 'D', intro);
  if (!w || !Object.keys(w).length) { put(id, `<p class="muted pad">${info ? 'The first hours appear after an hour of measuring.' : 'Loading…'}</p>`); return; }
  const levelOf = v => 'h' + (1 + bins.filter(b => v >= b).length), head = `<span></span>${Array.from({ length: 24 }, (_, h) => `<span class="hm-h">${h % 3 ? '' : pad(h)}</span>`).join('')}`; let best = null, rows = '';
  for (let d = 6; d >= 0; d--) { const day = new Date(); day.setHours(0, 0, 0, 0); day.setDate(day.getDate() - d);
    rows += `<span class="hm-d">${day.toLocaleDateString([], { weekday: 'short', day: 'numeric' })}</span>`;
    for (let h = 0; h < 24; h++) { const at = new Date(day); at.setHours(h); const v = w[isoLocal(at).slice(0, 13)], z = v == null && napIn(+at, +at + 3600e3), text = `${fmtDay(at)}, ${pad(h)}:00`;
      if (v != null && (!best || v > best.v)) best = { v, text };
      rows += `<i class="hx ${v != null ? levelOf(v) : z ? 'zz' : ''}" data-tip="${esc(text)}: ${v != null ? fmt(v) + ' on average' : z ? (z.kind === 'off' ? 'turned off' : 'asleep') : 'no data'}"></i>`; } }
  put(id, `<div class="hm">${head}${rows}</div><div class="legend mt">${bins.map((b, i) => `<span><i class="sw box h${i + 1}"></i>${i ? `${bins[i - 1]} to ` : 'under '}${fmt(b)}</span>`).join('')}<span><i class="sw box h${bins.length + 1}"></i>${fmt(bins[bins.length - 1])} and up</span><span><i class="sw box st-sleep"></i>Asleep or off</span></div><div class="hm-tip" hidden></div>`);
  put(id + 'D', `${intro} ${what} hour: ${best.text} (${fmt(best.v)} on average).`);
}
document.addEventListener('pointerover', e => {
  const cell = e.target.closest && e.target.closest('.hx'), tip = cell ? cell.closest('.hm').parentElement.querySelector('.hm-tip') : null;
  document.querySelectorAll('.hm-tip').forEach(t => { if (t !== tip) t.hidden = true; });
  if (!tip) return;
  tip.textContent = cell.dataset.tip; tip.hidden = false;
  const p = tip.parentElement.getBoundingClientRect(), r = cell.getBoundingClientRect();
  tip.style.left = Math.max(0, Math.min(p.width - tip.offsetWidth, r.left - p.left + r.width / 2 - tip.offsetWidth / 2)) + 'px'; tip.style.top = (r.top - p.top - tip.offsetHeight - 6) + 'px';
});

/* the busiest moments of the chosen range, each with the app behind it */
function drawMoments(){
  const r = span(), apart = { live: 25e3, '1h': 3 * 60e3, zoom: 5 * 60e3, '24h': 45 * 60e3, '7d': 4 * 3600e3 }[r];
  if (!apart) { put('mMoments', '<p class="muted">The app behind each moment is kept for 7 days. Choose 7 days or less.</p>'); return; }
  const pts = r === '7d' ? flat() : slice().pts, out = []; if (!pts) { put('mMoments', '<p class="muted">Loading…</p>'); return; }
  for (const p of pts.filter(p => p.cpu != null && p.top && (zoom || p.t > Date.now() - RANGES[r])).sort((a, b) => b.cpu - a.cpu)) {
    if (out.length === 5) break;
    if (!out.some(o => Math.abs(o.t - p.t) < apart)) out.push(p);
  }
  put('mMoments', out.length ? out.map(p => barRow(`<button class="alink" data-app="${esc(p.top[0])}">${esc(NPAppName(p.top[0]))}</button><small>${r === 'live' || r === '1h' ? fmtTime(p.t) : fmtFull(p.t)}, its share ${fmt1(p.top[1])}%</small>`, p.cpu, fmtN(p.cpu) + '%', `The whole Mac was ${fmtN(p.cpu)}% busy`)).join('')
    : '<p class="muted">Nothing measured in this time yet.</p>');
}

/* ---------- the six views ---------- */
const card = (w, title, body, desc = '', id = '') => `<section class="card ${w}"><h2>${title}</h2><p class="desc"${id ? ` id="${id}"` : ''}>${desc}</p>${body}</section>`;
const chart = id => `<div class="legend" id="${id}L"></div><div class="chart" id="${id}"></div>`;
const tiles = '<section class="grid-tiles w12 mtiles" id="mTiles"></section>';
const week = (id, title) => card('w12', title, `<div class="hm-box" id="${id}"></div>`, '', id + 'D');
const run = (id, label) => `<button class="btn" data-run="${id}">${label}</button>`;
const SKELETON = {
  sum: () => '<section class="card w12" id="mWhy"></section><div class="mcards w12" id="mCards"></div>' + (hiddenCard('lanes') ? '' : card('w12', EXTRAS.lanes, '<div class="lane-box" id="mLanes"></div>', '', 'mLanesD')) +
    (hiddenCard('events') ? '' : card(hiddenCard('follow') ? 'w12' : 'w7', EXTRAS.events, '<div class="chips" id="mEventsF"></div><ul class="feed" id="mEvents"></ul><button class="linkbtn mt" id="mEventsM" hidden></button>', '', 'mEventsD')) +
    (hiddenCard('follow') ? '' : card(hiddenCard('events') ? 'w12' : 'w5', EXTRAS.follow, '<div id="mFollow"></div>', '', 'mFollowD')),
  cpu: () => tiles + card('w8', 'Processor', chart('mCpu'), 'How busy the whole Mac is. 100% means every core is working.') +
    card('w4', 'Every core, right now', '<div class="cgrps" id="mCores"></div>', '', 'mCoresD') +
    card('w8', 'Graphics', chart('mGpu'), 'Video, games, video calls, large screens and AI features use it.') + card('w4', 'Busiest moments', '<div id="mMoments"></div>', 'What happened, and which app was behind it.') +
    week('mWeek', 'When is it busy?'),
  mem: () => tiles + card('w8', 'Memory', chart('mMem'), 'A Mac fills its memory on purpose. Only high pressure slows it down.') +
    card('w4', 'Where it goes, right now', '<div id="mParts"></div>') + card('w8', 'Memory moved to the disk (swap)', chart('mSwap'), 'When memory runs out, macOS parks some of it on the disk, which is much slower.') +
    card('w4', 'Is this enough memory for me?', '<div id="mEnough"></div>') + week('mWeek', 'When is memory tight?'),
  disk: () => tiles + card('w8', 'Reading and writing', chart('mIo'), 'Hours of it usually means syncing, indexing or a backup.') + card('w4', 'Space', `<div id="mDrives"></div><div class="mt">${run('space', 'See what fills it')}</div>`, '', 'mTrend') +
    card('w8', 'Free space', chart('mDisk'), 'On the Mac\'s own disk.') + card('w4', 'Health', '<ul class="facts" id="mFacts"></ul>'),
  heat: () => tiles + card('w8', 'Temperature', chart('mTemp'), '', 'mTempD') + card('w4', 'What is warming it up?', '<div id="mWarm"></div>', 'The apps using the most energy right now.') + week('mWeek', 'When does it get warm?'),
  power: () => tiles + card('w8', 'Power use', chart('mWatts'), 'What the whole Mac draws, screen included. Lower means longer on battery.') + card('w4', 'Battery health', `<ul class="facts" id="mFacts"></ul><div class="mt">${run('battery', 'Look closer')}</div>`) +
    card('w8', 'Charge', chart('mBat'), 'Grey areas are times your Mac was asleep.') + card('w4', 'While it sleeps', `<ul class="facts" id="mNap"></ul><div class="mt">${run('awake', 'What keeps it awake?')}</div>`)
};
const segHtml = (id, label, list) => `<div class="seg" role="group" aria-label="${label}" id="${id}">${list.map(([k, t]) => `<button data-k="${k}">${t}</button>`).join('')}</div>`;
$('tab-pc').innerHTML = `
  <div class="mnav">${segHtml('mViews', 'Dashboards', VIEWS)}<div class="mnav-r"><button class="btn slim" id="mPause">Pause</button><button class="btn slim" id="mChoose">Cards</button><button class="btn slim" id="mLimits">Limits and alerts</button></div></div>
  <div class="mnav"><div class="mnav-r">${segHtml('mRange', 'Time range', SPANS)}<button class="chip" id="mZoom" hidden></button></div><span class="mlive"><i class="live-dot idle" id="mDot"></i><span id="mLive">Starting…</span></span></div>
  <div class="dash" id="mView"></div>
  <section class="card mt">
    <div class="head-row"><div><h2>Apps</h2><p class="desc" id="mAppsDesc"></p></div><div class="dopts"><input type="search" id="mFind" class="fsearch" placeholder="Find an app" aria-label="Find an app">${segHtml('mAppSeg', 'Time', [['now', 'Now'], ['today', 'Today'], ['7d', '7 days'], ['30d', '30 days']])}</div></div>
    <div class="scroll"><table id="mApps"></table></div><button class="linkbtn mt" id="mMore" hidden></button>
  </section>
  <button class="btn mback" id="mBack" hidden>‹ Back to Summary</button>`;
const CLOSE = '<button class="icon-btn" data-close aria-label="Close"><svg viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg></button>';
document.body.insertAdjacentHTML('beforeend', `<dialog id="quitDlg"><div class="dlg-head"><h2 id="qTitle"></h2><button class="icon-btn" data-q="no" aria-label="Close"><svg viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div>
  <div class="dlg-body" id="qBody"></div><div class="dlg-foot"><button class="btn" data-q="no">Cancel</button><button class="btn danger" data-q="force"></button><button class="btn primary" data-q="quit">Quit</button></div></dialog>
  <dialog id="appDlg" class="wide"><div class="dlg-head"><h2 id="aTitle"></h2>${CLOSE}</div><div class="dlg-body"><div class="grid-tiles mtiles" id="aTiles"></div><div class="head-row">${segHtml('aRange', 'Time range', [['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days']])}<button class="btn" id="aFollow"></button></div>
    <div><h3 id="aCpuT"></h3><div class="chart mini" id="aCpu"></div></div><div><h3 id="aMemT"></h3><div class="chart mini" id="aMem"></div></div><p class="muted small" id="aNote"></p></div></dialog>
  <dialog id="chooseDlg"><div class="dlg-head"><h2>Cards on the Summary</h2>${CLOSE}</div><div class="dlg-body" id="cBody"></div><div class="dlg-foot"><button class="btn" id="cReset">Reset</button><button class="btn primary" data-close>Done</button></div></dialog>
  <dialog id="limitDlg" class="wide"><div class="dlg-head"><h2>Limits and alerts</h2>${CLOSE}</div><div class="dlg-body" id="lBody"></div><div class="dlg-foot"><button class="btn" id="lReset">Standard limits</button><button class="btn primary" data-close>Done</button></div></dialog>`);

let shown = '';
function skeleton(){
  const key = ui.macView + (ui.macView === 'sum' ? Object.keys(EXTRAS).filter(hiddenCard) : ''); if (shown === key) return;
  shown = key; $('mView').innerHTML = SKELETON[ui.macView]();
}

/* ---------- Summary: one card per part, each with its own chart. A click opens the matching chart in the other views ---------- */
const CARDS = { cpu: ['Processor', 'cpu', 'mCpu', 'Busiest apps now'], mem: ['Memory', 'mem', 'mMem', 'Biggest apps now'], gpu: ['Graphics', 'cpu', 'mGpu', 'Details'],
  disk: ['Disk', 'disk', 'mIo', 'Details'], heat: ['Heat', 'heat', 'mTemp', 'Details'], power: ['Battery', 'power', 'mWatts', 'Details'] };
const EXTRAS = { lanes: 'When was it slow?', events: 'What happened', follow: 'Apps you follow' };
const hiddenCard = k => (ui.macHide || []).includes(k);
const cardOrder = () => { const o = (ui.macOrder || []).filter(k => CARDS[k]); return o.concat(Object.keys(CARDS).filter(k => !o.includes(k))); };
const ready = () => L.ok && L.pts.length > 3;
const missing = k => k === 'gpu' ? ready() && !any(L.pts, 'gpu') : k === 'power' ? ready() && !any(L.pts, 'watts') && !L.st.bat : false;        // this Mac cannot measure it
const goTo = (view, at) => `data-view="${view}" data-at="${at || ''}"`;
const pRow = (view, at, name, value, share) => `<button class="mr" ${goTo(view, at)}><span class="mr-n">${name}</span>${share == null ? '' : `<span class="app-bar"><span style="width:${Math.max(2, Math.min(100, share)).toFixed(0)}%"></span></span>`}<span class="mr-v">${value}</span></button>`;
const IN_TIME = { live: 'last 5 minutes', '1h': 'last hour', '24h': 'last 24 hours', '7d': 'last 7 days', '30d': 'last 30 days', '1y': 'last year' };
const BEFORE = { '24h': 'Day before', '7d': 'Week before', '30d': 'Month before', '1y': 'Year before' };
const when = t => ui.macSpan === '1y' ? t.toLocaleDateString([], { month: 'short', day: 'numeric' }) : Date.now() - t < 18 * 3600e3 ? fmtTime(t) : Date.now() - t < 7 * 864e5 ? t.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : fmtFull(t);

function drawCardFrames(){
  if (!$('mCards')) return;
  const keys = cardOrder().filter(k => !hiddenCard(k) && !missing(k)), n = keys.length, half = n % 3 === 2 ? 2 : n % 3 === 1 ? Math.min(n, 4) : 0, noBat = facts().hasBattery === false;
  put('mCards', keys.map((k, i) => { const [name, view, at, sub] = CARDS[k];
    return `<section class="card mp${n === 1 ? ' one' : i >= n - half ? ' half' : ''}${n % 2 && i === n - 1 ? ' odd' : ''}" ${goTo(view, at)}><div class="mp-h"><button class="mp-t" ${goTo(view, at)}>${k === 'power' && noBat ? 'Power use' : name}<span aria-hidden="true">›</span></button><span id="pT-${k}"></span></div>
      <div class="mp-v"><span class="kpi-val" id="pV-${k}">–</span><span class="kpi-sub" id="pS-${k}">&nbsp;</span></div><div class="legend" id="p-${k}L"></div><div class="chart mini" id="p-${k}"></div>
      <div class="mp-c" id="pC-${k}"></div><div class="mp-s">${sub}</div><div class="mp-r" id="pR-${k}"></div></section>`; }).join('') || '<p class="muted one">All cards are switched off. Choose "Cards" above to bring them back.</p>');
}
/* the figures of right now */
function drawCards(){
  const p = lastLive() || {}, s = nowSys() || {}, f = facts(), bat = L.st.bat || s.battery, t = (info && info.trend) || {};
  const set = (k, big, sub, sev, rows) => { put('pV-' + k, big); put('pS-' + k, sub || '&nbsp;'); put('pT-' + k, sev || ''); put('pR-' + k, rows.join('')); };
  const top = key => L.apps.slice().sort((a, b) => b[key] - a[key]).slice(0, 3).filter(a => a[key] > 0), wait = `<p class="muted small">${L.ok === false ? 'NetPulse is not answering.' : 'Measuring…'}</p>`;
  const appRows = (view, key, fmt) => { const list = top(key); return list.length ? list.map(a => pRow(view, 'mApps', esc(NPAppName(a.n)), fmt(a[key]), a[key] / list[0][key] * 100)) : [wait]; };
  const busy = p.cpu ?? s.cpuAvg;
  set('cpu', p.cpu != null ? `${fmtN(p.cpu)} <small>%</small>` : '–', p.cpu != null ? `apps ${fmtN(p.u)}% · macOS core ${fmtN(p.s)}%` : '', busy == null ? '' : busy >= cpuLimit() ? tag(overWord(), 'crit') : busy >= busyFrom() ? tag('busy', 'warn') : tag('calm', 'good'), appRows('cpu', 'cpu', v => fmt1(v) + '%'));
  set('mem', s.ramUsedGB != null ? `${fmt1(s.ramUsedGB)} <small>GB</small>` : '–', s.ramTotalGB ? `of ${fmt1(s.ramTotalGB)} GB in use` + (s.swapGB >= .1 ? ` · ${fmt1(s.swapGB)} GB moved to disk` : '') : '', memTag(s.memLevel), appRows('mem', 'mem', gb));
  const gp = (slice().pts || []).filter(x => x.gpu != null), over = gp.length ? gp.filter(x => x.gpu > 50).length / gp.length * 100 : null;
  set('gpu', p.gpu != null ? `${fmtN(p.gpu)} <small>%</small>` : '–', 'video, games, calls, screens, AI', p.gpu == null ? '' : p.gpu >= 80 ? tag('busy', 'warn') : tag('calm', 'good'), [pRow('cpu', 'mGpu', 'Memory it uses', L.st.gpuGB != null ? `${fmt1(L.st.gpuGB)} GB` : '–'),
    pRow('heat', 'mTemp', 'Temperature', p.tgpu != null ? deg(p.tgpu) : 'not shared'), pRow('cpu', 'mGpu', 'Above 50%', over == null ? '–' : over > 0 && over < 1 ? '<1% of the time' : `${fmtN(over)}% of the time`)]);
  const ap = top('disk')[0], used = s.diskSizeGB ? (1 - s.diskFreeGB / s.diskSizeGB) * 100 : null;
  set('disk', s.diskFreeGB != null ? `${fmtN(s.diskFreeGB)} <small>GB free</small>` : '–', p.dr != null ? `reading ${mbs(p.dr)} · writing ${mbs(p.dw)}` : '', s.diskFreeGB == null ? '' : diskLow(s) ? tag('low', s.diskFreeGB < 8 ? 'crit' : 'warn') : s.diskFreeGB < diskLimit() ? tag('under your limit', 'warn') : tag('enough', 'good'),
    [pRow('disk', 'mDisk', `Full${s.diskSizeGB ? `, of ${fmtN(s.diskSizeGB)} GB` : ''}`, used == null ? '–' : fmtN(used) + '%', used), pRow('disk', 'mApps', ap && ap.disk >= .1 ? esc(NPAppName(ap.n)) : 'Busiest app', ap && ap.disk >= .1 ? `${fmtMB(ap.disk)} last minute` : 'none'),
      pRow('disk', 'mDisk', 'At this pace', t.fullInDays ? `full in ${days(t.fullInDays)}` : t.perDay == null ? 'known after 5 days' : Math.abs(t.perDay) < .05 ? 'steady' : `${t.perDay > 0 ? '+' : '-'}${fmt1(Math.abs(t.perDay))} GB a day`)]);
  const lv = s.thermalLevel, c = p.tchip ?? null, b = p.btemp ?? null, wk = weekRecs().filter(r => r.sys.thermalLevel != null), hot = timeOf(wk.filter(r => r.sys.thermalLevel >= 2));
  set('heat', c != null ? unit(deg(c)) : lv != null ? HEAT_WORD[lv] : '–', lv != null ? heatNote(lv) : '', lv != null ? tag(HEAT_WORD[lv].toLowerCase(), HEAT_SEV[lv]) : '', [pRow('heat', 'mTemp', 'SSD', p.tssd != null ? deg(p.tssd) : 'not shared'),
    pRow('heat', 'mTemp', 'Battery', b != null ? deg(b) : bat ? '–' : 'none'), pRow('heat', 'mTiles', 'Slowed down by heat, 7 days', wk.length ? hot ? fmtDur(hot) : 'never' : '–')]);
  const en = top('energy')[0], all = sum(L.apps.map(a => a.energy)) || 1, nap = info && info.nap;
  set('power', bat ? `${fmtN(bat.pct)} <small>%</small>` : p.watts != null ? `${fmt1(p.watts)} <small>W</small>` : '–', bat ? esc(bat.state || '') + (p.watts != null ? ` · uses ${fmt1(p.watts)} W` : '') : 'the whole Mac', bat && !bat.plugged && bat.pct < 20 ? tag('low', bat.pct < 10 ? 'crit' : 'warn') : s.lowPower ? tag('low power mode', 'warn') : bat ? tag('fine', 'good') : '', [
    pRow('power', 'mFacts', 'Health', f.maxPct ? `${f.maxPct}%${f.cycles != null ? ` · ${fmtN(f.cycles)} cycles` : ''}` : '–'), pRow('power', 'mApps', en ? esc(NPAppName(en.n)) : 'Biggest user', en ? `${fmtN(en.energy / all * 100)}% of the energy` : 'measuring'),
    pRow('power', 'mNap', 'Last sleep on battery', nap ? `${nap.before - nap.after}% lost` : '–')]);
}
/* average, highest and the same time before */
function cellsOf(k, fmt){
  const pts = (slice().pts || []).filter(p => p[k] != null), r = span(); if (!pts.length) return '';
  const high = p => k === 'cpu' ? p.cpuMaxHi ?? p.cpuMax ?? p.cpu : p[k + 'Hi'] ?? p[k], low = p => p[k + 'Lo'] ?? p[k]; let hi = pts[0], lo = pts[0];
  pts.forEach(p => { if (high(p) > high(hi)) hi = p; if (low(p) < low(lo)) lo = p; });
  const avg = mean(pts.map(p => p[k])), b = infoRange === r && info && info.before ? info.before[k] : null, diff = b == null ? 0 : avg - b, same = Math.abs(diff) < Math.max(1, Math.abs(b || 0) * .05);
  const cell = (l, v, n) => `<div><span>${l}</span><b>${v}</b><small>${n}</small></div>`;
  return cell('Average', fmt(avg), IN_TIME[r] || 'in this time') + cell('Highest', fmt(high(hi)), when(hi.t)) + (b != null ? cell(BEFORE[r], fmt(b), same ? 'about the same' : diff > 0 ? 'more now' : 'less now') : cell('Lowest', fmt(low(lo)), when(lo.t)));
}
const ioSeries = pts => [{ k: 'dr', name: 'Read', cls: 's1', area: true }, { k: 'dw', name: 'Written', cls: 's2' }, ...(span() !== 'live' && any(pts, 'io') && pts.some(p => p.io != null && p.dr == null) ? [{ k: 'io', name: 'Both together', short: 'Both', cls: 's0' }] : [])];
function drawCardCharts(){
  const pts = slice().pts || [], r = span(), long = ['7d', '30d', '1y'].includes(r), pc = x => fmt1(x) + '%', mini = (k, o) => { if ($('p-' + k)) plot('p-' + k, Object.assign({ mini: true, h: 138 }, o)); };
  mini('cpu', { label: 'Processor load', max: 100, axis: pct, fmt: pc, ref: limitLine(), series: [{ k: 'cpu', name: 'How busy', cls: 's1', area: true, band: long }], more: appLine });
  mini('mem', { label: 'Memory pressure and use', max: 100, axis: pct, fmt: x => fmtN(x) + '%', series: [{ k: 'press', name: 'Pressure', cls: 's1', area: true }, { k: 'ram', name: 'In use', cls: 's2' }], more: memLine });
  mini('gpu', { label: 'Graphics load', max: 100, axis: pct, fmt: x => fmtN(x) + '%', series: [{ k: 'gpu', name: 'How busy', cls: 's1', area: true, band: long }] });
  mini('disk', { label: 'Disk activity', floor: 4, axis: x => fmtAxisNum(x) + ' MB', fmt: mbs, series: ioSeries(pts) });
  const chip = any(pts, 'tchip'), temp = chip || any(pts, 'btemp'), power = r === 'live' || r === '1h' || !any(pts, 'bat');
  mini('heat', temp ? { label: 'Temperatures', floor: chip ? 100 : 50, step: chip ? 50 : 25, axis: x => x + '°', fmt: deg, series: [{ k: 'tchip', name: 'Chip', cls: 's1', area: true }, { k: 'tssd', name: 'SSD', cls: 's3' }, { k: 'btemp', name: 'Battery', cls: 's4' }], more: appLine }
    : { label: 'Heat level', floor: 3, step: 1, left: 54, axis: x => HEAT_WORD[x] || '', fmt: x => HEAT_WORD[Math.round(x)], series: [{ k: 'h', name: 'Heat level', cls: 's1', area: true }], more: appLine });
  mini('power', power ? { label: 'Power use', floor: 10, axis: x => fmtAxisNum(x) + ' W', fmt: x => fmt1(x) + ' W', series: [{ k: 'watts', name: 'Power use', cls: 's1', area: true, band: long }], more: appLine }
    : { label: 'Battery charge', max: 100, axis: pct, fmt: x => fmtN(x) + '%', series: [{ k: 'bat', name: 'Charge', cls: 's1', area: true }] });
  const n = x => fmtN(x) + '%';
  put('pC-cpu', cellsOf('cpu', n)); put('pC-mem', cellsOf('press', n)); put('pC-gpu', cellsOf('gpu', n)); put('pC-disk', cellsOf('io', mbs)); put('pC-heat', chip ? cellsOf('tchip', deg) : temp ? cellsOf('btemp', deg) : ''); put('pC-power', cellsOf('watts', x => fmt1(x) + ' W'));
}

/* what needs attention right now, on top */
function drawWhy(){
  const s = nowSys(), f = facts(), t = (info && info.trend) || {}, out = [];
  if (s) {
    const c = topOf(s.topCpu), m = topOf(s.topRam);
    if (strained(s)) out.push([s.memLevel === 'critical' ? 'crit' : 'warn', 'Memory is tight', `${fmt1(s.ramUsedGB)} of ${fmt1(s.ramTotalGB)} GB in use.` + (m ? ` ${NPAppName(m[0])} holds the most (${gb(m[1])}` + (m[1] / 1024 > s.ramUsedGB * 0.6 ? ', much of it squeezed or moved to disk, which slows the Mac down' : '') + ').' : ''), 'mem', 'mMem', 'slow', 'Look closer']);
    if (s.moving > 15) out.push(['warn', 'The disk is standing in for memory', `macOS moves about ${fmtN(s.moving)} MB every second between memory and disk. Close what you do not need.`, 'mem', 'mSwap', 'slow', 'Look closer']);
    if (s.cpuAvg >= busyFrom()) out.push([s.cpuAvg >= cpuLimit() ? 'crit' : 'warn', 'The processor is busy', `${fmtN(s.cpuAvg)}% in use.` + (c ? ` ${NPAppName(c[0])} is behind most of it (${fmt1(c[1])}%).` : ''), 'cpu', 'mCpu', 'slow', 'Look closer']);
    if (s.thermalLevel >= 2) out.push(['crit', 'Your Mac is hot', `${s.chipC != null ? `The chip is at ${deg(s.chipC)}, so macOS` : 'macOS'} slows it down until it cools off. Give it some air, or close heavy apps.`, 'heat', 'mTemp', 'slow', 'Look closer']);
    if (f.smart && !/^(Verified|Not Supported)$/.test(f.smart)) out.push(['crit', 'The disk reports a problem', `Its status is "${f.smart}". Back up your files now.`, 'disk', 'mFacts']);
    if (diskLow(s)) out.push([s.diskFreeGB < 8 ? 'crit' : 'warn', 'The disk is nearly full', `${fmtN(s.diskFreeGB)} GB free. macOS needs room to work.`, 'disk', 'mDisk', 'space', 'See what fills it']);
    else if (fillingUp(t)) out.push(['warn', 'The disk is filling up', `At this pace it is full in about ${days(t.fullInDays)}.`, 'disk', 'mDisk', 'space', 'See what fills it']);
    if (s.lowPower) out.push(['info', 'Low Power Mode is on', 'macOS runs slower on purpose to save energy. Switch it off in System Settings, Battery.', 'power', 'mWatts']);
    if (f.worn) out.push(['warn', 'The battery is worn', `It holds ${f.maxPct ? f.maxPct + '%' : 'less'} of what it did when new.`, 'power', 'mFacts', 'battery', 'See details']);
    if (s.uptimeDays > 14) out.push(['info', 'A restart is due', `Your Mac has been on for ${fmtN(s.uptimeDays)} days.`]);
  }
  const bad = out.filter(x => x[0] !== 'info'), sev = !s ? 'info' : bad.some(x => x[0] === 'crit') ? 'crit' : bad.length ? 'warn' : 'good';
  put('mWhy', `<div class="why-h ${sev}"><span class="ico"></span><div class="c-main"><h2>${!s ? 'Measuring' : !bad.length ? 'Nothing is slowing your Mac down' : bad.length === 1 ? 'One thing needs your attention' : `${bad.length} things need your attention`}</h2><p class="desc">${!s ? 'The first readings take a few seconds.' : !bad.length ? 'Processor, memory, heat and disk are all fine right now.' : 'Click one to open its dashboard. The buttons only look first, nothing changes until you say so.'}</p></div>${s && !bad.length ? '<button class="btn" data-run="slow">Look anyway</button>' : ''}</div>` +
    (out.length ? `<ul class="checks">${out.map(([sv, name, text, view, at, fix, label]) => `<li class="${sv}"><span class="ico"></span><div class="c-main"><div class="c-name">${view ? `<button class="alink" ${goTo(view, at)}>${esc(name)}</button>` : esc(name)}</div><div class="c-detail">${esc(text)}</div></div>${fix ? `<button class="btn" data-run="${fix}">${label}</button>` : ''}</li>`).join('')}</ul>` : ''));
}

/* ---------- tracking: one strip per part, and a list of what happened. Both come from the 2 minute checks ---------- */
const trackMs = () => ['7d', '30d', '1y'].includes(ui.macSpan) ? 7 * 864e5 : 864e5;
const checks = ms => entries.filter(e => e.sys && e.sys.cpuAvg != null && e.t > Date.now() - ms);
const heatLimit = () => lim('limHeat', 1) > 1 ? lim('limHeat', 1) : Infinity, diskLimit = () => lim('limDisk', 1) > 1 ? lim('limDisk', 1) : 0;
const overWord = () => lim('limCpu', 90) ? 'over your limit' : 'very busy';
const TRACK = {
  cpu: { name: 'Processor', at: 'mCpu', get words(){ return ['Calm', 'Busy', overWord()]; }, few: 'busy', lv: s => s.cpuAvg >= cpuLimit() ? 2 : s.cpuAvg >= busyFrom() ? 1 : 0, val: s => s.cpuAvg, text: s => `${fmtN(s.cpuAvg)}% busy`, who: s => topOf(s.topCpu) },
  mem: { name: 'Memory', at: 'mMem', words: ['Enough room', 'Tight', 'Nearly full'], few: 'tight', lv: s => s.memLevel ? Math.max(0, LEVELS.indexOf(s.memLevel)) : null, val: s => s.memPressure, text: s => `${fmtN(s.memPressure)}% pressure`, who: s => topOf(s.topRam) },
  heat: { name: 'Heat', at: 'mTemp', words: ['Normal', 'Warm', 'Hot, slowed down'], few: 'warm or hot', lv: s => s.thermalLevel == null ? null : s.thermalLevel >= 2 ? 2 : s.thermalLevel === 1 || s.chipC >= heatLimit() ? 1 : 0, val: s => s.chipC ?? s.batTempC ?? s.thermalLevel, text: s => s.chipC != null ? `chip ${deg(s.chipC)}` : '', who: s => topOf(s.topCpu) },
  disk: { name: 'Disk space', at: 'mDisk', words: ['Enough', 'Low', 'Nearly full'], few: 'low', lv: s => s.diskFreeGB == null ? null : s.diskFreeGB < 8 ? 2 : diskLow(s) || s.diskFreeGB < diskLimit() ? 1 : 0, val: s => -s.diskFreeGB, text: s => `${fmtN(s.diskFreeGB)} GB free`, who: () => null },
  power: { name: 'Battery', at: 'mBat', words: ['Enough charge', 'Low', 'Nearly empty'], few: 'low', lv: s => !s.battery ? null : s.battery.plugged ? 0 : s.battery.pct < 10 ? 2 : s.battery.pct < Math.max(20, lim('limBat', 0)) ? 1 : 0, val: s => -(s.battery ? s.battery.pct : 0), text: s => `${fmtN(s.battery.pct)}% charge`, who: () => null }
};
const SEV = ['good', 'warn', 'crit'], worse = (T, a, b) => T.lv(b.sys) - T.lv(a.sys) || T.val(b.sys) - T.val(a.sys);
let laneCells = {};
function drawLanes(){
  if (!$('mLanes')) return;
  const ms = trackMs(), x1 = Date.now(), x0 = x1 - ms, wide = $('mLanes').clientWidth > 620, N = ms > 864e5 ? 84 : wide ? 96 : 48, B = ms / N, list = checks(ms); laneCells = {};
  const rows = Object.entries(TRACK).map(([k, T]) => {
    const cells = Array.from({ length: N }, (_, i) => ({ t0: x0 + i * B, r: null })), time = [0, 0, 0];
    list.forEach(r => { const lv = T.lv(r.sys), c = cells[Math.min(N - 1, Math.floor((r.t - x0) / B))]; if (lv == null) return; time[lv] += r.span || 120; if (!c.r || worse(T, c.r, r) > 0) c.r = r; });
    if (k === 'power' && !time.some(Boolean)) return '';
    laneCells[k] = cells; const bad = time[1] + time[2];
    return `<div class="ln"><button class="ln-n" ${goTo(k, T.at)}>${T.name}</button><div class="strip lane" data-lane="${k}">${cells.map((c, i) => `<i class="sb ${c.r ? SEV[T.lv(c.r.sys)] : napIn(c.t0, c.t0 + B) ? 'sleep' : ''}" data-i="${i}"></i>`).join('')}</div><span class="ln-t">${bad ? `<b>${fmtDur(bad)}</b> ${T.few}` : time[0] ? 'all fine' : 'no data'}</span></div>`;
  }).join('');
  put('mLanes', `<div class="lanes">${rows}<span class="ln-x"></span><div class="strip-axis">${(wide ? [0, .25, .5, .75] : [0, .5]).map(f => `<span>${fmtTick(new Date(x0 + ms * f), ms)}</span>`).join('')}<span>now</span></div><span class="ln-x"></span></div>
    <div class="legend mt"><span><i class="sw box st-good"></i>Fine</span><span><i class="sw box st-warn"></i>Busy, tight, warm or low</span><span><i class="sw box st-crit"></i>Over your limit or critical</span><span><i class="sw box st-sleep"></i>Asleep or off</span><span><i class="sw box st-none"></i>No data</span></div><div class="tip" id="mLaneTip" hidden></div>`);
  put('mLanesD', `The last ${ms > 864e5 ? '7 days' : '24 hours'}. Each block is ${ms > 864e5 ? '2 hours' : wide ? '15 minutes' : '30 minutes'} and shows its worst moment. Click a block to look at that time.`);
}
document.addEventListener('pointermove', e => {
  const tip = $('mLaneTip'); if (!tip) return;
  const cell = e.target.closest && e.target.closest('.lane .sb'), k = cell && cell.parentElement.dataset.lane, c = k && laneCells[k] && laneCells[k][+cell.dataset.i];
  if (!c) { tip.hidden = true; return; }
  const T = TRACK[k], z = naps.find(n => n.from < c.t0 + 72e5 && n.to > c.t0), who = c.r && T.who(c.r.sys), box = tip.parentElement.getBoundingClientRect(), b = cell.getBoundingClientRect();
  tip.innerHTML = `<div class="tt-time">${T.name}, ${fmtFull(c.r ? c.r.t : new Date(c.t0))}</div>` + (c.r ? row('box st-' + SEV[T.lv(c.r.sys)], T.words[T.lv(c.r.sys)], T.text(c.r.sys)) + (who ? `<div class="tt-sub">${k === 'mem' ? 'Most memory' : 'Busiest'}: ${esc(NPAppName(who[0]))} (${k === 'mem' ? gb(who[1]) : fmt1(who[1]) + '%'})</div>` : '') : `<div class="tt-sub">${!cell.classList.contains('sleep') ? 'No data' : z && z.kind === 'off' ? 'Turned off' : 'Asleep'}</div>`);
  tip.hidden = false; tip.style.left = Math.max(0, Math.min(box.width - tip.offsetWidth, b.left - box.left - tip.offsetWidth / 2)) + 'px'; tip.style.top = (b.top - box.top - tip.offsetHeight - 8) + 'px';
});

/* checks that belong together become one event */
const EV_NAME = { all: 'All', cpu: 'Processor', mem: 'Memory', heat: 'Heat', disk: 'Disk', power: 'Battery', sleep: 'Sleep' }, EV_MIN = { cpu: 10, mem: 4, heat: 10, disk: 0, power: 0 };       // minutes a milder one has to last
function happened(ms = trackMs()){
  const list = checks(ms), out = [], noBat = facts().hasBattery === false, rest = noBat ? ['cpu', 'mCpu'] : ['power', 'mBat'];
  const add = (k, sev, t0, t1, title, sub, view, at) => out.push({ k, sev, t0: +t0, t1: +t1, title, sub, view, at });
  for (const [k, T] of Object.entries(TRACK)) {
    const groups = [];
    list.forEach(r => { if (!T.lv(r.sys)) return; const g = groups[groups.length - 1]; if (g && r.t - g.to <= gapMs()) { g.items.push(r); g.to = +r.t; } else groups.push({ items: [r], from: r.t - (r.span || 120) * 1000, to: +r.t }); });
    groups.forEach(g => {
      const top = g.items.reduce((a, b) => worse(T, a, b) > 0 ? b : a), lv = T.lv(top.sys), secs = (g.to - g.from) / 1000, who = {}, dur = fmtDur(secs); if (lv < 2 && secs < EV_MIN[k] * 60) return;
      g.items.forEach(r => { const w = T.who(r.sys); if (w) who[w[0]] = (who[w[0]] || 0) + w[1]; });
      const w = topOf(who), title = { cpu: `Processor ${lv > 1 ? overWord() : 'busy'}, ${dur}`, mem: `Memory ${lv > 1 ? 'nearly full' : 'tight'}, ${dur}`, heat: lv > 1 ? `Hot, so macOS slowed it down, ${dur}` : `Warm, ${dur}`, disk: `Disk space ${lv > 1 ? 'nearly gone' : 'low'}, ${dur}`, power: `Battery ${lv > 1 ? 'nearly empty' : 'low'}, ${dur}` }[k];
      add(k, SEV[lv], g.from, g.to, title, `${!T.text(top.sys) ? '' : k === 'disk' || k === 'power' ? 'Down to ' : k === 'heat' ? 'Hottest: ' : 'Up to '}${[T.text(top.sys), w && `${k === 'mem' ? 'most memory' : 'mostly'}: ${NPAppName(w[0])}`].filter(Boolean).join(', ')}`, k, T.at);
    });
  }
  const hours = new Map(); list.forEach(r => { if (r.sys.diskFreeGB == null) return; const h = isoLocal(r.t).slice(0, 13), o = hours.get(h); if (o) o[1] = r; else hours.set(h, [r, r]); });
  hours.forEach(([a, b]) => { const d = b.sys.diskFreeGB - a.sys.diskFreeGB; if (Math.abs(d) >= 5) add('disk', d < 0 ? 'warn' : 'good', a.t, b.t, d < 0 ? `Free space fell by ${fmtN(-d)} GB` : `${fmtN(d)} GB of space came free`, `${fmtN(b.sys.diskFreeGB)} GB free afterwards`, 'disk', 'mDisk'); });
  list.forEach((r, i) => { const p = list[i - 1]; if (p && r.sys.uptimeDays != null && p.sys.uptimeDays - r.sys.uptimeDays > .05) add('sleep', 'info', p.t, r.t, 'Restarted', `It had been on for ${p.sys.uptimeDays < 1 ? 'less than a day' : days(Math.round(p.sys.uptimeDays))}`, ...rest); });
  naps.filter(z => z.to > Date.now() - ms && z.to - z.from >= 10 * 60e3).forEach(z => add('sleep', 'info', z.from, z.to, `${z.kind === 'off' ? 'Turned off' : 'Asleep'}, ${fmtDur((z.to - z.from) / 1000)}`, `Until ${fmtTime(new Date(z.to))}. Nothing is measured while it sleeps`, ...rest));
  return out.sort((a, b) => b.t0 - a.t0);
}
let allEvents = false;
function drawEvents(){
  if (!$('mEvents')) return;
  const list = happened(), count = k => k === 'all' ? list.length : list.filter(e => e.k === k).length, kind = count(ui.macEv) ? ui.macEv : 'all', kinds = Object.keys(EV_NAME).filter(k => k === 'all' || count(k)), show = list.filter(e => kind === 'all' || e.k === kind), today = new Date(); today.setHours(0, 0, 0, 0);
  put('mEventsD', `The last ${trackMs() > 864e5 ? '7 days' : '24 hours'}, newest first. Click one to see the minutes around it.`);
  put('mEventsF', kinds.length > 2 ? kinds.map(k => `<button class="chip" data-ev="${k}" aria-pressed="${k === kind}">${EV_NAME[k]} <b>${count(k)}</b></button>`).join('') : '');
  put('mEvents', show.length ? show.slice(0, allEvents ? 80 : 6).map(e => `<li class="${e.sev}"><button class="ev" data-zoom="${Math.round(e.t0)},${Math.round(e.t1)}" ${goTo(e.view, e.at)}><span class="ico"></span><span class="feed-main"><span class="feed-title">${esc(e.title)}</span><span class="feed-sub">${esc(e.sub)}</span></span><span class="feed-time">${e.t0 >= today ? '' : new Date(e.t0).toLocaleDateString([], { weekday: 'short' }) + ' '}${fmtTime(new Date(e.t0))}</span></button></li>`).join('')
    : `<li class="good"><span class="ico"></span><span class="feed-main"><span class="feed-title">Nothing to report</span><span class="feed-sub">Busy spells, tight memory, heat, sudden changes in free space, low battery and sleep show up here.</span></span></li>`);
  $('mEventsM').hidden = show.length <= 6; $('mEventsM').textContent = allEvents ? 'Show fewer' : `Show all ${show.length}`;
}

/* ---------- apps you follow, and the page of one app ---------- */
let follow = [], openApp = '', appDays = null;
const appPts = (app, ms) => checks(ms).map(r => ({ t: r.t, cpu: (r.sys.topCpu || {})[app] ?? 0, mem: (r.sys.topRam || {})[app] ?? null }));
function tinyLine(pts, ms){
  const W = 160, H = 30, now = Date.now(), top = Math.max(5, ...pts.map(p => p.cpu)); let d = '';
  pts.forEach((p, i) => { d += `${i && p.t - pts[i - 1].t <= gapMs() ? 'L' : 'M'}${((1 - (now - p.t) / ms) * W).toFixed(1)},${(H - 2 - p.cpu / top * (H - 5)).toFixed(1)}`; });
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${d ? `<path class="ms-line" vector-effect="non-scaling-stroke" d="${d}"/>` : ''}</svg>`;
}
function drawFollow(full){
  const box = $('mFollow'); if (!box) return;
  const none = !follow.length, list = none ? ((info && info.apps && info.apps['7d']) || []).slice().sort((a, b) => b.cpu - a.cpu).slice(0, 4).map(a => a.app) : follow;
  if (full || !box.querySelector('.fo')) {
    put('mFollowD', none ? 'None yet. These used the processor most in the last 7 days. An app you follow is recorded at every check, also when it is quiet.' : 'Recorded at every check. Click one for its own page.');
    put('mFollow', list.map(a => `<div class="fo-row"><button class="fo" data-app="${esc(a)}"><span class="fo-n">${esc(NPAppName(a))}<small></small></span><span class="fo-s">${tinyLine(appPts(a, 864e5), 864e5)}</span><span class="fo-v"></span></button>${none ? `<button class="chip" data-follow="${esc(a)}">+ Follow</button>` : ''}</div>`).join('') + `<p class="muted small mt">The line is the processor over the last 24 hours. ${none || follow.length < 8 ? 'Any other app: click its name in the list below, then Follow.' : ''}</p>`);
  }
  box.querySelectorAll('.fo').forEach(e => { const a = L.apps.find(x => x.n === e.dataset.app); e.querySelector('small').textContent = a ? gb(a.mem) + ' of memory' : L.apps.length ? 'not running' : ''; e.querySelector('.fo-v').textContent = a ? fmt1(a.cpu) + '%' : '–'; });
}
async function setFollow(app, on){
  try { const j = await api('/api/mac/follow', { app, on }); follow = j.follow; if (info) info.follow = follow; toast(on ? `${NPAppName(app)} is now recorded at every check.` : `${NPAppName(app)} is no longer followed.`); } catch (e) { toast(e.message); }
  drawFollow(true); order = []; drawMacApps(); if ($('appDlg').open) drawApp();
}
async function showApp(app){
  openApp = app; appDays = null;
  if (!$('appDlg').open) $('appDlg').showModal();
  drawApp();
  try { const r = await fetch('/api/mac/app?name=' + encodeURIComponent(app), { cache: 'no-store' }), j = await r.json(); if (openApp === app) { appDays = j; drawApp(); } } catch (e) {}
}
function drawApp(){
  const app = openApp, r = ['24h', '7d', '30d'].includes(ui.macAppSpan) ? ui.macAppSpan : '24h', now = (ui.tab === 'overview' ? G.apps : L.apps).find(a => a.n === app), on = follow.includes(app), list = (appDays && appDays.days) || [], day = back => isoLocal(new Date(Date.now() - back * 864e5)).slice(0, 10), td = list.find(x => x.d === day(0)) || {}, wk = list.filter(x => x.d >= day(6));
  $('aTitle').textContent = NPAppName(app); $('aFollow').textContent = on ? 'Stop following' : 'Follow'; $('aFollow').classList.toggle('primary', !on);
  put('aTiles', tileHtml([{ label: 'Right now', value: now ? `${fmt1(now.cpu)} <small>%</small>` : '<small>Not running</small>', note: now ? `${gb(now.mem)} of memory` : '' }, { label: 'Processor time today', value: td.cpu ? secs(td.cpu) : '–', note: wk.length ? `${secs(sum(wk.map(x => x.cpu || 0)))} in 7 days` : '' },
    { label: 'Most memory today', value: td.mem ? unit(gb(td.mem)) : '–', note: wk.length ? `${gb(Math.max(...wk.map(x => x.mem || 0)))} in 7 days` : '' }, { label: 'Internet data today', value: td.data ? unit(fmtMB(td.data)) : '–', note: wk.length ? `${fmtMB(sum(wk.map(x => x.data || 0)))} in 7 days` : '' }]));
  document.querySelectorAll('#aRange button').forEach(b => b.setAttribute('aria-pressed', b.dataset.k === r));
  const x1 = Date.now(), long = r === '30d', pts = long ? list.map(x => ({ t: new Date(Math.min(toDate(x.d + ' 12:00:00'), x1)), cpu: (x.cpu || 0) / 60, mem: x.mem || null })) : appPts(app, RANGES[r]), x0 = x1 - RANGES[r], data = { pts: long && !appDays ? null : pts, x0: pts.length ? Math.max(x0, pts[0].t - .04 * (x1 - pts[0].t) - (long ? 432e5 : 0)) : x0, x1, gap: long ? 40 * 3600e3 : gapMs() };
  put('aCpuT', long ? 'Processor time per day' : 'Processor'); put('aMemT', long ? 'Most memory per day' : 'Memory');
  plot('aCpu', { data, mini: true, h: 150, label: 'Processor use of this app', floor: 5, axis: x => fmtAxisNum(x) + (long ? ' min' : '%'), left: 50, fmt: x => long ? secs(x * 60) : fmt1(x) + '%', series: [{ k: 'cpu', name: long ? 'Processor time' : 'Processor', cls: 's1', area: true }] });
  plot('aMem', { data, mini: true, h: 150, label: 'Memory use of this app', floor: 200, axis: x => x >= 1000 ? fmt1(x / 1024) + ' GB' : fmtN(x) + ' MB', left: 50, fmt: gb, empty: 'Not among the biggest apps in this time', series: [{ k: 'mem', name: 'Memory', cls: 's2', area: true }] });
  put('aNote', on ? 'You follow this app, so every check records it.' : long ? '' : 'Only recorded while it is one of the 8 biggest apps, otherwise it shows as 0. Follow it to record it at every check.');
}

/* ---------- controls: which cards to show, and your limits ---------- */
function drawChoose(){
  const keys = cardOrder().filter(k => !missing(k)), arrow = (k, by, off, d) => `<button class="icon-btn" data-move="${k},${by}" ${off ? 'disabled' : ''} aria-label="Move ${CARDS[k][0]} ${by < 0 ? 'up' : 'down'}"><svg viewBox="0 0 24 24"><path d="${d}"/></svg></button>`;
  put('cBody', `<p class="desc">Switch off what you do not need, and put the most important card first.</p><ul class="pick">${keys.map((k, i) => `<li><label class="check"><input type="checkbox" data-show="${k}" ${hiddenCard(k) ? '' : 'checked'}><span><b>${CARDS[k][0]}</b></span></label><span>${arrow(k, -1, !i, 'M6 15l6-6 6 6')}${arrow(k, 1, i === keys.length - 1, 'M6 9l6 6 6-6')}</span></li>`).join('')}
    ${Object.entries(EXTRAS).map(([k, n]) => `<li><label class="check"><input type="checkbox" data-show="${k}" ${hiddenCard(k) ? '' : 'checked'}><span><b>${n}</b></span></label></li>`).join('')}</ul>`);
}
const LIMITS = [
  ['Processor', 'Busier than this, for this long', [['limCpu', 90, [[0, 'Off'], ...[50, 60, 70, 80, 90].map(v => [v, `over ${v}%`])]], ['limCpuMin', 4, [2, 4, 10, 20, 30].map(v => [v, `${v} minutes`])]]],
  ['Memory', 'While macOS says it is short of memory', [['limMem', 12, [[0, 'Off'], ...[4, 12, 30].map(v => [v, `for ${v} minutes`])]]]],
  ['Heat', 'The chip counts with its average over 2 minutes', [['limHeat', 1, [[0, 'Off'], [1, 'when macOS slows it down'], ...[80, 85, 90, 95].map(v => [v, `also when the chip is over ${v} °C`])]]]],
  ['Free disk space', 'On the Mac\'s own disk', [['limDisk', 1, [[0, 'Off'], [1, 'when nearly full'], ...[20, 50, 100].map(v => [v, `under ${v} GB`])]]]],
  ['Battery', 'While it is not charging', [['limBat', 0, [[0, 'Off'], ...[10, 20, 30, 40].map(v => [v, `under ${v}%`])]]]],
  ['One app', 'While it keeps a whole core busy', [['limApp', 20, [[0, 'Off'], ...[10, 20, 60].map(v => [v, `for ${v} minutes`])]]]]
];
let alertsOn = null;
function drawLimits(){
  put('lBody', `<p class="desc">The charts, the strips and the list of what happened use these limits. Alerts come at the same ones, also when NetPulse is closed.</p><label class="check"><input type="checkbox" id="lAlerts" ${alertsOn === false ? '' : 'checked'}><span><b>Send me alerts</b></span></label>
    <ul class="pick">${LIMITS.map(([name, text, list]) => `<li><div><b>${name}</b><small>${text}</small></div><span>${list.map(([k, std, opts]) => `<select class="fsearch" data-lim="${k}" aria-label="${name}">${opts.map(([v, t]) => `<option value="${v}"${lim(k, std) === v ? ' selected' : ''}>${t}</option>`).join('')}</select>`).join('')}</span></li>`).join('')}</ul>`);
}
async function saveLimits(o){
  try { Object.assign(CFG, await api('/api/config', o)); toast('Saved.'); } catch (e) { toast('Could not save: ' + e.message); }
  $('lBody').npHtml = ''; drawLimits(); drawPage();
}

/* ---------- Processor ---------- */
const KIND = { P: 'performance', E: 'efficiency', S: 'super', '': 'cores' };
function drawCores(){
  const p = lastLive(), box = $('mCores'), c = p && p.c, kinds = L.st.kinds || []; if (!box) return;
  if (!c) { put('mCores', `<p class="muted">${L.ok === null ? 'Measuring…' : 'macOS did not answer just now.'}</p>`); return; }
  const groups = [...new Set(c.map((_, i) => kinds[i] || ''))].sort((a, b) => 'SPE'.indexOf(a) - 'SPE'.indexOf(b)).map(k => [k, c.map((v, i) => [v, i]).filter(x => (kinds[x[1]] || '') === k)]);
  put('mCoresD', kinds.includes('E') ? 'Efficiency cores do the quiet background work. Performance cores step in when it gets heavy.' : 'Each bar is one core. macOS spreads the work over them.');
  put('mCores', groups.map(([k, list]) => `<div class="cgrp" style="flex:${list.length}"><div class="cbars">${list.map(() => '<div class="cb"><i></i></div>').join('')}</div><b>${list.length} ${KIND[k] || 'cores'}</b><span data-avg></span></div>`).join(''));
  const bars = box.querySelectorAll('.cb'), avg = box.querySelectorAll('[data-avg]'); let n = 0;
  groups.forEach(([, list], g) => { avg[g].textContent = `${fmtN(mean(list.map(x => x[0])))}% busy`;
    list.forEach(([v, i]) => { const e = bars[n++]; e.firstChild.style.height = v + '%'; e.title = `Core ${i + 1}: ${v}%`; }); });
}
const note = 'macOS did not answer just now';
function cpuTiles(){
  const p = lastLive() || {}, s = nowSys() || {}, b = busiest(), n = L.st.ncpu, load = L.st.load;
  return [{ label: 'In use now', value: p.cpu != null ? `${fmtN(p.cpu)} <small>%</small>` : '–', note: p.cpu != null ? `apps ${fmtN(p.u)}% · macOS core ${fmtN(p.s)}%` : note, meter: p.cpu != null ? p.cpu / 100 : null },
    { label: 'Busiest app', value: b ? `${fmt1(b.cpu)} <small>%</small>` : '–', note: b ? esc(NPAppName(b.n)) : 'nothing stands out' },
    { label: 'Graphics', value: p.gpu != null ? `${fmtN(p.gpu)} <small>%</small>` : '–', note: L.st.gpuGB != null ? `uses ${fmt1(L.st.gpuGB)} GB of memory` : '', meter: p.gpu != null ? p.gpu / 100 : null },
    { label: 'Jobs at the same time', value: load != null ? fmt1(load) : '–', note: load == null ? '' : load <= n ? `${n} cores, so nothing has to wait` : `more than its ${n} cores can do at once` },
    { label: 'Last restart', value: s.uptimeDays == null ? '–' : s.uptimeDays < 1 ? 'Today' : `${fmtN(s.uptimeDays)} <small>day${Math.round(s.uptimeDays) === 1 ? '' : 's'} ago</small>`, note: s.uptimeDays > 14 ? 'a restart now and then helps' : facts().macos ? `macOS ${esc(facts().macos)}` : '' }];
}

/* ---------- Memory ---------- */
const PARTS = [['app', 'Apps', 's1', 'what your apps are using'], ['macos', 'macOS', 's3', 'always needed, cannot be moved'], ['comp', 'Squeezed', 's2', 'packed tighter to make room'], ['cache', 'Cached files', 's0', 'kept for speed, given back at once when needed'], ['free', 'Free', 'st-none', 'not used for anything']];
function memTiles(){
  const p = lastLive() || {}, s = nowSys() || {}, move = p.si != null ? p.si + p.so : null;
  return [{ label: 'Pressure', value: p.press != null ? `${fmtN(p.press)} <small>%</small>${memTag(s.memLevel)}` : '–', note: MEM_WORDS[s.memLevel] || '', meter: p.press != null ? p.press / 100 : null },
    { label: 'In use', value: s.ramUsedGB != null ? `${fmt1(s.ramUsedGB)} <small>GB</small>` : '–', note: s.ramTotalGB ? `of ${fmt1(s.ramTotalGB)} GB, ${fmtN(s.ramPct)}%` : '', meter: s.ramPct != null ? s.ramPct / 100 : null },
    { label: 'On the disk (swap)', value: s.swapGB != null ? `${fmt1(s.swapGB)} <small>GB</small>` : '–', note: s.swapGB == null ? '' : s.swapGB < .1 ? 'everything fits in memory' : 'did not fit in memory' },
    { label: 'Moving to or from disk', value: move != null ? unit(mbs(move)) : '–', note: move == null ? '' : move < 1 ? 'nothing is waiting for it' : move < 15 ? 'a little, hardly noticeable' : 'apps are waiting for it' }];
}
function drawParts(){
  const m = L.st.mem || {}, list = PARTS.filter(x => m[x[0]] != null);
  put('mParts', !list.length ? `<p class="muted">${L.ok === null ? 'Measuring…' : note}</p>` : `<div class="split" role="img" aria-label="Memory split">${list.filter(x => m[x[0]] / m.total > .004).map(([k, n, c]) => `<i class="${c}" style="flex:${m[k]}" title="${n}: ${fmt1(m[k])} GB"></i>`).join('')}</div>
    <ul class="facts">${list.map(([k, n, c, d]) => factRow(`<i class="sw box ${c}"></i>${n}`, `${fmt1(m[k])} GB`, k === 'comp' && m.packed > m.comp ? `${fmt1(m.packed)} GB packed into ${fmt1(m.comp)} GB to make room` : d)).join('')}</ul>`);
}
function drawEnough(){
  const ss = weekRecs().filter(r => r.sys.memLevel), all = timeOf(ss), tight = ss.filter(r => strained(r.sys)), t = timeOf(tight), share = all ? t / all : 0;
  if (all < 12 * 3600) { put('mEnough', `<p class="muted">This needs about 12 hours of measuring. So far: ${fmtDur(all)}.</p>`); return; }
  const who = {}; tight.forEach(r => { const m = topOf(r.sys.topRam); if (m) { const w = who[m[0]] || (who[m[0]] = { n: 0, gb: 0 }); w.n++; w.gb += m[1]; } });
  const top = Object.entries(who).sort((a, b) => b[1].n - a[1].n)[0], sw = mean(ss.map(r => r.sys.swapGB).filter(v => v != null)), sev = share < .03 ? 'good' : share < .2 ? 'warn' : 'crit';
  put('mEnough', `<div class="check-sum ${sev}"><span class="ico" style="width:14px;height:14px"></span><b>${{ good: 'Yes', warn: 'Mostly', crit: 'No, it is often short' }[sev]}</b></div>
    <ul class="facts">${factRow('Under strain, last 7 days', `${share > 0 && share < .01 ? '<1' : fmtN(share * 100)}%`, `${fmtDur(t)} of ${fmtDur(all)} measured`)}${sw != null ? factRow('On the disk, on average', `${fmt1(sw)} GB`) : ''}
    ${top && sev !== 'good' ? factRow('Biggest user at those times', esc(NPAppName(top[0])), `${gb(top[1].gb / top[1].n)} on average. Closing it when you do not need it helps most.`) : ''}</ul>
    ${sev === 'crit' && (L.st.kinds || []).length ? '<p class="muted small">Memory cannot be added to this Mac later, so choose more with the next one.</p>' : ''}`);
}

/* ---------- Disk ---------- */
function diskTiles(){
  const p = lastLive() || {}, s = nowSys() || {}, f = facts(), a = L.apps.slice().sort((x, y) => y.disk - x.disk)[0];
  return [{ label: 'Free space', value: s.diskFreeGB != null ? `${fmtN(s.diskFreeGB)} <small>GB</small>${diskLow(s) ? tag('low', 'warn') : ''}` : '–', note: s.diskSizeGB ? `of ${fmtN(s.diskSizeGB)} GB` : '', meter: s.diskSizeGB ? 1 - s.diskFreeGB / s.diskSizeGB : null },
    { label: 'Reading', value: p.dr != null ? unit(mbs(p.dr)) : '–', note: 'right now' }, { label: 'Writing', value: p.dw != null ? unit(mbs(p.dw)) : '–', note: 'right now' },
    { label: 'Busiest app', value: a && a.disk >= .1 ? unit(fmtMB(a.disk)) : '–', note: a && a.disk >= .1 ? `${esc(NPAppName(a.n))}, last minute` : 'no app stands out' },
    { label: 'Health', value: f.smart === 'Verified' ? 'Good' : f.smart && f.smart !== 'Not Supported' ? esc(f.smart) : '–', note: f.smart === 'Verified' ? 'the disk reports no problems' : f.smart && f.smart !== 'Not Supported' ? 'back up your files now' : 'this disk does not report it' }];
}
function drawDrives(){
  const list = L.st.drives || [], t = (info && info.trend) || {}, f = facts(), mv = L.st.moved, up = L.st.up;
  put('mDrives', list.length ? list.map(d => `<div class="drive"><div><b>${esc(d.d)}</b><span>${fmtN(d.free)} GB free of ${fmtN(d.size)}</span></div><div class="meter ${d.free / d.size < .05 ? 'crit' : d.free / d.size < .1 ? 'warn' : ''}"><span style="width:${((1 - d.free / d.size) * 100).toFixed(1)}%"></span></div></div>`).join('') : '<p class="muted">Measuring…</p>');
  put('mTrend', t.fullInDays ? `Shrinking by about ${fmt1(-t.perDay)} GB a day: full in about ${days(t.fullInDays)}.` : t.perDay == null ? 'After 5 days of measuring, this also says where it is heading.' : Math.abs(t.perDay) < .05 ? 'Steady over the last 30 days.' : `${t.perDay > 0 ? 'Growing' : 'Shrinking'} by about ${fmt1(Math.abs(t.perDay))} GB a day.`);
  put('mFacts', factRow('Status', f.smart ? (f.smart === 'Verified' ? 'No problems' : esc(f.smart)) : '–', 'What the disk says about itself') +
    (mv ? factRow('Written since the last restart', `${fmtN(mv[1])} GB`, up > 1 ? `About ${fmtN(mv[1] / up)} GB a day` : 'On since today') + factRow('Read since the last restart', `${fmtN(mv[0])} GB`) : ''));
}

/* ---------- Heat ---------- */
function heatTiles(){
  const p = lastLive() || {}, s = nowSys() || {}, h = L.st.heat || {}, wk = weekRecs().filter(r => r.sys.thermalLevel != null), hot = timeOf(wk.filter(r => r.sys.thermalLevel >= 2)), out = [];
  const one = (label, k, v) => { if (v != null) out.push({ label, value: unit(deg(v)), note: h[k] && h[k][2] > 1 ? `hottest of ${h[k][2]} sensors, average ${deg(h[k][1])}` : '' }); };
  out.push({ label: 'Heat level', value: s.thermalLevel != null ? HEAT_WORD[s.thermalLevel] : '–', note: s.thermalLevel == null ? note : heatNote(s.thermalLevel) });
  one('Chip', 'chip', p.tchip); one('Graphics', 'gpu', p.tgpu); one('SSD', 'ssd', p.tssd); one('Battery', 'battery', p.btemp);
  out.push({ label: 'Slowed down by heat', value: wk.length ? (hot ? fmtDur(hot) : 'Never') : '–', note: 'in the last 7 days' });
  return out;
}
function drawWarm(){
  const key = L.apps.some(a => a.energy > 0) ? 'energy' : 'cpu', list = L.apps.slice().sort((a, b) => b[key] - a[key]).slice(0, 6).filter(a => a[key] > 0), all = sum(L.apps.map(a => a[key])) || 1, s = nowSys() || {};
  put('mWarm', (list.length ? list.map(a => barRow(esc(NPAppName(a.n)), a[key] / list[0][key] * 100, `${fmtN(a[key] / all * 100)}%`, 'Share of the energy all apps use')).join('') : `<p class="muted">Measuring…</p>`) +
    `<p class="muted small mt">${s.thermalLevel >= 1 ? 'A hard, flat surface and fewer open apps cool it down fastest. ' : ''}${any(L.pts, 'btemp') ? 'Charging also warms the battery.' : ''}</p>`);
}

/* ---------- Battery ---------- */
function powerTiles(){
  const p = lastLive() || {}, s = nowSys() || {}, b = L.st.bat || s.battery, f = facts(), out = [];
  if (b) out.push({ label: 'Charge', value: `${fmtN(b.pct)} <small>%</small>`, note: esc(b.state || ''), meter: b.pct / 100 });
  out.push({ label: 'Power use', value: p.watts != null ? `${fmt1(p.watts)} <small>W</small>` : '–', note: p.watts != null ? 'the whole Mac, screen included' : note });
  if (f.hasBattery) out.push({ label: 'Battery health', value: f.maxPct ? `${f.maxPct} <small>%</small>${tag(f.worn ? 'worn' : 'good', f.worn ? 'warn' : 'good')}` : '–', note: 'of the charge it held when new' });
  out.push({ label: 'Low Power Mode', value: s.lowPower == null ? '–' : s.lowPower ? 'On' : 'Off', note: s.lowPower ? 'slower on purpose, lasts longer' : 'full speed' });
  return out;
}
function drawBattery(){
  const f = facts(), p = lastLive() || {}, n = info && info.nap;
  put('mFacts', f.hasBattery === false ? '<li><p>This Mac has no battery.</p></li>' : factRow('Holds', f.maxPct ? `${f.maxPct}%` : '–', 'of the charge it held when new') + factRow('Charge cycles', f.cycles != null ? fmtN(f.cycles) : '–', 'Apple designs Mac laptop batteries for about 1,000') +
    factRow('Temperature', p.btemp != null ? `${fmt1(p.btemp)} °C` : '–', 'Above 40 °C a battery wears out faster'));
  put('mNap', n ? factRow('Last sleep on battery', `${n.before - n.after}% lost`, `${fmtFull(toDate(n.from))} to ${fmtTime(toDate(n.to))}`) : '<li><p>Shows up after the Mac has slept on battery.</p></li>');
}

/* ---------- charts of each view ---------- */
const pct = v => Math.round(v) + '%', memLine = p => p.topMem ? `<div class="tt-sub">Most: ${esc(NPAppName(p.topMem[0]))} (${gb(p.topMem[1])})</div>` : '';
const appLine = p => p.top ? `<div class="tt-sub">Busiest: ${esc(NPAppName(p.top[0]))} (${fmt1(p.top[1])}%)</div>` : '';
function drawCharts(){
  const r = span(), v = ui.macView, live = r === 'live', long = ['7d', '30d', '1y'].includes(r);
  if (v === 'sum') drawCardCharts();
  if (v === 'cpu') {
    plot('mCpu', { label: 'Processor load', max: 100, axis: pct, fmt: x => fmt1(x) + '%', ref: limitLine(), stack: live, series: live ? [{ k: 'u', name: 'Apps and services', short: 'Apps', cls: 's1', area: true }, { k: 's', name: 'macOS core', short: 'macOS', cls: 's2', area: true }]
      : [{ k: 'cpu', name: 'Average', cls: 's1', area: true, band: long }, ...(long ? [] : [{ k: 'cpuMax', name: 'Highest moment', short: 'Highest', cls: 's2' }])], more: p => (live && p.cpu != null ? row('', 'Together', fmt1(p.cpu) + '%') : '') + appLine(p) });
    plot('mGpu', { label: 'Graphics load', max: 100, axis: pct, fmt: x => fmtN(x) + '%', series: [{ k: 'gpu', name: 'Graphics', cls: 's1', area: true, band: long }] });
  }
  if (v === 'mem') {
    plot('mMem', { label: 'Memory pressure and use', max: 100, axis: pct, fmt: x => fmtN(x) + '%', series: [{ k: 'press', name: 'Pressure', cls: 's1', area: true, band: long }, { k: 'ram', name: 'In use', cls: 's2' }], more: memLine });
    plot('mSwap', { label: 'Swap', floor: 1, axis: x => fmtAxisNum(x) + ' GB', fmt: x => fmt1(x) + ' GB', series: [{ k: 'swap', name: 'On the disk', cls: 's1', area: true, band: long }], more: p => p.si != null ? row('', 'Moving', mbs(p.si + p.so)) : '' });
  }
  if (v === 'disk') {
    plot('mIo', { label: 'Disk activity', floor: 5, axis: x => fmtAxisNum(x) + ' MB', fmt: mbs, series: ioSeries(slice().pts || []) });
    plot('mDisk', { label: 'Free disk space', floor: 20, axis: x => fmtN(x) + ' GB', fmt: x => fmtN(x) + ' GB', empty: 'Free space changes slowly: choose 24 hours or longer', series: [{ k: 'disk', name: 'Free', cls: 's1', area: true }] });
  }
  if (v === 'heat') {
    const pts = slice().pts || [], chip = any(pts, 'tchip');
    plot('mTemp', { label: 'Temperatures', floor: chip ? 100 : 50, step: chip ? 25 : 10, axis: x => x + '°', fmt: deg, ref: chip ? { v: 95, label: 'Very hot for the chip, 95 °C' } : any(pts, 'btemp') ? { v: 40, label: 'Too warm for a battery, 40 °C' } : null, empty: 'macOS did not share a temperature in this time',
      series: [{ k: 'tchip', name: 'Chip, hottest sensor', short: 'Chip', cls: 's1' }, { k: 'tgpu', name: 'Graphics', cls: 's2' }, { k: 'tssd', name: 'SSD', cls: 's3' }, { k: 'btemp', name: 'Battery', cls: 's4' }], more: p => (p.h != null ? row('', 'Heat level', HEAT_WORD[Math.round(p.h)] || '–') : '') + appLine(p) });
    put('mTempD', chip || any(L.pts, 'tchip') ? 'Short peaks are normal. macOS slows the chip down by itself before it can be damaged.' : L.ok ? `This Mac does not share chip temperatures. The ${warmth() ? 'battery temperature and the heat level' : 'heat level above'} still show${warmth() ? '' : 's'} when it gets too warm.` : '');
  }
  if (v === 'power') {
    plot('mWatts', { label: 'Power use', floor: 10, axis: x => fmtAxisNum(x) + ' W', fmt: x => fmt1(x) + ' W', series: [{ k: 'watts', name: 'Power', cls: 's1', area: true, band: long }], more: appLine });
    plot('mBat', { label: 'Battery charge', max: 100, axis: pct, fmt: x => fmtN(x) + '%', ref: { v: 20, label: 'Low, 20%' }, series: [{ k: 'bat', name: 'Charge', cls: 's1', area: true }] });
  }
}
function drawWeek(){
  const v = ui.macView, w = (info && info.week) || {};
  if (v === 'cpu') heatmap('mWeek', 'cpu', [10, 25, 50, 75], pct, 'Busiest', 'Processor, hour by hour over the last 7 days.');
  if (v === 'mem') heatmap('mWeek', 'press', [30, 50, 70, 85], pct, 'Tightest', 'Memory pressure, hour by hour over the last 7 days.');
  if (v === 'heat') { const has = k => Object.keys(w[k] || {}).length > 0, chip = has('tchip') || !has('btemp');
    $('mWeek').closest('.card').style.display = info && L.ok && !has('tchip') && !has('btemp') && !warmth() ? 'none' : '';
    heatmap('mWeek', chip ? 'tchip' : 'btemp', chip ? [45, 60, 75, 90] : [28, 32, 36, 40], deg, chip ? 'Hottest' : 'Warmest', `${chip ? 'Chip' : 'Battery'} temperature, hour by hour over the last 7 days.`); }
}

/* ---------- Apps ---------- */
const secs = v => v < 60 ? Math.round(v) + ' s' : v < 3600 ? Math.round(v / 60) + ' min' : `${Math.floor(v / 3600)} h ${Math.round(v % 3600 / 60)} min`;
let order = [], pressed = false, pressTimer;
const press = e => { if (e.button) return; pressed = true; clearTimeout(pressTimer); pressTimer = setTimeout(() => { pressed = false; }, 1500); };       // a click that never ends must not stop the page
function drawMacApps(){
  if (pressed) return;                                              // never swap rows under a click
  const now = ui.macApps === 'now', find = $('mFind').value.trim().toLowerCase(), conns = {};
  const cols = now ? [['cpu', 'Processor', v => fmt1(v) + '%'], ['mem', 'Memory', gb], ['disk', 'Disk, last minute', fmtMB], ['energy', 'Energy impact', fmt1], ['conn', 'Connections', fmtN]]
    : [['cpu', 'Processor time', secs], ['mem', 'Most memory', gb], ['energy', 'Share of energy', v => v < 1 ? '<1%' : fmtN(v) + '%'], ['data', 'Internet data', fmtMB]];
  const sort = cols.some(c => c[0] === ui.macSort) ? ui.macSort : 'cpu';
  let rows = [];
  if (now) {
    [lastRec && lastRec.tcpApps, lastRec && lastRec.udpApps].forEach(o => Object.entries(o || {}).forEach(([a, v]) => { conns[a] = (conns[a] || 0) + v; }));
    rows = L.apps.map(a => ({ app: a.n, cpu: a.cpu, mem: a.mem, disk: a.disk, energy: a.energy, conn: conns[a.n], q: a.q, k: a.k }));
  } else if (info && info.apps) rows = (info.apps[ui.macApps] || []).map(r => ({ app: r.app, cpu: r.cpu, mem: r.mem, energy: r.share, data: r.data }));
  rows = rows.filter(r => find ? (NPAppName(r.app) + ' ' + r.app).toLowerCase().includes(find) : r[sort] > 0).sort((a, b) => (b[sort] || 0) - (a[sort] || 0));
  if (now && $('mApps').matches(':hover') && order.length) { const at = a => { const i = order.indexOf(a.app); return i < 0 ? 1e6 : i; }; rows.sort((a, b) => at(a) - at(b)); }      // hold still while the mouse is on the list
  order = rows.map(r => r.app);
  const all = rows.length, max = Math.max(...rows.map(r => r[sort] || 0), .1);
  rows = rows.slice(0, ui.macAll ? 200 : 12);
  put('mAppsDesc', (now ? (L.apps.length ? 'Right now, updated every few seconds. ' : 'Measuring… ') : 'Added up around the clock. ') + 'Click an app for its own page, or a column to sort. Helpers count as the app they belong to.');
  document.querySelectorAll('#mAppSeg button').forEach(b => b.setAttribute('aria-pressed', b.dataset.k === ui.macApps));
  $('mMore').hidden = all <= 12; $('mMore').textContent = ui.macAll ? 'Show fewer' : `Show all ${all}`;
  put('mApps', `<thead><tr><th>App</th>${cols.map(c => `<th class="num"><button class="mth" data-k="${c[0]}" aria-pressed="${c[0] === sort}">${c[1]}</button></th>`).join('')}${now ? '<th><span class="sr">Close</span></th>' : ''}</tr></thead><tbody>` +
    (rows.length ? rows.map(r => `<tr><td class="mapp"><button class="alink" data-app="${esc(r.app)}">${esc(NPAppName(r.app))}</button>${follow.includes(r.app) ? tag('followed', 'good') : ''}<span class="mbarline" style="width:${Math.max(1, (r[sort] || 0) / max * 100).toFixed(0)}%"></span></td>${cols.map(c => `<td class="num${c[0] === sort ? ' on' : ''}">${r[c[0]] > 0 ? c[2](r[c[0]]) : '–'}</td>`).join('')}${now ? `<td class="num">${r.q ? `<button class="linkbtn" data-quit="${esc(r.app)}">Quit</button>` : ''}</td>` : ''}</tr>`).join('')
      : `<tr><td class="muted" colspan="7">${find ? 'No app with that name.' : now ? (L.apps.length ? 'Nothing at the moment.' : 'Measuring…') : 'Nothing added up for this time yet.'}</td></tr>`) + '</tbody>');
}
/* quit and force quit */
let quitting = '';
function askQuit(app, text, force){
  quitting = app; const d = $('quitDlg'), f = d.querySelector('[data-q="force"]'), q = d.querySelector('[data-q="quit"]');
  $('qTitle').textContent = force ? `Force quit ${NPAppName(app)}?` : `Quit ${NPAppName(app)}?`; $('qBody').innerHTML = `<div>${text}</div>`;
  f.textContent = force ? 'Force quit now' : 'Force quit…'; f.dataset.sure = force ? '1' : ''; f.hidden = false; q.hidden = !!force;
  if (!d.open) d.showModal();
}
const QUIT_TEXT = app => 'It closes the normal way, so it can still ask you to save your work.' + (/Edge|Chrome|Safari|Firefox|Brave|Arc|Opera|NetPulse/i.test(app) ? '<br><br>If NetPulse is open in this app, it closes too.' : '');
const FORCE_TEXT = 'Force quit closes it at once. Anything you have not saved in it is lost. Use this only when it no longer reacts.';
async function quitApp(force){
  const app = quitting, d = $('quitDlg');
  $('qBody').innerHTML = '<div class="fx-wait"><span class="spinner big"></span><div><b>Closing it</b><div class="muted small">This can take a few seconds.</div></div></div>';
  d.querySelectorAll('.dlg-foot .btn').forEach(b => { b.hidden = b.dataset.q !== 'no'; });
  try { const j = await api('/api/mac/quit', { app, force }); if (quitting !== app || !d.open) { toast(j.message); return; }
    if (j.ok || force) { d.close(); toast(j.message); } else askQuit(app, esc(j.message) + '<br><br>' + FORCE_TEXT, true);
  } catch (e) { d.close(); toast('Could not close it: ' + e.message); }
}
$('quitDlg').addEventListener('click', e => { const b = e.target.closest('[data-q]'); if (e.target === $('quitDlg') || (b && b.dataset.q === 'no')) { quitting = ''; $('quitDlg').close(); return; }
  if (!b) return; if (b.dataset.q === 'quit') quitApp(false); else if (b.dataset.sure) quitApp(true); else askQuit(quitting, FORCE_TEXT, true); });

/* ---------- putting it together ---------- */
const TILES = { cpu: cpuTiles, mem: memTiles, disk: diskTiles, heat: heatTiles, power: powerTiles };
function drawLive(){                                                // what changes every 2 seconds
  const v = ui.macView, ok = L.ok && lastLive();
  $('mDot').className = 'live-dot' + (L.ok === false ? ' off' : ok && !L.paused ? '' : ' idle'); $('mLive').textContent = L.paused ? `Paused at ${new Date(L.paused).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}. Measuring goes on` : L.ok === false ? 'Not answering' : ok ? 'Updates every 2 seconds' : 'Starting…';
  if (pressed) return;                                              // never swap something under a click
  if (TILES[v]) put('mTiles', tileHtml(TILES[v]()));
  if (v === 'sum') { drawCards(); drawWhy(); drawFollow(); }
  if (v === 'cpu') drawCores();
  if (v === 'mem') drawParts();
  if (v === 'disk') drawDrives();
  if (v === 'heat') drawWarm();
  if (v === 'power') drawBattery();
}
function drawPage(){
  const noPower = info && facts().hasBattery === false && !any(L.pts, 'watts');
  document.querySelector('#mViews [data-k="power"]').hidden = !!noPower; if (noPower && ui.macView === 'power') ui.macView = 'sum';
  skeleton();
  document.querySelectorAll('#mViews button').forEach(b => b.setAttribute('aria-pressed', b.dataset.k === ui.macView));
  document.querySelectorAll('#mRange button').forEach(b => b.setAttribute('aria-pressed', b.dataset.k === span()));
  const sumView = ui.macView === 'sum'; $('mChoose').hidden = !sumView; $('mBack').hidden = sumView || !fromSum; $('mPause').textContent = L.paused ? 'Continue' : 'Pause'; $('mPause').classList.toggle('primary', !!L.paused);
  $('mZoom').hidden = !zoom; if (zoom) put('mZoom', `${fmtFull(new Date(zoom.x0))} to ${fmtTime(new Date(zoom.x1))} <b aria-label="Close">×</b>`);
  if (info && info.follow) follow = info.follow;
  if (sumView) drawCardFrames();
  drawLive(); drawCharts(); drawWeek(); drawMacApps();
  if (sumView) { drawLanes(); drawEvents(); drawFollow(true); }
  if (ui.macView === 'cpu') drawMoments();
  if (ui.macView === 'mem') drawEnough();
}
async function pull(){
  if (ui.tab !== 'pc' || document.hidden || L.paused) return;
  if (L.busy) { L.again = true; return; }
  L.busy = true; L.again = false; const first = !L.ok, hour = ui.macSpan === '1h' && Date.now() - L.hourAt > 14e3, newest = L.pts.length ? +L.pts[L.pts.length - 1].t : 0, apps = L.appsAt;
  try {
    const r = await fetch(`/api/mac/live?since=${newest}&apps=${apps}${hour ? '&hour=1' : ''}`, { cache: 'no-store' }); if (!r.ok) throw 0;
    const j = await r.json(), fresh = (j.points || []).map(fromLive);
    if (newest > j.now + 60e3) { L.pts = []; L.hour = []; L.hourAt = L.appsAt = 0; }                    // the clock was set back
    fresh.forEach(p => { p.io = p.dr == null ? null : p.dr + p.dw; });
    L.pts = L.pts.concat(fresh).filter(p => p.t > Date.now() - RANGES.live - 30e3);
    if (j.hour) { L.hour = j.hour.map(fromLive); L.hourAt = Date.now(); }
    if (j.apps) { L.apps = j.apps; L.appsAt = j.appsAt; }
    delete j.points; delete j.apps; delete j.hour; L.st = j; L.ok = true;
  } catch (e) { L.ok = false; }
  finally { L.busy = false; }
  if (ui.tab !== 'pc' || L.paused) return;
  if (L.again) setTimeout(pull, 0);
  if ((first || L.pts.length === 4) && L.ok) { drawPage(); return; }
  skeleton(); drawLive();
  if (span() === 'live' || (hour && L.ok && !zoom)) { drawCharts(); if (ui.macView === 'cpu') drawMoments(); }
  if (L.appsAt !== apps && ui.macApps === 'now') drawMacApps();
}
setInterval(pull, 2000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) pull(); });
window.drawMacPage = () => { drawPage(); pull(); loadInfo().then(fresh => { if (fresh && ui.tab === 'pc') drawPage(); }); };
/* from the Summary into the details: the Back button, or the one on the page, returns to it */
let fromSum = false;
function goView(v, at, z){
  const into = ui.macView === 'sum' && v !== 'sum';
  if (into) { history.replaceState({ np: 'sum' }, '', '#pc'); history.pushState({ np: v, z }, '', '#pc'); fromSum = true; }
  if (v === 'sum') fromSum = false;
  openView(v, at, z);
}
function openView(v, at, z){
  zoom = v === 'sum' ? null : z || (z === undefined ? zoom : null); ui.macView = v; ui.macSort = VIEW_SORT[v]; saveUi(); drawMacPage();
  const box = at && $(at) && $(at).closest('.card,.mtiles'); if (!box || at === 'mTiles') { if (at || v === 'sum') window.scrollTo(0, 0); return; }
  box.scrollIntoView({ block: box.offsetHeight > innerHeight * .7 ? 'start' : 'center' }); box.classList.add('hit'); setTimeout(() => box.classList.remove('hit'), 1800);
}
window.addEventListener('popstate', e => { const v = e.state && e.state.np; if (!v || !VIEWS.some(x => x[0] === v)) return; fromSum = v !== 'sum'; if (ui.tab === 'pc') openView(v, v === 'sum' ? '' : 'mTiles', e.state.z || null); else { ui.macView = v; zoom = null; } });
$('mBack').onclick = () => { if (history.state && history.state.np && history.state.np !== 'sum') history.back(); else goView('sum'); };
$('mViews').onclick = e => { const k = e.target.dataset.k; if (k) goView(k); };
$('mRange').onclick = e => { const k = e.target.dataset.k; if (!k) return; zoom = null; ui.macSpan = k; saveUi(); drawMacPage(); };
$('mZoom').onclick = () => { zoom = null; drawMacPage(); };
$('mPause').onclick = () => { L.paused = L.paused ? 0 : Date.now(); drawPage(); if (!L.paused) pull(); };
$('mView').addEventListener('pointerdown', press);
$('mView').addEventListener('click', e => {
  pressed = false;
  const f = e.target.closest('[data-follow]'), a = e.target.closest('[data-app]'), ev = e.target.closest('[data-ev]'), cell = e.target.closest('.lane .sb'), b = e.target.closest('[data-view]');
  if (e.target.closest('[data-run]')) return;
  if (f) setFollow(f.dataset.follow, true);
  else if (a) showApp(a.dataset.app);
  else if (ev) { ui.macEv = ev.dataset.ev; allEvents = false; saveUi(); drawEvents(); }
  else if (e.target.id === 'mEventsM') { allEvents = !allEvents; drawEvents(); }
  else if (cell) { const k = cell.parentElement.dataset.lane, c = laneCells[k] && laneCells[k][+cell.dataset.i], B = trackMs() / laneCells[k].length; if (c && c.r) goView(k, TRACK[k].at, around(c.t0, c.t0 + B)); else toast('Nothing was measured in that time.'); }
  else if (b) goView(b.dataset.view, b.dataset.at, b.dataset.zoom ? around(...b.dataset.zoom.split(',').map(Number)) : undefined);
});
/* the minutes before and after belong to the picture */
const around = (a, b) => { const more = Math.max(20 * 60e3, (b - a) * .25); return { x0: a - more, x1: Math.min(Date.now(), b + more), a, b }; };
/* dialogs: one app, cards, limits */
['appDlg', 'chooseDlg', 'limitDlg'].forEach(id => $(id).addEventListener('click', e => { if (e.target === $(id) || e.target.closest('[data-close]')) $(id).close(); }));
$('aRange').onclick = e => { const k = e.target.dataset.k; if (k) { ui.macAppSpan = k; saveUi(); drawApp(); } };
$('aFollow').onclick = () => setFollow(openApp, !follow.includes(openApp));
$('mChoose').onclick = () => { drawChoose(); $('chooseDlg').showModal(); };
$('cBody').addEventListener('click', e => { const m = e.target.closest('[data-move]'), c = e.target.closest('[data-show]'); if (!m && !c) return;
  if (m) { const [k, by] = m.dataset.move.split(','), seen = cardOrder().filter(x => !missing(x)), i = seen.indexOf(k), j = i + +by; if (j < 0 || j >= seen.length) return; [seen[i], seen[j]] = [seen[j], seen[i]]; ui.macOrder = seen.concat(cardOrder().filter(x => missing(x))); }
  else { const k = c.dataset.show; ui.macHide = (ui.macHide || []).filter(x => x !== k).concat(c.checked ? [] : [k]); }
  saveUi(); if (m) drawChoose(); drawPage(); });
$('cReset').onclick = () => { ui.macOrder = []; ui.macHide = []; saveUi(); $('cBody').npHtml = ''; drawChoose(); drawPage(); };
$('mLimits').onclick = async () => { $('lBody').npHtml = ''; drawLimits(); $('limitDlg').showModal(); try { alertsOn = (await (await fetch('/api/alerts', { cache: 'no-store' })).json()).enabled; $('lAlerts').checked = alertsOn; } catch (e) {} };
$('lBody').addEventListener('change', async e => { const k = e.target.dataset.lim; if (k) { saveLimits({ [k]: +e.target.value }); return; }
  if (e.target.id === 'lAlerts') { const on = e.target.checked; try { alertsOn = (await api('/api/alerts', { enabled: on })).enabled; $('alertsOn').checked = alertsOn; toast(alertsOn ? 'Alerts are on.' : 'Alerts are off.'); } catch (err) { toast('Could not save: ' + err.message); e.target.checked = !on; } } });
$('lReset').onclick = () => saveLimits(Object.fromEntries(LIMITS.flatMap(x => x[2]).map(([k, std]) => [k, std])));
$('mAppSeg').onclick = e => { const k = e.target.dataset.k; if (!k) return; ui.macApps = k; saveUi(); drawMacApps(); };
$('mFind').oninput = drawMacApps;
$('mMore').onclick = () => { ui.macAll = !ui.macAll; saveUi(); drawMacApps(); };
$('mApps').addEventListener('pointerdown', press);
window.addEventListener('pointerup', () => { if (pressed) setTimeout(() => { pressed = false; }, 0); });
window.addEventListener('pointercancel', () => { pressed = false; });
$('mApps').onclick = e => { pressed = false; const b = e.target.closest('.mth'), q = e.target.closest('[data-quit]'), a = e.target.closest('[data-app]'); if (a) { showApp(a.dataset.app); return; } if (b) { ui.macSort = b.dataset.k; saveUi(); order = []; drawMacApps(); } if (q) askQuit(q.dataset.quit, QUIT_TEXT(NPAppName(q.dataset.quit))); };
document.addEventListener('np-tab', e => { if (e.detail === 'pc') $('rangeSeg').style.visibility = 'hidden'; });       // this page has its own, longer range
const baseAll = renderAll;
renderAll = () => { baseAll(); if (ui.tab === 'overview') loadInfo().then(fresh => { if (fresh && ui.tab === 'overview') renderInsights(ovInsights(computeScores(), inRange(recs), RANGE_NAME[ui.range])); }); };

/* ---------- Overview, built for the Mac: processor, memory and heat first, the internet in one card ----------
   The live card shows what the local service measures every 15 seconds anyway (/api/mac/glance), so an open Overview adds no work. */
const G = { pts: [], st: {}, apps: [], ok: null };
const OV_VIEW = ['cpu', 'mem', 'mem', 'mem', 'heat', 'cpu', 'disk', 'power'], OV_AT = ['mCpu', 'mMem', 'mMem', 'mSwap', 'mTemp', 'mGpu', 'mDisk', ''];
const openMac = (v, at, z) => { zoom = null; ui.macView = 'sum'; showTab('pc'); if (v && v !== 'sum') goView(v, at, z); else window.scrollTo(0, 0); };
function gNow(){
  const p = G.pts[G.pts.length - 1], m = G.st.mem || {};
  return !p || Date.now() - p.t > 90e3 ? {} : { cpu: p.cpu, press: p.press, level: LEVELS[p.ml], swap: p.swap, chip: p.tchip, gpu: p.gpu, h: p.h, used: m.used, total: m.total, top: p.top };
}
(() => {
  const dash = $('tab-overview').querySelector('.dash'), live = dash.querySelector('.livecard'), tl = $('strip').closest('.card'), keep = document.createElement('div');
  const section = (cls, id, html) => { const e = document.createElement('section'); e.className = 'card ' + cls; e.id = id; e.innerHTML = html; return e; };
  dash.querySelector('.health .eyebrow').textContent = 'Mac health';
  // the internet, in one card: the live ping, drops, the connection strip and the speed check move in here
  const net = section('w4 ov-net', 'ovNet', `<div class="head-row"><h2>Internet</h2><button class="linkbtn" data-ovgo="internet">Details →</button></div>
    <div class="ov-net-top"><div class="ov-gauge"></div><div class="ov-net-now"><div class="ov-up"></div></div></div><div class="chips ov-net-chips"></div><p class="desc" id="ovNetSum"></p>
    <div class="ov-mini" id="ovNetStats"></div><div class="ov-strip"></div><div class="ov-speed"></div>`), q = s => net.querySelector(s);
  q('.ov-gauge').append($('gauge'), $('gaugeVal'), $('gaugeSub'), $('gaugeBest'));                   // the speed check, as on the shared Overview
  q('.ov-net-now').prepend(live.querySelector('.live-head'), live.querySelector('.live-ping'), $('spark'));
  q('.ov-up').append($('uptimeBig'));
  q('.ov-net-chips').append($('liveWifi').parentElement, $('liveRouter').parentElement);
  q('.ov-net-chips').insertAdjacentHTML('beforeend', '<span class="chip">Drops <b id="ovDrops">–</b></span>');
  q('.ov-strip').append($('strip'), $('stripAxis'), tl.querySelector('.legend'), $('stripTip'));
  $('speedBtn').className = 'btn'; q('.ov-speed').append($('speedBtn'), $('speedNote'));
  keep.hidden = true; keep.append(live.querySelector('.live-col'), live.querySelector('.speed-col'), tl, $('donut').closest('.card'));        // still filled by the shared code, never shown
  // live: processor, heat and memory
  live.classList.add('ov-live');
  live.innerHTML = `<div class="live-col"><div class="live-head"><span class="live-dot idle" id="ovDot"></span>Live <span class="muted small" id="ovNote">connecting…</span></div>
      <div class="ov-big"><div><span id="ovCpu">–</span><small>% processor</small></div><div><span id="ovHeat">–</span><small id="ovHeatU"></small></div></div>
      <div class="legend ov-legend" id="ovChartL"></div><div class="chart" id="ovChart"></div><div class="chips" id="ovChips"></div></div>
    <div class="speed-col"><div class="eyebrow">Memory</div><svg class="gauge" id="ovGauge" viewBox="0 0 240 146" aria-label="Memory in use"></svg>
      <div class="gauge-val" id="ovMem">–</div><div class="gauge-sub" id="ovMemSub"></div><div class="ov-parts" id="ovParts"></div>
      <button class="btn mt" data-ovgo="mem" data-at="mParts">See what uses it</button></div>`;
  const perf = section('w8 ov-perf', 'ovPerf', `<div class="head-row"><div><h2>When was it slow?</h2><p class="desc" id="ovPerfD"></p></div><button class="linkbtn" data-ovgo="sum">This Mac →</button></div>
    <div class="lane-box" id="ovLanes"></div><div class="tl-stats" id="ovStats"></div><div class="tip" id="ovLaneTip" hidden></div>`);
  $('kpis').after(perf, net); dash.append(keep);
  $('feed').closest('.card').querySelector('h2').textContent = 'What happened';
  $('busy').closest('.card').querySelector('.linkbtn').insertAdjacentHTML('beforebegin', segHtml('ovAppSeg', 'Sort apps by', [['cpu', 'Processor'], ['mem', 'Memory']]));
  $('tab-overview').addEventListener('click', e => {
    const seg = e.target.closest('#ovAppSeg [data-k]'), app = e.target.closest('[data-app]'), go = e.target.closest('[data-ovgo]'), cell = e.target.closest('#ovLanes .sb'), v = e.target.closest('[data-view]'), kpi = e.target.closest('#kpis .kpi');
    if (seg) { ui.ovApps = seg.dataset.k; saveUi(); drawOvApps(); }
    else if (app) showApp(app.dataset.app);
    else if (go && go.dataset.ovgo === 'internet') showTab('internet');
    else if (go) openMac(go.dataset.ovgo, go.dataset.at, go.dataset.zoom ? around(...go.dataset.zoom.split(',').map(Number)) : undefined);
    else if (cell) { const k = cell.parentElement.dataset.ovlane, c = ovCells[k] && ovCells[k][+cell.dataset.i]; if (c && c.r) openMac(k, TRACK[k].at, around(c.t0, c.t0 + ovB)); else toast('Nothing was measured in that time.'); }
    else if (v) openMac(v.dataset.view, v.dataset.at);
    else if (kpi) { const i = [...$('kpis').children].indexOf(kpi); if (OV_VIEW[i]) openMac(OV_VIEW[i], OV_AT[i]); }
  });
  perf.addEventListener('pointermove', e => {
    const tip = $('ovLaneTip'), cell = e.target.closest('#ovLanes .sb'), k = cell && cell.parentElement.dataset.ovlane, c = k && ovCells[k] && ovCells[k][+cell.dataset.i];
    if (!c) { tip.hidden = true; return; }
    const T = TRACK[k], who = c.r && T.who(c.r.sys), z = naps.find(n => n.from < c.t0 + ovB && n.to > c.t0), box = perf.getBoundingClientRect(), b = cell.getBoundingClientRect();
    tip.innerHTML = `<div class="tt-time">${T.name}, ${fmtFull(c.r ? c.r.t : new Date(c.t0))}</div>` + (c.r ? row('box st-' + SEV[T.lv(c.r.sys)], T.words[T.lv(c.r.sys)], T.text(c.r.sys)) + (who ? `<div class="tt-sub">${k === 'mem' ? 'Most memory' : 'Busiest'}: ${esc(NPAppName(who[0]))} (${k === 'mem' ? gb(who[1]) : fmt1(who[1]) + '%'})</div>` : '') + '<div class="tt-sub">Click to look at that time</div>'
      : `<div class="tt-sub">${!cell.classList.contains('sleep') ? 'No data' : z && z.kind === 'off' ? 'Turned off' : 'Asleep'}</div>`);
    tip.hidden = false; tip.style.left = Math.max(0, Math.min(box.width - tip.offsetWidth, b.left - box.left - tip.offsetWidth / 2)) + 'px'; tip.style.top = (b.top - box.top - tip.offsetHeight - 8) + 'px';
  });
  perf.addEventListener('pointerleave', () => { $('ovLaneTip').hidden = true; });
})();

/* the score counts only the Mac: processor, memory, heat, and disk space once it runs low */
function drawOvHealth(rs, rn){
  const ss = rs.filter(r => r.sys && r.sys.cpuAvg != null), all = timeOf(ss), s = (lastRec && lastRec.sys) || {};
  if (!ss.length) { $('ringMain').innerHTML = ringWrap(150, 13, null, 'info', '<div class="rc-num">–</div><div class="rc-lbl">of 100</div>'); $('verdict').textContent = 'Collecting data…'; $('summary').textContent = 'Gathering the first measurements. This takes a few minutes.'; $('rings').innerHTML = ''; return; }
  const share = f => all ? timeOf(ss.filter(r => f(r.sys))) / all : 0, cpuAvg = mean(ss.map(r => r.sys.cpuAvg)), cpuPk = Math.max(...ss.map(r => r.sys.cpuMax ?? r.sys.cpuAvg));
  const tight = ss.filter(r => strained(r.sys)), hot = ss.filter(r => r.sys.thermalLevel >= 2), chips = ss.map(r => r.sys.chipC).filter(v => v != null), chipPk = chips.length ? Math.max(...chips) : null;
  const cpu = clamp(Math.round(100 - Math.max(0, cpuAvg - 35) * 1.1 - share(x => x.cpuAvg >= cpuLimit()) * 60 - share(x => x.cpuAvg >= busyFrom()) * 25));
  const mem = ss.some(r => r.sys.memLevel) ? clamp(Math.round(100 - share(x => x.memLevel === 'warn') * 70 - share(x => x.memLevel === 'critical') * 120 - (s.swapGB > (s.ramTotalGB || 1e9) / 2 ? 8 : 0))) : null;
  const heat = ss.some(r => r.sys.thermalLevel != null) ? clamp(Math.round(100 - share(x => x.thermalLevel === 1) * 40 - share(x => x.thermalLevel >= 2) * 150 - (chipPk >= 100 ? 10 : 0))) : null;
  const parts = [cpu, mem, heat, diskLow(s) ? (s.diskFreeGB < 8 ? 30 : 60) : null].filter(v => v != null), overall = Math.round(mean(parts) * .5 + Math.min(...parts) * .5);
  $('ringMain').innerHTML = ringWrap(150, 13, overall, grade(overall), `<div class="rc-num">${overall}</div><div class="rc-lbl">of 100</div>`);
  $('verdict').textContent = overall >= 80 ? 'Running smoothly' : overall >= 60 ? 'Busy at times' : 'Needs attention';
  $('summary').textContent = [cpuAvg >= busyFrom() ? `The processor was busy, ${fmtN(cpuAvg)}% on average.` : `The processor had room, ${fmtN(cpuAvg)}% busy on average.`,
    mem == null ? '' : tight.length ? `Memory was under strain for ${fmtDur(timeOf(tight))}.` : 'Memory had enough room.',
    heat == null ? '' : hot.length ? `It got hot for ${fmtDur(timeOf(hot))}, so macOS slowed it down.` : `No overheating${chipPk != null ? `, chip up to ${fmtN(chipPk)} °C` : ''}.`,
    diskLow(s) ? `Only ${fmtN(s.diskFreeGB)} GB of disk space left.` : ''].filter(Boolean).join(' ');
  $('updated').textContent = `Updated ${ago(generated)} · last ${rn}`;
  $('rings').innerHTML = [['Processor', cpu, `${fmtN(cpuAvg)}% on average`], ['Memory', mem, mem == null ? 'waiting' : tight.length ? `strained ${fmtDur(timeOf(tight))}` : 'had room'],
    ['Heat', heat, heat == null ? 'not shared' : hot.length ? `hot ${fmtDur(timeOf(hot))}` : chipPk != null ? `peak ${fmtN(chipPk)} °C` : 'normal']]
    .map(([l, v, sub]) => `<div class="mini-ring">${ringWrap(58, 6, v, grade(v), `<div class="rc-num sm">${v ?? '–'}</div>`)}<div style="min-width:0"><div class="mr-label">${l}</div><div class="mr-sub">${sub}</div></div></div>`).join('');
}

/* the last hour: the 2 minute checks, then the 15 second readings */
function drawOvLive(){
  if (!$('ovChart')) return;
  const n = gNow(), s = (lastRec && lastRec.sys) || {}, m = G.st.mem || {}, x1 = Date.now(), x0 = x1 - 3600e3, first = G.pts.length ? +G.pts[0].t : x1;
  const pts = flat().filter(p => p.t >= x0 && p.t < first - 20e3).concat(G.pts.filter(p => p.t >= x0));
  $('ovDot').className = 'live-dot' + (n.cpu != null ? '' : ' idle');
  put('ovNote', isPaused() ? 'collection is paused' : n.cpu != null ? 'every 15 seconds' : G.ok === false ? 'waiting for the NetPulse service' : 'waiting for the first reading');
  put('ovCpu', fmtN(n.cpu ?? s.cpuAvg));
  const chip = n.chip ?? s.chipC, lv = n.h ?? s.thermalLevel;
  put('ovHeat', chip != null ? fmtN(chip) : lv != null ? HEAT_WORD[lv] : '–'); put('ovHeatU', chip != null ? ' °C chip' : ' heat');
  plot('ovChart', { data: { pts, x0, x1, gap: Math.max(gapMs(), 60e3) }, mini: true, h: 120, label: 'Processor and memory pressure over the last hour', max: 100, axis: v => v + '%', left: 42, fmt: v => fmtN(v) + '%',
    series: [{ k: 'cpu', name: 'Processor', cls: 's1', area: true }, { k: 'press', name: 'Memory pressure', cls: 's2' }], more: p => (p.tchip != null ? row('', 'Chip', deg(p.tchip)) : '') + appLine(p) });
  const gp = n.gpu ?? s.gpuLoad, sw = n.swap ?? s.swapGB, b = G.st.bat || s.battery, top = n.top || topOf(s.topCpu);
  put('ovChips', [gp != null && `<span class="chip">Graphics <b>${fmtN(gp)}%</b></span>`, sw != null && `<span class="chip">Swap <b>${fmt1(sw)} GB</b></span>`,
    G.st.load != null && `<span class="chip" title="Programs ready to run, for ${G.st.ncpu} cores">Load <b>${fmt1(G.st.load)}</b></span>`, b && b.pct != null && `<span class="chip">Battery <b>${fmtN(b.pct)}%</b></span>`,
    top && `<button class="chip" data-app="${esc(top[0])}">Busiest <b>${esc(NPAppName(top[0]))}</b></button>`].filter(Boolean).join(''));
  // memory: the gauge is what is in use, its colour is the pressure macOS reports
  const used = n.used ?? s.ramUsedGB, total = n.total ?? s.ramTotalGB, press = n.press ?? s.memPressure, level = n.level || s.memLevel, f = used != null && total ? Math.min(1, used / total) : 0;
  const cx = 120, cy = 122, r = 96, arc = `M${cx - r},${cy} A${r},${r} 0 0 1 ${cx + r},${cy}`;
  put('ovGauge', `<path d="${arc}" class="gtrk"/><path d="${arc}" class="garc ${{ normal: 'good', warn: 'warn', critical: 'crit' }[level] || ''}" pathLength="100" stroke-dasharray="${(f * 100).toFixed(1)} 100"/>
    <text x="${cx - r}" y="${cy + 20}" class="glbl" text-anchor="middle">0</text><text x="${cx + r}" y="${cy + 20}" class="glbl" text-anchor="middle">${total ? fmtN(total) + ' GB' : ''}</text>`);
  put('ovMem', used != null ? `${fmt1(used)}<small> of ${fmt1(total)} GB</small>` : '–');
  put('ovMemSub', press != null ? `Pressure ${fmtN(press)}% · ${MEM_WORDS[level] || ''}` : '');
  const list = PARTS.filter(x => m[x[0]] != null);
  put('ovParts', list.length ? `<div class="split" role="img" aria-label="Memory split">${list.filter(x => m[x[0]] / m.total > .004).map(([k, nm, c]) => `<i class="${c}" style="flex:${m[k]}" title="${nm}: ${fmt1(m[k])} GB"></i>`).join('')}</div>
    <div class="ov-legend">${list.map(([k, nm, c]) => `<span><i class="sw box ${c}"></i>${nm} <b>${fmt1(m[k])}</b></span>`).join('')}</div>` : '');
}

/* when was it slow: processor, memory and heat over the chosen range, each block shows its worst moment */
let ovCells = {}, ovB = 0;
function drawOvLanes(){
  const ms = RANGES[ui.range], x1 = Date.now(), x0 = x1 - ms, wide = $('ovLanes').clientWidth > 560, N = ui.range === '6h' ? (wide ? 72 : 36) : ui.range === '7d' ? 84 : wide ? 96 : 48, B = ms / N, list = checks(ms), time = {};
  ovCells = {}; ovB = B;
  const rows = ['cpu', 'mem', 'heat'].map(k => {
    const T = TRACK[k], cells = Array.from({ length: N }, (_, i) => ({ t0: x0 + i * B, r: null })), t = time[k] = [0, 0, 0];
    list.forEach(r => { const lv = T.lv(r.sys), c = cells[Math.min(N - 1, Math.floor((r.t - x0) / B))]; if (lv == null) return; t[lv] += r.span || 120; if (!c.r || worse(T, c.r, r) > 0) c.r = r; });
    ovCells[k] = cells; const bad = t[1] + t[2];
    return `<div class="ln"><button class="ln-n" ${goTo(k, T.at)}>${T.name}</button><div class="strip lane" data-ovlane="${k}">${cells.map((c, i) => `<i class="sb ${c.r ? SEV[T.lv(c.r.sys)] : napIn(c.t0, c.t0 + B) ? 'sleep' : ''}" data-i="${i}"></i>`).join('')}</div><span class="ln-t">${bad ? `<b>${fmtDur(bad)}</b> ${T.few}` : t[0] ? 'all fine' : 'no data'}</span></div>`;
  }).join('');
  put('ovLanes', `<div class="lanes">${rows}<span class="ln-x"></span><div class="strip-axis">${(wide ? [0, .25, .5, .75] : [0, .5]).map(f => `<span>${fmtTick(new Date(x0 + ms * f), ms)}</span>`).join('')}<span>now</span></div><span class="ln-x"></span></div>
    <div class="legend mt"><span><i class="sw box st-good"></i>Fine</span><span><i class="sw box st-warn"></i>Busy, tight or warm</span><span><i class="sw box st-crit"></i>Over your limit, nearly full or hot</span><span><i class="sw box st-sleep"></i>Asleep or off</span></div>`);
  put('ovPerfD', `The last ${RANGE_NAME[ui.range]}. Each block is ${B >= 3600e3 ? Math.round(B / 3600e3) + ' hours' : Math.round(B / 60e3) + ' minutes'} and shows its worst moment. Click one to look at that time.`);
  const pk = list.reduce((a, r) => !a || (r.sys.cpuMax ?? r.sys.cpuAvg) > (a.sys.cpuMax ?? a.sys.cpuAvg) ? r : a, null), warm = list.filter(r => r.sys.chipC != null).reduce((a, r) => !a || r.sys.chipC > a.sys.chipC ? r : a, null);
  const memWho = {}; list.filter(r => strained(r.sys)).forEach(r => { const w = topOf(r.sys.topRam); if (w) memWho[w[0]] = (memWho[w[0]] || 0) + 1; });
  const st = (l, v, u, sub) => `<div class="tl-stat"><div class="l">${l}</div><div class="v">${v}<small>${u ? ' ' + u : ''}</small></div><div class="l ov-sub">${sub}</div></div>`, mw = topOf(memWho), pw = pk && topOf(pk.sys.topCpu);
  const strain = time.mem[1] + time.mem[2], slowed = time.heat[2];
  put('ovStats', !list.length ? '' : st('Processor peak', fmtN(pk.sys.cpuMax ?? pk.sys.cpuAvg), '%', `${fmtTime(pk.t)}${pw ? ', ' + esc(NPAppName(pw[0])) : ''}`) +
    st('Memory under strain', strain ? fmtDur(strain) : 'Never', '', mw ? 'mostly ' + esc(NPAppName(mw[0])) : 'had room') +
    st('Hottest chip', warm ? fmtN(warm.sys.chipC) : '–', warm ? '°C' : '', warm ? fmtTime(warm.t) : 'not shared') +
    st('Slowed by heat', slowed ? fmtDur(slowed) : 'Never', '', slowed ? 'macOS cooled it down' : 'full speed'));
}

/* the internet in one card */
function drawOvNet(sc){
  drawStrip(); drawGauge(false);
  const rs = inRange(recs), isp = sc.outs.filter(o => !o.router).length, lan = sc.outs.filter(o => o.router).length, pa = mean(rs.map(r => r.ping.netAvg).filter(v => v != null));
  put('ovDrops', String(sc.drops));
  const ms = (l, v, u) => `<div><span>${l}</span><b>${v}<small>${u}</small></b></div>`;
  put('ovNetStats', !rs.length ? '' : ms('Ping', fmtN(pa), ' ms') + ms('Jitter', fmt1(sc.jit ?? 0), ' ms') + ms('Loss', fmt1(sc.loss ?? 0), '%') + ms('Lag spikes', fmtN(sc.spikes ?? 0), ''));
  put('ovNetSum', !rs.length ? 'Waiting for the first checks.' : (sc.drops ? `${sc.drops} drop${sc.drops > 1 ? 's' : ''} in the last ${RANGE_NAME[ui.range]}, ${lan >= isp ? (isp ? 'mostly' : 'all') + ' on the link to the router' : (lan ? 'mostly' : 'all') + ' at the internet provider'}.` : `No drops in the last ${RANGE_NAME[ui.range]}.`) +
    (sc.loss > 2 || pa > 120 || sc.jit > 30 ? ' Calls and remote sessions will stutter.' : sc.loss > .5 || pa > 80 || sc.jit > 15 ? ' Mostly fine, with some laggy moments.' : ' Good for calls and remote work.'));
}

/* insights: the Mac first, the internet in one line */
function ovInsights(sc, rs, rn){
  const order = { crit: 0, warn: 1, good: 2, info: 3 }, isp = sc.outs.filter(o => !o.router).length, lan = sc.outs.filter(o => o.router).length;
  const out = (sc.pc != null ? macInsights(sc, rs, rn) : [['info', 'Collecting data. The first figures appear within a few minutes.']]).filter(i => !/^<b>(VPN|Drops and load):/.test(i[1])).sort((a, b) => order[a[0]] - order[b[0]]).slice(0, 3);
  if (rs.length) out.push([sc.drops > 5 ? 'crit' : sc.drops || (sc.speed != null && sc.best < S.plan * .5) ? 'warn' : 'good',
    `<b>Internet:</b> ${sc.drops ? `${sc.drops} drop${sc.drops > 1 ? 's' : ''} in the last ${rn}, ${lan >= isp ? 'on the link to the router' : 'at the provider'}` : `no drops in the last ${rn}`}${sc.speed != null ? `, speed up to ${fmt1(sc.best)} of ${S.plan} Mbps` : ''}.`]);
  return out;
}

/* what happened: busy spells, tight memory, heat, disk and battery, and the internet drops as one line */
function drawOvFeed(sc){
  const list = happened(RANGES[ui.range]).filter(e => e.k !== 'sleep' || e.title === 'Restarted'), today = new Date(); today.setHours(0, 0, 0, 0);
  if (sc.drops && sc.outs.length) { const t = Math.max(...sc.outs.map(o => +o.t)), lan = sc.outs.filter(o => o.router).length >= sc.outs.length / 2;
    list.push({ k: 'net', sev: 'warn', t0: t, title: `Internet dropped ${sc.drops} time${sc.drops > 1 ? 's' : ''}`, sub: `The last one ${ago(t)}, ${lan ? 'on the link to the router' : 'at the internet provider'}` }); }
  const show = list.sort((a, b) => b.t0 - a.t0).slice(0, 6);
  put('feed', show.length ? show.map(e => `<li class="${e.sev}"><button class="ev" data-ovgo="${e.k === 'net' ? 'internet' : e.view}" data-at="${e.at || ''}"${e.k === 'net' ? '' : ` data-zoom="${Math.round(e.t0)},${Math.round(e.t1)}"`}><span class="ico"></span><span class="feed-main"><span class="feed-title">${esc(e.title)}</span><span class="feed-sub">${esc(e.sub)}</span></span><span class="feed-time">${e.t0 >= today ? '' : new Date(e.t0).toLocaleDateString([], { weekday: 'short' }) + ' '}${fmtTime(new Date(e.t0))}</span></button></li>`).join('')
    : '<li class="good"><span class="ico"></span><span class="feed-main"><span class="feed-title">Nothing to report</span><span class="feed-sub">Busy spells, tight memory, heat, sudden changes in free space and low battery show up here.</span></span></li>');
}

/* the busiest apps right now, by processor or by memory */
function drawOvApps(){
  const k = ui.ovApps === 'mem' ? 'mem' : 'cpu', s = (lastRec && lastRec.sys) || {}, f = k === 'cpu' ? v => fmt1(v) + '%' : gb;
  document.querySelectorAll('#ovAppSeg button').forEach(b => b.setAttribute('aria-pressed', b.dataset.k === k));
  const rows = (G.apps.length ? G.apps.map(a => [a.n, a[k]]) : Object.entries((k === 'cpu' ? s.topCpu : s.topRam) || {})).filter(r => r[1] > 0).sort((a, b) => b[1] - a[1]).slice(0, 6), max = rows.length ? rows[0][1] : 1;
  put('busy', rows.length ? rows.map(([a, v]) => `<button class="mr" data-app="${esc(a)}" title="${esc(a)}"><span class="mr-n">${esc(NPAppName(a))}</span><span class="app-bar"><span style="width:${Math.max(1, v / max * 100).toFixed(1)}%"></span></span><span class="mr-v">${f(v)}</span></button>`).join('') +
    `<p class="muted small mt">${G.apps.length ? `Right now, ${k === 'cpu' ? 'share of the whole processor' : 'memory each app holds'}.` : 'From the last check.'} Click an app for its history.</p>` : '<p class="muted">Waiting for data…</p>');
}

renderOverview = sc => {
  const rs = inRange(recs), rn = RANGE_NAME[ui.range];
  drawOvHealth(rs, rn); renderKpis(); drawOvLive(); drawOvLanes(); drawOvNet(sc); renderInsights(ovInsights(sc, rs, rn)); drawOvFeed(sc); drawOvApps(); drawSpark();
  firstPaint = false;
};
async function glance(){
  if (ui.tab !== 'overview' || document.hidden) return;
  try {
    const last = G.pts[G.pts.length - 1], r = await fetch('/api/mac/glance?since=' + (last ? +last.t - 60e3 : 0), { cache: 'no-store' }); if (!r.ok) throw 0;
    const j = await r.json(), fresh = (j.hour || []).map(p => ({ t: new Date(p.t), cpu: p.u == null ? null : Math.round((p.u + (p.s || 0)) * 10) / 10, press: p.press, ml: p.ml, swap: p.swap, gpu: p.gpu, tchip: p.tchip, h: p.h, top: p.a })), cut = fresh.length ? +fresh[0].t : Infinity;
    G.pts = G.pts.filter(p => +p.t < cut && p.t > Date.now() - 3700e3).concat(fresh); G.st = j; G.apps = j.apps || []; G.ok = true;
  } catch (e) { G.ok = false; }
  if (ui.tab === 'overview' && D) { drawOvLive(); drawOvApps(); }
}
setInterval(glance, 15000);
document.addEventListener('np-tab', e => { if (e.detail === 'overview') glance(); });
document.addEventListener('visibilitychange', glance);

/* ---------- Data page: macOS hides network names from background tools, so you can name them yourself ---------- */
$('dNets').insertAdjacentHTML('afterend', '<button class="linkbtn mt" id="dRename">Rename a network</button>');
$('dRename').onclick = async () => {
  const names = [...$('dNet').options].map(o => o.value).filter(Boolean), old = $('dNet').value || (names.length === 1 ? names[0] : '');
  if (!old) { toast(names.length ? 'Click the network you want to rename first.' : 'There is no network to rename yet.'); return; }
  const name = (prompt(`New name for "${old}":`, old) || '').trim().slice(0, 40); if (!name || name === old) return;
  try { const j = await api('/api/networks/name', { old, new: name }); toast(j.ok ? 'Saved.' : 'That network was not found.'); document.dispatchEvent(new CustomEvent('np-tab', { detail: 'data' })); } catch (err) { toast('Could not save: ' + err.message); }
};

/* ---------- Devices page: maker names and online history ---------- */
const hrs = v => v == null ? '–' : v < 1 ? Math.round(v * 60) + ' min' : fmt1(v) + ' h';
const HOUR_WORD = { 1: 'online', 0: 'not there', '-': 'no scan (Mac asleep or away)' };
const baseDevices = renderDevices;
renderDevices = () => {
  baseDevices();
  const list = (devData && devData.devices) || [];
  document.querySelectorAll('#devList .dev').forEach(row => {
    const b = row.querySelector('[data-rename]'), d = b && list.find(x => x.mac === b.dataset.rename);
    if (!d) return;
    const name = row.querySelector('.dev-name'), sub = row.querySelector('.dev-sub'), seen = row.querySelector('.dev-seen');
    if (d.maker) {
      if (!d.label && name && name.firstChild && name.firstChild.nodeType === 3 && name.firstChild.textContent === 'Unknown device') name.firstChild.textContent = `${d.maker} device`;
      if (sub) sub.textContent = `${d.maker} · ${sub.textContent}`;
    }
    const h = d.history;
    if (h && seen) {
      const t0 = Date.now() - 23 * 3600e3, cells = [...h.hours].map((c, i) => {
        const at = new Date(t0 + i * 3600e3); at.setMinutes(0, 0, 0);
        return `<i class="dh${c === '1' ? ' on' : c === '0' ? ' off' : ''}" title="${fmtTime(at)}: ${HOUR_WORD[c]}"></i>`; }).join('');
      seen.insertAdjacentHTML('beforeend', `<div class="dev-hist" aria-label="Last 24 hours, hour by hour">${cells}</div>
        <div class="dev-on">${h.scans < 2 ? 'Online history starts with this scan' : `Online ${hrs(h.today)} today · ${hrs(h.week)} in 7 days`}</div>`);
    }
  });
  const since = list.map(d => d.history && d.history.since).filter(Boolean).sort()[0];
  if (since && Date.now() - toDate(since) < 7 * 864e5) $('devDesc').textContent += ` Online history counts from ${fmtFull(toDate(since))}.`;
};

/* ---------- after an update, show the new version without a manual reload ---------- */
if ('serviceWorker' in navigator && navigator.serviceWorker.controller) { let once = false; navigator.serviceWorker.addEventListener('controllerchange', () => { if (!once) { once = true; location.reload(); } }); }
})();
