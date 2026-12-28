'use strict';
/* NetPulse - Tools page: quick fixes and deep dives. The list comes from the local service (/api/actions),
   which only ever runs the ids it knows. Each one runs in the background; this page follows it until it is done. */
(() => {
let list = [], cur = null;
const dlg = $('fixDlg');
const GROUP = { Internet: 'When the internet is slow, stuck or dropping.', Windows: 'Everyday repairs that usually need commands.', Mac: 'Everyday repairs that usually need commands.', 'Deep dives': 'Read only: they look, explain, and change nothing.' };
async function load(){ try { const j = await (await fetch('/api/actions', { cache: 'no-store' })).json(); list = [].concat(j.actions || []); } catch (e) { list = []; } render(); }
function render(){
  const q = $('fixSearch').value.trim().toLowerCase(), hit = list.filter(a => !q || (a.title + ' ' + a.desc + ' ' + a.group).toLowerCase().includes(q)), groups = [...new Set(hit.map(a => a.group))];
  $('fixGrid').innerHTML = !list.length ? '<p class="muted">The NetPulse service is not answering. Try again in a moment.</p>' : !hit.length ? '<p class="muted">Nothing matches that. Try "sound", "slow" or "Teams".</p>' : groups.map(g => `<div class="fxg"><h3>${esc(g)}</h3><span class="muted small">${GROUP[g] || ''}</span></div><div class="fxgrid">` +
    hit.filter(a => a.group === g).map(a => `<div class="fx"><div class="fx-t">${esc(a.title)}${a.on ? '<span class="badge on">On</span>' : ''}${a.admin ? '<span class="badge adm" title="Asks for permission first">Admin</span>' : ''}</div><div class="fx-d">${esc(a.desc)}</div><button class="btn" data-run="${esc(a.on ? a.undo : a.id)}" data-from="${esc(a.id)}">${a.on ? 'Turn off' : esc(a.button)}</button></div>`).join('') + '</div>').join('');
}
const rowHtml = r => `<li class="${esc(r.sev || 'info')}"><span class="ico"></span><div class="c-main"><div class="c-name">${esc(r.app ? NPAppName(r.label) : r.label)}</div>${r.detail ? `<div class="c-detail">${esc(r.detail)}</div>` : ''}${r.share != null ? `<div class="app-bar fx-bar"><span style="width:${Math.max(1, Math.min(100, r.share))}%"></span></div>` : ''}</div><b class="fx-v">${esc(r.value)}</b></li>`;
function show(title, body, next){ $('fixTitle').textContent = title; $('fixBody').innerHTML = body; $('fixNext').hidden = !next; if (next) { $('fixNext').textContent = next.label; $('fixNext').dataset.run = next.id; } if (!dlg.open) dlg.showModal(); }
async function run(id, from){
  const a = list.find(x => x.id === id) || list.find(x => x.id === from) || { title: 'Working', admin: false };
  if (a.confirm && a.id === id && !confirm(a.confirm)) return;
  const me = cur = {}, t0 = Date.now(), long = id === 'sysrepair';
  const wait = () => show(a.title, `<div class="fx-wait"><span class="spinner big"></span><div><b>${long ? 'Repairing in the background' : 'Working on it'}</b><div class="muted small">${a.admin ? (PLATFORM === 'mac' ? 'Your Mac asks for your password. ' : 'If Windows asks for permission, click Yes (look for a flashing shield in the taskbar). ') : ''}${long ? 'You can close this and carry on; you get a message when it is done.' : `${Math.round((Date.now() - t0) / 1000)} seconds`}</div></div></div>`);
  wait(); let r = null, fails = 0;
  try {
    const { job } = await api('/api/action', { id });
    while (!r) {
      await new Promise(z => setTimeout(z, Date.now() - t0 < 8000 ? 700 : 2000));
      try { const j = await (await fetch('/api/job?id=' + job, { cache: 'no-store' })).json(); fails = 0; if (j.state !== 'running') r = j; } catch (e) { if (++fails > 20) throw new Error('the NetPulse service stopped answering'); }
      if (!r && cur === me && dlg.open) wait();
      if (Date.now() - t0 > 45 * 60e3) throw new Error('it took too long');
    }
  } catch (e) { r = { ok: false, message: 'Could not finish: ' + e.message }; }
  if (cur === me && (dlg.open || !long)) show(r.title || a.title, `<div class="check-sum ${r.ok ? 'good' : 'warn'}"><span class="ico" style="width:14px;height:14px"></span><div>${esc(r.message)}</div></div>${[].concat(r.rows || []).length ? `<ul class="checks">${[].concat(r.rows).map(rowHtml).join('')}</ul>` : ''}`, r.next);
  else toast(`${a.title}: ${r.message}`);
  load();
}
document.addEventListener('click', e => { const b = e.target.closest('[data-run],[data-fix]'); if (b) run(b.dataset.run || b.dataset.fix, b.dataset.from); });
$('fixSearch').oninput = render;
document.addEventListener('np-tab', e => { if (e.detail === 'tools') load(); });
if (ui.tab === 'tools' || MAC) load();
})();
