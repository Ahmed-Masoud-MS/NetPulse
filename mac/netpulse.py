#!/usr/bin/env python3
"""NetPulse for macOS - background monitor + local service for the NetPulse app (same app as on Windows).

  python3 netpulse.py loop                measures around the clock (launchd keeps it running)
  python3 netpulse.py monitor [seconds]   one measurement, then stops
  python3 netpulse.py serve               the app at http://localhost:8686 (this Mac only; launchd keeps it running)
  python3 netpulse.py check               the health check, as text
  python3 netpulse.py selftest            tries every reading once and says which ones this Mac answers
  python3 netpulse.py sensors once        the temperatures this Mac shares, as JSON

Uses only the Python standard library and tools built into macOS (ping, netstat, top, nettop, ioreg, pmset, ...).
Measurements stay on this Mac in ~/Library/Application Support/NetPulse and are never synced.
"""
import ctypes
import datetime
import gzip
import json
import os
import plistlib
import random
import re
import select
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import closing
from email.utils import formatdate, parsedate_to_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

VERSION = '2.3.2'
APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_DIR = os.path.join(APP_DIR, 'web')
HOME = os.path.expanduser('~')
DATA_DIR = os.path.join(HOME, 'Library/Application Support/NetPulse')
NOTIFIERS = [os.path.join(HOME, 'Applications/NetPulse.app'), os.path.join(DATA_DIR, 'NetPulse.app')]      # built by install.sh; alerts appear under its name
PORT = 8686
WINDOW = 100                                                     # seconds watched in every check
os.makedirs(DATA_DIR, exist_ok=True)

STATIC = {'index.html': 'text/html; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8', 'app.css': 'text/css; charset=utf-8',
          'sw.js': 'text/javascript; charset=utf-8', 'manifest.webmanifest': 'application/manifest+json', 'icon.svg': 'image/svg+xml',
          'icon-192.png': 'image/png', 'icon-512.png': 'image/png', 'icon-maskable-512.png': 'image/png', 'favicon.ico': 'image/x-icon',
          'data.js': 'text/javascript; charset=utf-8', 'tools.js': 'text/javascript; charset=utf-8',
          'mac.js': 'text/javascript; charset=utf-8', 'mac.css': 'text/css; charset=utf-8',       # Mac only: the Windows service never serves these
          'usage.json': 'application/json; charset=utf-8'}
ENV = dict(os.environ, LC_ALL='en_US.UTF-8', LANG='en_US.UTF-8')   # decimal points and full app names in any language


# ---------------------------------------------------------------- helpers
def dpath(name):
    return os.path.join(DATA_DIR, name)


def now():
    return datetime.datetime.now()


def ts(d=None):
    return (d or now()).strftime('%Y-%m-%d %H:%M:%S')


def run_full(cmd, timeout=20, quiet_input=False):
    """(exit code, output, errors). Exit code None = it did not start or ran out of time; what it printed so far is kept.
    quiet_input: an open pipe that never sends anything, instead of /dev/null. nettop reads its input for key presses
    and, given /dev/null, never waits: it then keeps a whole processor core busy for the full watch."""
    def text(b):
        return b.decode('utf-8', 'replace') if isinstance(b, bytes) else (b or '')
    r = w = None
    try:
        if quiet_input:
            r, w = os.pipe()
        p = subprocess.run(cmd, stdin=r if quiet_input else subprocess.DEVNULL, capture_output=True, timeout=timeout, env=ENV)
        return p.returncode, text(p.stdout), text(p.stderr)
    except subprocess.TimeoutExpired as e:
        return None, text(e.stdout), text(e.stderr)
    except OSError:
        return None, '', ''
    finally:
        for fd in (r, w):
            if fd is not None:
                os.close(fd)


def run(cmd, timeout=20, quiet_input=False):
    return run_full(cmd, timeout, quiet_input)[1]


def jxa(script, timeout=15):
    """Runs a line of JavaScript for Automation: the built-in way to ask Apple's own frameworks."""
    return run(['osascript', '-l', 'JavaScript', '-e', script], timeout).strip()


def sysctl(name):
    return run(['sysctl', '-n', name]).strip()


def sysctls(*names):
    """Several values in one go: {name: text}, in the words the sysctl command uses. Names this macOS does not know are left out.
    Numbers and swap come straight from the kernel; only the rest starts the sysctl command."""
    out = {n: v for n, v in ((n, kernel_sysctl(n)) for n in names) if v is not None}
    rest = [n for n in names if n not in out]
    for line in (run(['sysctl', *rest]) if rest else '').splitlines():
        name, sep, value = line.partition(': ')
        if sep:
            out[name] = value.strip()
    return out


def load_json(name, default):
    try:
        with open(dpath(name)) as f:
            return json.load(f)
    except Exception:
        return default


def save_json(name, obj):
    tmp = dpath(f'{name}.{os.getpid()}.{threading.get_ident()}.tmp')
    with open(tmp, 'w') as f:
        json.dump(obj, f, separators=(',', ':'))
    os.replace(tmp, dpath(name))


def append_line(name, line):
    with open(dpath(name), 'a') as f:
        f.write(line + '\n')


def rotate(name, limit):
    if os.path.exists(dpath(name)) and os.path.getsize(dpath(name)) > limit:
        os.replace(dpath(name), dpath(name + '.old'))


def log_error(where, text=None):
    try:
        rotate('errors.log', 2 ** 20)
        append_line('errors.log', f'{ts()}  {where}: {text or traceback.format_exc().strip()}')
    except OSError:
        pass


def r1(v):
    return None if v is None else round(float(v), 1)


def mean(xs):
    return sum(xs) / len(xs) if xs else None


def first_number(pattern, text):
    m = re.search(pattern, text)
    return float(m.group(1)) if m else None


def size_text(b):
    return f'{b / 1e9:.1f} GB' if b >= 1e9 else f'{b / 1e6:.0f} MB' if b >= 1e6 else f'{b / 1e3:.0f} KB'


def plural(n, word):
    return f'{n:,} {word}' + ('' if n == 1 else 's')


_notify_lock = threading.Lock()


def notify(title, body):
    """macOS notification. Shown by NetPulse.app when it is installed (a click opens NetPulse), otherwise by Script Editor."""
    title, body = ' '.join(title.split()), ' '.join(body.split())
    # a web app saved from Safari can have the same name, so look for the script only our own app contains
    app = next((a for a in NOTIFIERS if os.path.exists(os.path.join(a, 'Contents/Resources/Scripts/main.scpt'))), None)
    if app:
        f = dpath('notify.txt')
        with _notify_lock:
            try:
                with open(f, 'w') as fh:
                    fh.write(f'NetPulse: {title}\n{body}\n')
                if run_full(['open', '-g', app])[0] == 0:
                    for _ in range(40):
                        time.sleep(0.25)
                        if not os.path.exists(f):              # the app picked it up
                            time.sleep(2)                      # let it close, so the next alert starts it again
                            return True
                os.remove(f)
            except OSError:
                pass

    def q(s):
        return s.replace('\\', '\\\\').replace('"', '\\"')
    return run_full(['osascript', '-e', f'display notification "{q(body)}" with title "NetPulse: {q(title)}"'])[0] == 0


def admin_shell(cmd):
    """Runs a shell command as administrator (macOS asks for the password). True/False, None if cancelled."""
    esc = cmd.replace('\\', '\\\\').replace('"', '\\"')
    p = subprocess.run(['osascript', '-e', f'do shell script "{esc}" with administrator privileges'], capture_output=True, text=True)
    if p.returncode == 0:
        return True
    return None if '-128' in p.stderr or 'canceled' in p.stderr.lower() else False


# ---------------------------------------------------------------- settings (Data page)
CONFIG_SPEC = {  # key: (default, allowed values or (min, max) or None)
    'interval': (2, [2, 4, 10, 20, 30]), 'speedEvery': (120, [0, 30, 60, 120, 360, 1440]), 'scanEvery': (30, [0, 15, 30, 60, 360]),
    'usageEvery': (15, [5, 15, 30, 60]), 'keepMonths': (12, [2, 3, 6, 12, 24]), 'capGB': (0, (0, 100000)), 'cycleDay': (1, (1, 28)),
    'capAlert': (80, [0, 50, 70, 80, 90]), 'cableVia': ('router', ['router', 'extender']), 'pausedUntil': ('', None),
    # limits of the This Mac page, also used by the alerts. 0 = off. Minutes for limMem, limCpuMin and limApp; limHeat 1 = when macOS slows the Mac down;
    # limDisk 1 = nearly full, otherwise GB free
    'limCpu': (90, [0, 50, 60, 70, 80, 90]), 'limCpuMin': (4, [2, 4, 10, 20, 30]), 'limMem': (12, [0, 4, 12, 30]), 'limHeat': (1, [0, 1, 80, 85, 90, 95]),
    'limDisk': (1, [0, 1, 20, 50, 100]), 'limBat': (0, [0, 10, 20, 30, 40]), 'limApp': (20, [0, 10, 20, 60])}


def get_config():
    cfg = {k: v[0] for k, v in CONFIG_SPEC.items()}
    saved = load_json('config.json', {})
    cfg.update({k: saved[k] for k in cfg if k in saved})
    return cfg


def set_config(new):
    """Accepts only known settings with allowed values. Returns (settings, None) or (None, error)."""
    cfg = get_config()
    if not isinstance(new, dict):
        return None, 'bad request'
    for k, v in new.items():
        if k not in CONFIG_SPEC:
            return None, f'unknown setting: {k}'
        allow = CONFIG_SPEC[k][1]
        if k == 'pausedUntil':
            if v not in ('', 'forever') and not re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d', str(v)):
                return None, 'bad pause time'
        elif isinstance(allow, tuple):
            if not isinstance(v, int) or isinstance(v, bool) or not allow[0] <= v <= allow[1]:
                return None, f'value out of range for {k}'
        elif v not in allow or isinstance(v, bool):
            return None, f'value not allowed for {k}'
        cfg[k] = v
    save_json('config.json', cfg)
    return cfg, None


def followed():
    """Apps you follow: stored at every check, even when they are quiet."""
    return [a for a in load_json('follow.json', []) if isinstance(a, str)][:8]


def follow(app, on):
    """Returns (list, None) or (None, error)."""
    names = [a for a in followed() if a != app]
    if on:
        if not app or len(app) > 80 or not app.isprintable():
            return None, 'bad request'
        if len(names) >= 8:
            return None, 'You already follow 8 apps. Stop following one first.'
        names.append(app)
    save_json('follow.json', names)
    return names, None


def is_paused(cfg):
    p = cfg['pausedUntil']
    if p == 'forever':
        return True
    try:
        return bool(p) and datetime.datetime.fromisoformat(p) > now()
    except ValueError:
        return False


# ---------------------------------------------------------------- history.db (SQLite): everything kept longer than a week
SCHEMA = (
    'CREATE TABLE IF NOT EXISTS usage(hour TEXT, net TEXT, rx REAL, tx REAL, PRIMARY KEY(hour, net)) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS app_hour(hour TEXT, app TEXT, net TEXT, rx REAL, tx REAL, PRIMARY KEY(hour, app, net)) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS app_day(day TEXT, app TEXT, net TEXT, rx REAL, tx REAL, PRIMARY KEY(day, app, net)) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS app_use(day TEXT, app TEXT, cpu REAL, energy REAL, mem REAL, PRIMARY KEY(day, app)) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS metric(hour TEXT, key TEXT, n INTEGER, total REAL, lo REAL, hi REAL, PRIMARY KEY(hour, key)) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS asleep(start TEXT PRIMARY KEY, stop TEXT, kind TEXT, pct0 INTEGER, pct1 INTEGER) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS nets(id TEXT PRIMARY KEY, name TEXT, kind TEXT, first TEXT) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS dev_scan(t TEXT PRIMARY KEY, subnet TEXT) WITHOUT ROWID',                # every device scan
    'CREATE TABLE IF NOT EXISTS dev_seen(mac TEXT, t TEXT, PRIMARY KEY(mac, t)) WITHOUT ROWID')          # who answered in it


def db():
    con = sqlite3.connect(dpath('history.db'), timeout=30)
    con.execute('PRAGMA journal_mode=WAL')
    con.execute('PRAGMA synchronous=NORMAL')
    return con


def init_db():
    """Creates the tables and, the first time, brings in what earlier versions had stored. The old files are left alone."""
    with closing(db()) as con, con:
        con.execute('BEGIN IMMEDIATE')
        for s in SCHEMA:
            con.execute(s)
        if con.execute('PRAGMA user_version').fetchone()[0] >= 1:
            return
        for key, v in load_json('usage-history.json', {}).items():
            hour, name, kind = key.split('\t')
            nid = f'old:{kind}:{name}'
            con.execute('INSERT OR IGNORE INTO nets VALUES(?,?,?,?)', (nid, name, kind, hour + ':00:00'))
            con.execute('INSERT OR REPLACE INTO usage VALUES(?,?,?,?)', (hour, nid, v[0], v[1]))
        for line in read_records('0'):
            try:
                add_metrics(con, json.loads(line))
            except (ValueError, KeyError, TypeError):
                pass
        con.execute('PRAGMA user_version = 1')


def add_metrics(con, rec):
    """One value per metric and check, summed up per hour: this is what the 7 day, 30 day and 1 year charts read."""
    s, p, w = rec.get('sys') or {}, rec.get('ping') or {}, rec.get('wifi') or {}
    old = rec.get('v', 3) < 4                                      # earlier versions stored memory pressure as "memory used"
    values = {'cpu': s.get('cpuAvg'), 'cpuMax': s.get('cpuMax'), 'ram': None if old else s.get('ramPct'),
              'press': s.get('ramPct') if old else s.get('memPressure'), 'swap': s.get('swapGB'), 'bat': (s.get('battery') or {}).get('pct'),
              'watts': s.get('watts'), 'btemp': s.get('batTempC'), 'gpu': s.get('gpuLoad'), 'disk': s.get('diskFreeGB'), 'io': s.get('diskMBs'),
              'therm': s.get('thermalLevel'), 'tchip': s.get('chipC'), 'tgpu': s.get('gpuC'), 'tssd': s.get('ssdC'), 'ior': s.get('diskRead'), 'iow': s.get('diskWrite'),
              'ping': p.get('netAvg'), 'loss': p.get('netLoss'), 'wifi': w.get('sigAvg', w.get('signal'))}
    for key, v in values.items():
        if v is not None:
            con.execute('INSERT INTO metric VALUES(?,?,1,?,?,?) ON CONFLICT(hour, key) DO UPDATE SET n = n + 1, total = total + excluded.total, '
                        'lo = MIN(lo, excluded.lo), hi = MAX(hi, excluded.hi)', (rec['t'][:13], key, v, v, v))


def add_bytes(con, table, when, app, net, rx, tx):
    cols, vals = ('hour, net', (when, net)) if table == 'usage' else (('hour' if table == 'app_hour' else 'day') + ', app, net', (when, app, net))
    marks = ','.join('?' * (len(vals) + 2))
    con.execute(f'INSERT INTO {table} VALUES({marks}) ON CONFLICT({cols}) DO UPDATE SET rx = rx + excluded.rx, tx = tx + excluded.tx',
                vals + (round(rx, 3), round(tx, 3)))


def prune(con, cfg):
    cut = (now() - datetime.timedelta(days=31 * cfg['keepMonths'])).strftime('%Y-%m-%d')
    for table, col in (('usage', 'hour'), ('app_day', 'day'), ('app_use', 'day'), ('metric', 'hour'), ('asleep', 'start')):
        con.execute(f'DELETE FROM {table} WHERE {col} < ?', (cut,))
    con.execute('DELETE FROM app_hour WHERE hour < ?', ((now() - datetime.timedelta(days=9)).strftime('%Y-%m-%d'),))
    week5 = (now() - datetime.timedelta(days=35)).strftime('%Y-%m-%d')
    con.execute('DELETE FROM dev_scan WHERE t < ?', (week5,))
    con.execute('DELETE FROM dev_seen WHERE t < ?', (week5,))


# ---------------------------------------------------------------- data usage
def router_mac(gw):
    m = re.search(r' at ([0-9a-fA-F:]{11,17}) on ', run(['arp', '-n', gw])) if gw else None
    return '-'.join(x.zfill(2) for x in m.group(1).split(':')).upper() if m else None


def network_id(con, gw, kind, ssid):
    """Recognises a network by its router, because macOS hides Wi-Fi names from background tools. You can name it on the Data page."""
    if gw == '172.20.10.1':
        nid, base, kind = 'mobile:iphone', 'iPhone hotspot', 'mobile'
    else:
        mac = router_mac(gw)
        base = ssid or {'wifi': 'Wi-Fi', 'cable': 'Cable'}[kind]
        if mac:
            nid = f'{kind}:{mac}'
        else:                                                      # router did not answer: use the last network of this kind
            row = con.execute('SELECT id FROM nets WHERE kind = ? ORDER BY first DESC LIMIT 1', (kind,)).fetchone()
            nid = row[0] if row else f'old:{kind}:{base}'
    if not con.execute('SELECT 1 FROM nets WHERE id = ?', (nid,)).fetchone():
        taken = {r[0] for r in con.execute("SELECT name FROM nets WHERE id NOT LIKE 'old:%'")}
        name, n = base, 2
        while name in taken:
            name, n = f'{base} {n}', n + 1
        con.execute('INSERT INTO nets VALUES(?,?,?,?)', (nid, name, kind, ts()))
    return nid


def rename_network(old, new):
    with closing(db()) as con, con:
        return con.execute('UPDATE nets SET name = ? WHERE name = ?', (new, old)).rowcount > 0


def share_out(total, seen, watched):
    """Splits the measured total over the apps seen while watching. The seconds between two checks are shared out the same way;
    what cannot be traced to an app stays under (system)."""
    base = max(watched, sum(seen.values()))
    if total <= 0 or base <= 0:
        return {'(system)': max(0.0, total)}
    factor = min(1.6, total / base)
    out = {a: v * factor for a, v in seen.items() if v > 0}
    out['(system)'] = out.get('(system)', 0.0) + max(0.0, total - sum(out.values()))
    return out


def build_usage():
    """usage.json for the Data page."""
    with closing(db()) as con:
        names = {r[0]: (r[1], r[2]) for r in con.execute('SELECT id, name, kind FROM nets')}
        nets, net_ix, apps, app_ix = [], {}, [], {}

        def net(nid):
            name, kind = names.get(nid, ('Network', 'wifi'))
            if name not in net_ix:
                net_ix[name] = len(nets)
                nets.append({'name': name, 'type': kind})
            return net_ix[name]

        def app(name):
            if name not in app_ix:
                app_ix[name] = len(apps)
                apps.append(name)
            return app_ix[name]

        def collect(rows):
            merged = {}
            for *key, rx, tx in rows:
                key = (key[0],) + tuple(app(k) for k in key[1:-1]) + (net(key[-1]),)
                o = merged.get(key, (0.0, 0.0))
                merged[key] = (o[0] + rx, o[1] + tx)
            return [list(k) + [round(v[0], 2), round(v[1], 2)] for k, v in sorted(merged.items()) if v[0] + v[1] >= 0.01]
        week = (now() - datetime.timedelta(days=8)).strftime('%Y-%m-%d')
        out = {'syncedAt': now().strftime('%Y-%m-%dT%H:%M:%S'), 'source': 'mac', 'nets': nets, 'apps': apps,
               'hours': collect(con.execute('SELECT hour, net, rx, tx FROM usage')),
               'appDays': collect(con.execute('SELECT day, app, net, rx, tx FROM app_day')),
               'appHours': collect(con.execute('SELECT hour, app, net, rx, tx FROM app_hour WHERE hour >= ?', (week,)))}
    save_json('usage.json', out)


def check_allowance(con, cfg, alert):
    if not cfg['capGB'] or not cfg['capAlert']:
        return
    d = now()
    start = d.replace(day=cfg['cycleDay'], hour=0, minute=0, second=0, microsecond=0)
    if start > d:
        start = (start.replace(day=1) - datetime.timedelta(days=1)).replace(day=cfg['cycleDay'])
    tag = start.strftime('%Y-%m-%d')
    used = (con.execute('SELECT SUM(rx + tx) FROM usage WHERE hour >= ?', (tag,)).fetchone()[0] or 0) / 1000
    pct = used * 100 / cfg['capGB']
    level = 100 if pct >= 100 else cfg['capAlert'] if pct >= cfg['capAlert'] else 0
    if level:
        alert(f'cap_{tag}_{level}_{cfg["capGB"]}', 'Data allowance used up' if level == 100 else 'Data allowance running low',
              f'{used:.0f} GB of your {cfg["capGB"]} GB used since {start.strftime("%b %d")} ({pct:.0f}%).', 10 ** 6)


# ---------------------------------------------------------------- network facts
IPV4 = r'\d+\.\d+\.\d+\.\d+'


def wifi_device():
    out = run(['networksetup', '-listallhardwareports'])
    m = re.search(r'Hardware Port: (?:Wi-Fi|AirPort)\s*\nDevice: (\S+)', out)
    return m.group(1) if m else 'en0'


def service_for_device(dev):
    out = run(['networksetup', '-listnetworkserviceorder'])
    for m in re.finditer(r'\(\d+\)\s*(.+)\n\(Hardware Port: [^,]+, Device: (\S+)\)', out):
        if m.group(2) == dev:
            return m.group(1).strip()
    return 'Wi-Fi'


def net_context():
    """(router, network adapter, VPN on?). With a VPN on, this is the real adapter underneath it: that is what the data goes through."""
    out = run(['route', '-n', 'get', 'default'])
    m = re.search(rf'gateway:\s*({IPV4})', out)
    gw = m.group(1) if m else None
    m = re.search(r'interface:\s*(\S+)', out)
    iface = m.group(1) if m else None
    vpn = bool(iface and re.match(r'(utun|ipsec|ppp|tun|tap|gpd)', iface))
    if vpn:
        gw = iface = None
        for dev in re.findall(r'Device: (en\d+)\)', run(['networksetup', '-listnetworkserviceorder'])):
            if run(['ipconfig', 'getifaddr', dev]).strip():
                iface = dev
                break
    if iface and not gw:
        m = re.search(IPV4, run(['ipconfig', 'getoption', iface, 'router']))
        gw = m.group(0) if m else None
    return gw, iface, vpn


WIFI_JS = '''ObjC.import("CoreWLAN");
function n(v) { v = Number(v); return isNaN(v) ? null : v; }
var i = $.CWWiFiClient.sharedWiFiClient.interface, c = i.wlanChannel, on = !c.isNil(), s = i.ssid;
JSON.stringify({ rssi: n(i.rssiValue), noise: n(i.noiseMeasurement), rate: n(i.transmitRate), phy: n(i.activePHYMode),
  ch: on ? n(c.channelNumber) : null, band: on ? n(c.channelBand) : null, ssid: s.isNil() ? null : s.js });'''


def wifi_signal_pct(rssi):
    return None if rssi is None else max(0, min(100, 2 * (rssi + 100)))


def wifi_fast():
    """Wi-Fi reading from Apple's CoreWLAN: a fraction of a second."""
    try:
        w = json.loads(jxa(WIFI_JS))
    except ValueError:
        return None
    if not w.get('rssi') or not w.get('ch'):
        return None
    rssi, rate = int(w['rssi']), w.get('rate') or None
    return {'ssid': w.get('ssid') or None, 'bssid': None, 'band': {1: '2.4 GHz', 2: '5 GHz', 3: '6 GHz'}.get(w.get('band')), 'ch': int(w['ch']),
            'radio': {1: '802.11a', 2: '802.11b', 3: '802.11g', 4: '802.11n', 5: '802.11ac', 6: '802.11ax', 7: '802.11be'}.get(w.get('phy')),
            'rx': rate, 'tx': rate, 'rssi': rssi, 'noise': int(w['noise']) if w.get('noise') else None, 'signal': wifi_signal_pct(rssi)}


def airport_report():
    try:
        return json.loads(run(['system_profiler', 'SPAirPortDataType', '-json'], timeout=25))
    except ValueError:
        return {}


def channel_of(text):
    """'149 (5GHz, 80MHz)' -> (149, '5 GHz')"""
    m = re.match(r'(\d+)', str(text))
    ch = int(m.group(1)) if m else None
    band = '6 GHz' if '6GHz' in text else '5 GHz' if '5GHz' in text else '2.4 GHz' if '2GHz' in text else (('5 GHz' if ch > 14 else '2.4 GHz') if ch else None)
    return ch, band


def wifi_slow():
    """The same from system_profiler, for Macs where the fast way gives nothing. Takes several seconds."""
    for item in airport_report().get('SPAirPortDataType', []):
        for iface in item.get('spairport_airport_interfaces', []):
            cur = iface.get('spairport_current_network_information')
            if not cur:
                continue
            ch, band = channel_of(str(cur.get('spairport_network_channel', '')))
            m = re.search(r'(-?\d+)\s*dBm', str(cur.get('spairport_signal_noise', '')))
            rssi = int(m.group(1)) if m else None
            rate, name = cur.get('spairport_network_rate'), cur.get('_name') or ''
            return {'ssid': None if 'redacted' in name else name or None, 'bssid': None, 'band': band, 'ch': ch, 'radio': cur.get('spairport_network_phymode'),
                    'rx': float(rate) if rate else None, 'tx': float(rate) if rate else None, 'rssi': rssi, 'signal': wifi_signal_pct(rssi)}
    return None


def wifi_info():
    return wifi_fast() or wifi_slow()


def counters():
    """{adapter: (bytes in, bytes out)} since the Mac started, for Wi-Fi, cable and USB adapters."""
    out = {}
    for line in run(['netstat', '-ibn']).splitlines():
        parts = line.split()
        if len(parts) < 9 or not re.fullmatch(r'en\d+\*?', parts[0]) or not parts[2].startswith('<Link'):
            continue
        nums = [p for p in parts[3:] if p.isdigit()]               # packets, errors, BYTES, packets, errors, BYTES (the address column can be missing)
        if len(nums) >= 6:
            out[parts[0].rstrip('*')] = (float(nums[2]), float(nums[5]))
    return out


def grown(cur, old):
    """Bytes since the last reading. The counter starts again at 0 after a restart, and on some Macs at 4 GB."""
    if cur >= old:
        return cur - old
    return cur + 2 ** 32 - old if 3.5e9 < old < 2 ** 32 else cur


def dns_servers():
    out = run(['scutil', '--dns'])
    seen = []
    for m in re.finditer(r'nameserver\[\d+\]\s*:\s*(\S+)', out):
        if m.group(1) not in seen:
            seen.append(m.group(1))
    return seen


def measure_dns(server):
    """Fresh lookup of a made-up name (no cache can answer). Milliseconds or None."""
    out = run(['dig', f'@{server}', f'np{random.randint(0, 99999999)}.microsoft.com', '+tries=1', '+time=2'], timeout=5)
    m = re.search(r'Query time:\s*(\d+)\s*msec', out)
    return int(m.group(1)) if m else None


def ping_summary(target, count=10):
    out = run(['ping', '-c', str(count), '-i', '0.2', '-W', '1000', target], timeout=count + 5)
    loss = re.search(r'([\d.]+)% packet loss', out)
    rt = re.search(r'= ([\d.]+)/([\d.]+)/([\d.]+)/([\d.]+|nan) ms', out)   # with one reply macOS can print the spread as "nan"
    return {'loss': float(loss.group(1)) if loss else 100.0, 'avg': float(rt.group(2)) if rt else None,
            'max': float(rt.group(3)) if rt else None, 'jit': (0.0 if rt.group(4) == 'nan' else float(rt.group(4))) if rt else None}


def ping_internet(count=10):
    """8.8.8.8, and 1.1.1.1 before calling it down."""
    r = ping_summary('8.8.8.8', count)
    return r if r['avg'] is not None else ping_summary('1.1.1.1', count)


# Cloudflare refuses downloads above 10 MB, and the second server is held to the same size so a check stays small
SPEED_SERVERS = (('Cloudflare', ['https://speed.cloudflare.com/__down?bytes=10000000']),
                 ('Hetzner DE', ['-r', '0-9999999', 'https://fsn1-speed.hetzner.com/100MB.bin']))


def speed_check():
    """One short download (max 10 MB and 5 s). Returns ({down, server} or None, bytes downloaded)."""
    used = 0.0
    for name, args in SPEED_SERVERS:
        parts = run(['curl', '-s', '-o', '/dev/null', '--max-time', '5', '-w', '%{size_download} %{time_total} %{time_starttransfer} %{http_code}'] + args, timeout=10).split()
        if len(parts) < 4:
            continue
        size, secs = float(parts[0]), float(parts[1]) - float(parts[2])
        used += size
        if size > 500000:
            return {'down': round(size * 8 / (secs if secs > 0 else float(parts[1])) / 1e6, 1), 'server': name}, used
        log_error('speed check', f'{name} answered {parts[3]} after {size:.0f} bytes')
    return None, used


# ---------------------------------------------------------------- this Mac
MAC_NAMES = {
    'kernel_task': 'macOS core (kernel)', 'WindowServer': 'macOS display', 'launchd': 'macOS launcher', 'mDNSResponder': 'macOS website lookups (DNS)',
    'mds': 'Spotlight indexing', 'mds_stores': 'Spotlight indexing', 'mdworker': 'Spotlight indexing', 'mdworker_shared': 'Spotlight indexing', 'corespotlightd': 'Spotlight indexing', 'spotlightknowledged': 'Spotlight indexing', 'spotlightknowledged.updater': 'Spotlight indexing',
    'bird': 'iCloud Drive', 'cloudd': 'iCloud', 'fileproviderd': 'Cloud files (iCloud, OneDrive)', 'photoanalysisd': 'Photos analysis', 'photolibraryd': 'Photos library', 'mediaanalysisd': 'Photos analysis',
    'backupd': 'Time Machine', 'coreaudiod': 'macOS sound', 'bluetoothd': 'macOS Bluetooth', 'trustd': 'macOS security checks', 'syspolicyd': 'macOS security checks',
    'XProtectService': 'macOS virus check', 'XprotectService': 'macOS virus check', 'XProtect': 'macOS virus check', 'nsurlsessiond': 'macOS background downloads', 'softwareupdated': 'macOS updates',
    'apsd': 'macOS push notifications', 'rapportd': 'AirDrop and Handoff', 'sharingd': 'AirDrop and Handoff', 'com.apple.WebKit.WebContent': 'Web pages (Safari and other apps)',
    'com.apple.WebKit.Networking': 'Web pages (Safari and other apps)', 'com.apple.WebKit.GPU': 'Web pages (Safari and other apps)', 'Python': 'Python (incl. NetPulse)', 'python3': 'Python (incl. NetPulse)',
    'logd': 'macOS logs', 'powerd': 'macOS power control', 'ControlCenter': 'Control Center', 'NotificationCenter': 'Notification Center', 'duetexpertd': 'Siri suggestions', 'suggestd': 'Siri suggestions'}


def app_name(path):
    """Every helper counts as the app it belongs to: the first .app folder in its path."""
    m = re.search(r'/([^/]+)\.app(?:/|$)', path)
    name = m.group(1) if m else path.rsplit('/', 1)[-1].lstrip('-')
    if name in MAC_NAMES:
        return MAC_NAMES[name]
    return ('macOS ' + name[10:] if name.startswith('com.apple.') else name) or 'macOS'


def cpu_seconds(text):
    """ps time, such as 12:34.56 or 2-03:04:05"""
    days, _, rest = text.rpartition('-')
    total = 0.0
    for part in rest.split(':'):
        total = total * 60 + float(part)
    return total + (int(days) * 86400 if days else 0)


def processes():
    """{process id: (app, path, processor seconds so far, memory in MB)}"""
    out = {}
    for line in run(['ps', '-Axww', '-o', 'pid,time,rss,comm']).splitlines()[1:]:
        parts = line.split(None, 3)
        try:
            out[int(parts[0])] = (app_name(parts[3]), parts[3], cpu_seconds(parts[1]), int(parts[2]) / 1024)
        except (ValueError, IndexError):
            continue
    return out


def cpu_by_app(before, after):
    """Processor seconds each app used between two process lists."""
    used = {}
    for pid, (app, path, secs, _) in after.items():
        old = before.get(pid)
        spent = secs - old[2] if old and old[1] == path else secs
        if spent > 0:
            used[app] = used.get(app, 0.0) + spent
    return used


def usage_of(pid):
    """(memory in MB as Activity Monitor counts it, MB read, MB written since it started). None for other users' processes: those need an administrator."""
    buf = (ctypes.c_uint64 * 64)()                                 # rusage_info_v2: 16 bytes of id, then 18 counters
    try:
        if libc()[0].proc_pid_rusage(pid, 2, buf) != 0:
            return None
    except (OSError, AttributeError):
        return None
    return buf[9] / 2 ** 20, buf[18] / 1e6, buf[19] / 1e6


def app_bundle(path):
    """The app a process belongs to, when it is one from an Applications folder: the only kind NetPulse may close."""
    if '/Contents/Developer/' in path:                             # command line tools inside Xcode.app (git, python3, NetPulse itself) are not the app
        return None
    m = re.match(r'((?:(?:/System/Volumes/Preboot/Cryptexes/App)?/System)?/Applications/.+?\.app|' + re.escape(HOME) + r'/Applications/.+?\.app)/', path)
    return m.group(1) if m and m.group(1) not in NOTIFIERS else None


def sum_by_app(values, procs):
    out = {}
    for pid, v in values.items():
        if pid in procs:
            out[procs[pid][0]] = out.get(procs[pid][0], 0.0) + v
    return out


def biggest(d, n, low=0.0):
    return dict(sorted(((k, v) for k, v in d.items() if v >= low), key=lambda x: -x[1])[:n])


def top_sample(window):
    """Memory (MB, as Activity Monitor counts it) and energy score per process, measured over the window."""
    return read_top_text(run(['top', '-l', '2', '-s', str(window), '-stats', 'pid,mem,power'], timeout=window + 25))


def read_top_text(out, first=None):
    """(memory, energy) from top's output. first: True or False when it is a single report from a top that keeps running
    (its very first report has no energy figure yet); None when it holds all of a short top's reports."""
    mem, power = {}, {}
    units = {'B': 1 / 2 ** 20, 'K': 1 / 1024, 'M': 1, 'G': 1024, 'T': 2 ** 20}
    heads = [m.start() for m in re.finditer(r'(?m)^PID\s+MEM', out)]
    if not heads:
        return mem, power
    for line in out[heads[-1]:].splitlines()[1:]:
        parts = line.split()
        if len(parts) < 3 or not parts[0].rstrip('*').isdigit():
            continue
        pid = int(parts[0].rstrip('*'))
        m = re.match(r'([\d.]+)([BKMGT])', parts[1])
        if m:
            mem[pid] = float(m.group(1)) * units[m.group(2)]
        if len(heads) > 1 or first is False:                       # the first report has no energy figure yet
            try:
                power[pid] = float(parts[2])
            except ValueError:
                pass
    return mem, power


_libc = None


def libc():
    """(macOS system library, this Mac's kernel port): readings without starting a new process every time."""
    global _libc
    if _libc is None:
        u32, ptr = ctypes.c_uint32, ctypes.POINTER
        lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib')
        lib.mach_host_self.restype = u32
        lib.host_statistics.argtypes = [u32, ctypes.c_int, ctypes.c_void_p, ptr(u32)]
        lib.host_processor_info.argtypes = [u32, ctypes.c_int, ptr(u32), ptr(ptr(u32)), ptr(u32)]
        lib.vm_deallocate.argtypes = [u32, ctypes.c_size_t, ctypes.c_size_t]
        lib.proc_pid_rusage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
        lib.notify_register_check.argtypes = [ctypes.c_char_p, ptr(ctypes.c_int)]
        lib.notify_get_state.argtypes = [ctypes.c_int, ptr(ctypes.c_uint64)]
        lib.host_statistics64.argtypes = [u32, ctypes.c_int, ctypes.c_void_p, ptr(u32)]
        lib.sysctlbyname.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ptr(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t]
        _libc = (lib, lib.mach_host_self())
    return _libc


def kernel_sysctl(name):
    """A number (or swap) the kernel keeps, as text the way the sysctl command prints it. None when the kernel does not answer."""
    try:
        lib = libc()[0]
        buf, size = ctypes.create_string_buffer(64), ctypes.c_size_t(64)
        if lib.sysctlbyname(name.encode(), buf, ctypes.byref(size), None, 0) != 0:
            return None
        raw = buf.raw[:size.value]
        if name == 'vm.swapusage' and len(raw) >= 24:              # total, free, used in bytes
            total, free, used = (int.from_bytes(raw[i:i + 8], 'little') for i in (0, 8, 16))
            return f'total = {total / 2 ** 20:.2f}M  used = {used / 2 ** 20:.2f}M  free = {free / 2 ** 20:.2f}M'
        return str(int.from_bytes(raw, 'little', signed=True)) if len(raw) in (4, 8) else None
    except (OSError, AttributeError):
        return None


class VMStats(ctypes.Structure):
    """vm_statistics64: the page counts vm_stat prints."""
    _fields_ = [(n, ctypes.c_uint32) for n in ('free', 'active', 'inactive', 'wired')] + \
               [(n, ctypes.c_uint64) for n in ('zero_fill', 'reactivations', 'pageins', 'pageouts', 'faults', 'cow_faults', 'lookups', 'hits', 'purges')] + \
               [(n, ctypes.c_uint32) for n in ('purgeable', 'speculative')] + [(n, ctypes.c_uint64) for n in ('decompressions', 'compressions', 'swapins', 'swapouts')] + \
               [(n, ctypes.c_uint32) for n in ('compressor', 'throttled', 'external', 'internal')] + [('stored', ctypes.c_uint64)]


def vm_pages():
    """(page size, {vm_stat name: pages}), straight from the kernel. vm_stat itself only when the kernel does not answer."""
    try:
        lib, host = libc()
        st, count = VMStats(), ctypes.c_uint32(ctypes.sizeof(VMStats) // 4)
        if lib.host_statistics64(host, 4, ctypes.byref(st), ctypes.byref(count)) == 0:                         # HOST_VM_INFO64
            names = {'pages free': 'free', 'pages active': 'active', 'pages inactive': 'inactive', 'pages speculative': 'speculative', 'pages throttled': 'throttled',
                     'pages wired down': 'wired', 'pages purgeable': 'purgeable', 'file-backed pages': 'external', 'anonymous pages': 'internal',
                     'pages stored in compressor': 'stored', 'pages occupied by compressor': 'compressor', 'swapins': 'swapins', 'swapouts': 'swapouts'}
            got = {k: getattr(st, f) for k, f in names.items()}
            got['pages free'] = max(0, st.free - st.speculative)       # vm_stat counts speculative pages apart from free ones
            return os.sysconf('SC_PAGESIZE') or 4096, got
    except (OSError, AttributeError, ValueError):
        pass
    out = run(['vm_stat'])
    return first_number(r'page size of (\d+) bytes', out) or 4096, {m.group(1).strip().strip('"').lower(): int(m.group(2)) for m in re.finditer(r'(?m)^(.+?):\s+(\d+)\.?\s*$', out)}


def cpu_ticks():
    """(user, system, idle, nice) processor ticks since start, straight from the kernel: exact and almost free."""
    try:
        libc()
        ticks, count = (ctypes.c_uint32 * 4)(), ctypes.c_uint32(4)
        if _libc[0].host_statistics(_libc[1], 3, ctypes.byref(ticks), ctypes.byref(count)) != 0:
            return None
        return tuple(ticks)                                        # user, system, idle, nice
    except (OSError, AttributeError):
        return None


def core_ticks():
    """The same for every core: [(user, system, idle, nice), ...]. None when the kernel does not answer."""
    try:
        lib, host = libc()
        cores, info, size = ctypes.c_uint32(), ctypes.POINTER(ctypes.c_uint32)(), ctypes.c_uint32()
        if lib.host_processor_info(host, 2, ctypes.byref(cores), ctypes.byref(info), ctypes.byref(size)) != 0:
            return None
        flat = info[:size.value]
        lib.vm_deallocate(ctypes.c_uint32.in_dll(lib, 'mach_task_self_').value, ctypes.cast(info, ctypes.c_void_p).value, size.value * 4)      # the kernel hands over a copy
        return [tuple(flat[i:i + 4]) for i in range(0, cores.value * 4, 4)] or None
    except (OSError, AttributeError, ValueError):
        return None


def core_kinds():
    """'P' (performance) or 'E' (efficiency) for every core, in the kernel's order. Empty on Intel Macs, where all cores are the same."""
    cores, kinds = os.cpu_count() or 0, {}
    for block in run(['ioreg', '-l', '-r', '-w0', '-p', 'IODeviceTree', '-n', 'cpus']).split('+-o cpu')[1:]:
        kind = re.search(r'"cluster-type"\s*=\s*<"?([0-9a-fA-F]{2,}|[A-Z])', block)
        num = re.search(r'"(?:logical-cpu-id|cpu-id)"\s*=\s*<([0-9a-fA-F]{2})', block)
        if kind and num:
            k = kind.group(1)
            kinds[int(num.group(1), 16)] = k if len(k) == 1 else chr(int(k[:2], 16))
    if cores and sorted(kinds) == list(range(cores)):
        return [kinds[i] for i in range(cores)]
    v = sysctls('hw.perflevel0.logicalcpu', 'hw.perflevel1.logicalcpu')
    big, small = (int(v.get(f'hw.perflevel{i}.logicalcpu', 0) or 0) for i in (0, 1))
    return ['E'] * small + ['P'] * big if small and big + small == cores else []             # the kernel counts the efficiency cores first


def cpu_between(a, b):
    if not a or not b:
        return None
    d = [(y - x) % 2 ** 32 for x, y in zip(a, b)]
    return 100.0 * (sum(d) - d[2]) / sum(d) if sum(d) else None


def cpu_now(seconds=1.0):
    a = cpu_ticks()
    if a:
        time.sleep(seconds)
        return cpu_between(a, cpu_ticks())
    vals = re.findall(r'CPU usage:.*?([\d.]+)% idle', run(['top', '-l', '2', '-s', '1', '-n', '0'], timeout=10))
    return 100 - float(vals[-1]) if vals else None


def memory():
    """Memory as Activity Monitor shows it, plus pressure (how hard macOS has to work for free memory) and swap."""
    v = sysctls('hw.memsize', 'kern.memorystatus_level', 'kern.memorystatus_vm_pressure_level', 'vm.swapusage')
    total = int(v.get('hw.memsize') or 0)
    page, pages = vm_pages()
    used = None
    if total and 'file-backed pages' in pages and 'pages free' in pages:
        # Activity Monitor's "Memory Used": everything except free memory and Cached Files (files kept in memory, purgeable data)
        cache = pages['pages free'] + pages.get('pages speculative', 0) + pages['file-backed pages'] + pages.get('pages purgeable', 0)
        used = max(0, total - cache * page)
    elif 'anonymous pages' in pages:
        used = (pages['anonymous pages'] - pages.get('pages purgeable', 0) + pages.get('pages wired down', 0) + pages.get('pages occupied by compressor', 0)) * page
    parts = None
    if used is not None and 'anonymous pages' in pages:
        app = max(0, pages['anonymous pages'] - pages.get('pages purgeable', 0)) * page
        squeezed = pages.get('pages occupied by compressor', 0) * page
        unused = (pages.get('pages free', 0) + pages.get('pages speculative', 0)) * page
        parts = {'app': app, 'comp': squeezed, 'macos': max(0, used - app - squeezed), 'cache': max(0, total - used - unused), 'free': unused,
                 'packed': pages.get('pages stored in compressor', 0) * page}                  # what the squeezed part would take without squeezing
        parts = {k: round(b / 2 ** 30, 2) for k, b in parts.items()}
    free = v.get('kern.memorystatus_level', '')
    if not free.isdigit():
        free = str(int(first_number(r'free percentage:\s*(\d+)%', run(['memory_pressure'], timeout=10)) or -1))
    pressure = 100 - int(free) if free.isdigit() else None
    level = {'1': 'normal', '2': 'warn', '4': 'critical'}.get(v.get('kern.memorystatus_vm_pressure_level'))
    if not level and pressure is not None:
        level = 'critical' if pressure >= 95 else 'warn' if pressure >= 85 else 'normal'
    swap = re.search(r'used = ([\d.]+)([MG])', v.get('vm.swapusage', ''))
    return {'totalGB': r1(total / 2 ** 30) if total else None, 'usedGB': r1(used / 2 ** 30) if used is not None else None,
            'pct': round(used * 100 / total) if used is not None and total else None, 'pressure': pressure, 'level': level,
            'swapGB': round(float(swap.group(1)) / (1024 if swap.group(2) == 'M' else 1), 2) if swap else None, 'parts': parts,
            'swapMoved': [pages[k] * page / 1e6 for k in ('swapins', 'swapouts')] if 'swapins' in pages and 'swapouts' in pages else None}                # MB read back from and written to swap since start


MEM_WORDS = {'normal': 'plenty of room', 'warn': 'under strain', 'critical': 'nearly out of memory'}


def battery():
    out = run(['pmset', '-g', 'batt'])
    m = re.search(r'(\d+)%;\s*([^;]+);\s*([^\n]*)', out)
    if not m:
        return None
    state = m.group(2).strip()
    rem = re.search(r'(\d+:\d+) remaining', m.group(3))
    plugged = state != 'discharging'
    text = {'discharging': 'on battery', 'charged': 'full, plugged in', 'AC attached': 'plugged in, not charging', 'finishing charge': 'almost full'}.get(state, state)
    return {'pct': int(m.group(1)), 'plugged': plugged, 'state': text + (f', {rem.group(1)} left' if rem and not plugged and rem.group(1) != '0:00' else '')}


def battery_details():
    """Power draw, temperature and wear from the battery's own chip."""
    out = run(['ioreg', '-r', '-w0', '-n', 'AppleSmartBattery'])

    def num(key):
        m = re.search(rf'"{key}"\s*=\s*(\d+)', out)                 # top level has " = ", values inside BatteryData have "="
        v = int(m.group(1)) if m else None
        return v - 2 ** 64 if v is not None and v >= 2 ** 63 else v
    volts, amps, temp, load = num('Voltage'), num('InstantAmperage') or num('Amperage'), num('Temperature'), first_number(r'"SystemLoad"=(\d+)', out)
    watts = load / 1000 if load and load < 300000 else abs(volts * amps) / 1e6 if volts and amps and amps < 0 else None
    full, design = num('NominalChargeCapacity') or num('AppleRawMaxCapacity'), num('DesignCapacity')
    return {'watts': r1(watts), 'tempC': r1(temp / 100) if temp and 0 < temp < 9000 else None, 'cycles': num('CycleCount'),
            'maxPct': min(100, round(full * 100 / design)) if full and design else None}


THERMAL_WORDS = ['Normal', 'Warm', 'Hot', 'Very hot']


def thermal_state():
    """The same in the words macOS uses for apps. It tells warm and hot apart less well, so it is only the second choice."""
    out = jxa('ObjC.import("Foundation"); String($.NSProcessInfo.processInfo.thermalState)')
    return int(out) if re.fullmatch(r'[0-3]', out) else None


def thermal():
    """(level 0 to 3 or None, processor speed limit in % or None). Macs with Apple silicon do not report a speed limit."""
    level = heat_level()
    if level is None:
        level = thermal_state()
    limit = first_number(r'CPU_Speed_Limit\s*=\s*(\d+)', run(['pmset', '-g', 'therm']))
    return level, int(limit) if limit is not None else None


_heat_token = None


def heat_level():
    """0 normal, 1 warm, 2 hot, 3 very hot: the level macOS announces to all apps. Costs almost nothing. None when it is not announced."""
    global _heat_token
    try:
        lib = libc()[0]
        if _heat_token is None:
            token = ctypes.c_int()
            if lib.notify_register_check(b'com.apple.system.thermalpressurelevel', ctypes.byref(token)) != 0:
                return None
            _heat_token = token.value
        state = ctypes.c_uint64()
        return min(3, state.value) if lib.notify_get_state(_heat_token, ctypes.byref(state)) == 0 else None
    except (OSError, AttributeError):
        return None


SENSOR_GROUPS = (('battery', r'gas gauge|battery'), ('ssd', r'NAND'), ('gpu', r'GPU MTR'), ('chip', r'[pe]ACC MTR|SOC MTR|SOC Die|tdie'))


def chip_temperatures():
    """{'chip': [hottest, average, sensors], 'gpu': ..., 'ssd': ..., 'battery': ...} in degrees Celsius, from the sensors inside Apple silicon.
    No password needed, but Apple does not document it. That is why it only ever runs in a process of its own (see Thermometer)."""
    ptr, i32, i64 = ctypes.c_void_p, ctypes.c_int32, ctypes.c_int64
    cf = ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
    io = ctypes.CDLL('/System/Library/Frameworks/IOKit.framework/IOKit')
    for lib, name, result, args in (
            (cf, 'CFStringCreateWithCString', ptr, [ptr, ctypes.c_char_p, ctypes.c_uint32]), (cf, 'CFNumberCreate', ptr, [ptr, ctypes.c_long, ptr]),
            (cf, 'CFDictionaryCreate', ptr, [ptr, ptr, ptr, ctypes.c_long, ptr, ptr]), (cf, 'CFArrayGetCount', ctypes.c_long, [ptr]),
            (cf, 'CFArrayGetValueAtIndex', ptr, [ptr, ctypes.c_long]), (cf, 'CFStringGetCString', ctypes.c_bool, [ptr, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32]),
            (cf, 'CFRelease', None, [ptr]), (io, 'IOHIDEventSystemClientCreate', ptr, [ptr]), (io, 'IOHIDEventSystemClientSetMatching', i32, [ptr, ptr]),
            (io, 'IOHIDEventSystemClientCopyServices', ptr, [ptr]), (io, 'IOHIDServiceClientCopyProperty', ptr, [ptr, ptr]),
            (io, 'IOHIDServiceClientCopyEvent', ptr, [ptr, i64, i32, i64]), (io, 'IOHIDEventGetFloatValue', ctypes.c_double, [ptr, i32])):
        fn = getattr(lib, name)
        fn.restype, fn.argtypes = result, args
    utf8, owned = 0x08000100, []

    def keep(ref):
        if ref:
            owned.append(ref)
        return ref

    def text(s):
        return keep(cf.CFStringCreateWithCString(None, s, utf8))

    def number(n):
        return keep(cf.CFNumberCreate(None, 3, ctypes.byref(i32(n))))
    found = {}
    try:
        keys = (ptr * 2)(text(b'PrimaryUsagePage'), text(b'PrimaryUsage'))
        values = (ptr * 2)(number(0xff00), number(5))              # Apple's own page, temperature sensors
        match = keep(cf.CFDictionaryCreate(None, keys, values, 2, ctypes.addressof(ptr.in_dll(cf, 'kCFTypeDictionaryKeyCallBacks')),
                                           ctypes.addressof(ptr.in_dll(cf, 'kCFTypeDictionaryValueCallBacks'))))
        client, product = keep(io.IOHIDEventSystemClientCreate(None)), text(b'Product')
        if not client:
            return {}
        io.IOHIDEventSystemClientSetMatching(client, match)
        services = keep(io.IOHIDEventSystemClientCopyServices(client))
        for i in range(cf.CFArrayGetCount(services) if services else 0):
            service = cf.CFArrayGetValueAtIndex(services, i)
            name, event = io.IOHIDServiceClientCopyProperty(service, product), io.IOHIDServiceClientCopyEvent(service, 15, 0, 0)
            buf = ctypes.create_string_buffer(128)
            if name and event and cf.CFStringGetCString(name, buf, 128, utf8):
                label, degrees = buf.value.decode('utf-8', 'replace'), io.IOHIDEventGetFloatValue(event, 15 << 16)
                group = next((g for g, words in SENSOR_GROUPS if re.search(words, label)), None)
                if group and 5 < degrees < 130:                    # a sleeping part reports 0 or nonsense
                    found.setdefault(group, []).append(degrees)
            for ref in (name, event):
                if ref:
                    cf.CFRelease(ref)
    finally:
        for ref in reversed(owned):
            cf.CFRelease(ref)
    return {g: [r1(max(v)), r1(mean(v)), len(v)] for g, v in found.items()}


def sensors(once=False):
    """The helper process: one line of temperatures for every line it receives. It ends when NetPulse does."""
    while once or sys.stdin.readline():
        print(json.dumps(chip_temperatures()), flush=True)
        if once:
            return


def temperatures_once():
    try:
        return json.loads(run([sys.executable, os.path.abspath(__file__), 'sensors', 'once'], timeout=8) or '{}')
    except ValueError:
        return {}


_iokit = None


def iokit():
    """Apple's documented calls for reading the device registry (what the ioreg command shows), without starting ioreg."""
    global _iokit
    if _iokit is None:
        ptr, u32 = ctypes.c_void_p, ctypes.c_uint32
        cf = ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
        io = ctypes.CDLL('/System/Library/Frameworks/IOKit.framework/IOKit')
        for lib, name, result, args in (
                (io, 'IOServiceMatching', ptr, [ctypes.c_char_p]), (io, 'IOServiceGetMatchingServices', ctypes.c_int, [u32, ptr, ctypes.POINTER(u32)]),
                (io, 'IOIteratorNext', u32, [u32]), (io, 'IOObjectRelease', ctypes.c_int, [u32]), (io, 'IORegistryEntryCreateCFProperty', ptr, [u32, ptr, ptr, u32]),
                (cf, 'CFStringCreateWithCString', ptr, [ptr, ctypes.c_char_p, u32]), (cf, 'CFDictionaryGetValue', ptr, [ptr, ptr]),
                (cf, 'CFGetTypeID', ctypes.c_ulong, [ptr]), (cf, 'CFDictionaryGetTypeID', ctypes.c_ulong, []), (cf, 'CFNumberGetTypeID', ctypes.c_ulong, []),
                (cf, 'CFNumberGetValue', ctypes.c_bool, [ptr, ctypes.c_long, ptr]), (cf, 'CFRelease', None, [ptr])):
            fn = getattr(lib, name)
            fn.restype, fn.argtypes = result, args
        _iokit = (io, cf)
    return _iokit


def registry_numbers(kind, prop, keys):
    """[{key: number}, ...]: one entry for every device of this kind, from the dictionary it keeps under prop. None when the registry does not answer."""
    try:
        io, cf = iokit()
        it = ctypes.c_uint32()
        if io.IOServiceGetMatchingServices(0, io.IOServiceMatching(kind.encode()), ctypes.byref(it)) != 0:      # the matching dictionary is used up here
            return None
        names = [cf.CFStringCreateWithCString(None, k.encode(), 0x08000100) for k in (prop, *keys)]
        found = []
        try:
            while True:
                entry = io.IOIteratorNext(it.value)
                if not entry:
                    break
                d = io.IORegistryEntryCreateCFProperty(entry, names[0], None, 0)
                io.IOObjectRelease(entry)
                if not d:
                    continue
                got = {}
                if cf.CFGetTypeID(d) == cf.CFDictionaryGetTypeID():
                    for key, name in zip(keys, names[1:]):
                        num, v = cf.CFDictionaryGetValue(d, name), ctypes.c_int64()
                        if num and cf.CFGetTypeID(num) == cf.CFNumberGetTypeID() and cf.CFNumberGetValue(num, 4, ctypes.byref(v)):      # as a 64-bit number
                            got[key] = v.value
                cf.CFRelease(d)
                found.append(got)
        finally:
            io.IOObjectRelease(it.value)
            for name in names:
                if name:
                    cf.CFRelease(name)
        return found
    except (OSError, AttributeError, ValueError):
        return None


def gpu():
    """(graphics load in %, memory it uses in GB)"""
    found = registry_numbers('IOAccelerator', 'PerformanceStatistics', ('Device Utilization %', 'In use system memory'))
    if found and any(found):
        load, mem = ([e[k] for e in found if k in e] for k in ('Device Utilization %', 'In use system memory'))
    else:
        out = run(['ioreg', '-r', '-w0', '-d', '1', '-c', 'IOAccelerator'])
        load, mem = ([int(x) for x in re.findall(p, out)] for p in (r'"Device Utilization %"=(\d+)', r'"In use system memory"=(\d+)'))
    return max(load) if load else None, round(max(mem) / 2 ** 30, 2) if mem else None


def gpu_load():
    return gpu()[0]


def disk_counters():
    """(MB read, MB written) since the Mac started, all drives together."""
    found = registry_numbers('IOBlockStorageDriver', 'Statistics', ('Bytes (Read)', 'Bytes (Write)'))
    if found and any('Bytes (Read)' in e for e in found):
        return tuple(sum(e.get(k, 0) for e in found) / 1e6 for k in ('Bytes (Read)', 'Bytes (Write)'))
    out = run(['ioreg', '-r', '-w0', '-d', '1', '-c', 'IOBlockStorageDriver'])
    got = [[int(x) for x in re.findall(rf'"Bytes \({way}\)"\s*=\s*(\d+)', out)] for way in ('Read', 'Write')]
    return tuple(sum(v) / 1e6 for v in got) if all(got) else None


def low_power_mode():
    return bool(re.search(r'lowpowermode\s+1', run(['pmset', '-g'])))


def disk_activity(window):
    """MB per second read and written, averaged over the window, all disks together."""
    lines = [l.split() for l in run(['iostat', '-d', '-c', '2', '-w', str(window)], timeout=window + 15).splitlines() if re.match(r'\s*[\d.]', l)]
    try:
        return round(sum(float(x) for x in lines[-1][2::3]), 2) if len(lines) >= 2 else None
    except ValueError:
        return None


def disks():
    """The Mac's own disk first, then connected drives."""
    out = []
    main = '/System/Volumes/Data' if os.path.exists('/System/Volumes/Data') else '/'
    places = [('Macintosh HD', main)] + [(m.group(1), '/Volumes/' + m.group(1)) for m in re.finditer(r'(?m)^/dev/\S+ on /Volumes/(.+?) \((?!.*read-only).*local', run(['mount']))]
    for name, path in places:
        try:
            u = shutil.disk_usage(path)
        except OSError:
            continue
        if u.total:
            out.append({'d': name, 'free': u.free / 1e9, 'size': u.total / 1e9})
    return out


def uptime_days():
    boot = first_number(r'sec = (\d+)', sysctl('kern.boottime'))
    return (time.time() - boot) / 86400 if boot else None


def facts(max_age_h=12):
    """Things that hardly change (battery wear, disk health), read twice a day because they are slow."""
    f = load_json('facts.json', {})
    if f.get('at') and time.time() - f['at'] < max_age_h * 3600:
        return f
    rep = run(['system_profiler', 'SPPowerDataType', '-json'], timeout=40)
    det = battery_details()
    cond = re.search(r'"sppower_battery_health"\s*:\s*"([^"]+)"', rep)
    wear = first_number(r'"sppower_battery_health_maximum_capacity"\s*:\s*"(\d+)', rep)
    cycles = first_number(r'"sppower_battery_cycle_count"\s*:\s*(\d+)', rep)
    smart = None
    for target in ('/', 'disk0'):
        try:
            p = subprocess.run(['diskutil', 'info', '-plist', target], capture_output=True, timeout=30, env=ENV)
            smart = plistlib.loads(p.stdout).get('SMARTStatus')
        except Exception:
            smart = None
        if smart and smart != 'Not Supported':
            break
    f = {'at': time.time(), 'hasBattery': battery() is not None, 'condition': cond.group(1) if cond else None,
         'maxPct': int(wear) if wear else det['maxPct'], 'cycles': int(cycles) if cycles is not None else det['cycles'],
         'smart': smart, 'macos': run(['sw_vers', '-productVersion']).strip(), 'model': sysctl('hw.model')}
    save_json('facts.json', f)
    return f


def battery_worn(f):
    return bool((f.get('maxPct') and f['maxPct'] < 80) or (f.get('condition') and f['condition'].lower() not in ('good', 'normal')))


def connections(procs=None):
    procs = procs or processes()
    tcp_lines = [l for l in run(['netstat', '-an', '-p', 'tcp']).splitlines() if l.startswith('tcp')]
    udp_lines = [l for l in run(['netstat', '-an', '-p', 'udp']).splitlines() if l.startswith('udp')]
    tw = sum(1 for l in tcp_lines if 'TIME_WAIT' in l)
    tcp_apps, udp_apps, vm = {}, {}, 0
    for line in run(['lsof', '-nP', '-i', '+c', '0'], timeout=20).splitlines()[1:]:
        cols = line.split()
        if len(cols) < 9 or not cols[1].isdigit():
            continue
        known = procs.get(int(cols[1]))
        name = known[0] if known else cols[0].replace('\\x20', ' ')
        target = udp_apps if cols[7] == 'UDP' else tcp_apps
        target[name] = target.get(name, 0) + 1
        if 'Windows App' in name or 'Remote Desktop' in name:
            vm += 1
    return len(tcp_lines), len(udp_lines), tw, biggest(tcp_apps, 6), biggest(udp_apps, 4), vm


def nettop_use(window):
    """[(process id, name, bytes in, bytes out)] for the window, from nettop. None when nettop gave nothing usable."""
    out = run(['nettop', '-P', '-d', '-x', '-L', '2', '-s', str(window), '-t', 'external', '-J', 'bytes_in,bytes_out'], timeout=window + 25, quiet_input=True)
    blocks, head = [], None
    for line in out.splitlines():
        cells = [c.strip() for c in line.split(',')]
        if 'bytes_in' in cells and 'bytes_out' in cells:
            head = cells
            blocks.append([])
            continue
        if not head or len(cells) < len(head) - 1:
            continue
        m = re.match(r'(.*)\.(\d+)$', cells[1 if head[0] == 'time' else 0])
        try:
            row_ = (int(m.group(2)), m.group(1), float(cells[head.index('bytes_in')]), float(cells[head.index('bytes_out')]))
        except (AttributeError, ValueError, IndexError):
            continue
        if any(r[0] == row_[0] for r in blocks[-1]):               # no second header line: a repeated process starts the second sample
            blocks.append([])
        blocks[-1].append(row_)
    return blocks[-1] if len(blocks) >= 2 else None                # the first sample counts from long ago, only the second is this window


def app_from_short_name(name, procs):
    """nettop cuts names to 15 characters ("Google Chrome H"). For a process that has already ended, find the app by that start."""
    name = name.strip()
    if name in MAC_NAMES:
        return MAC_NAMES[name]
    for app, path, _, _ in procs.values():
        base = path.rsplit('/', 1)[-1]
        if name and (base.startswith(name) or app.startswith(name)):
            return app
    m = re.match(r'(.+?) (H|He|Hel|Help|Helpe|Helper)$', name)       # an app's helper whose app is not running now
    return m.group(1) if m else name


def data_by_app(rows, procs):
    down, up = {}, {}
    for pid, name, rx, tx in rows or []:
        app = procs[pid][0] if pid in procs else app_from_short_name(name, procs)
        down[app] = down.get(app, 0.0) + rx / 1e6
        up[app] = up.get(app, 0.0) + tx / 1e6
    return down, up


# ---------------------------------------------------------------- devices on the network
def net_scan():
    gw, iface, _ = net_context()
    if not iface:
        return None
    my_ip = run(['ipconfig', 'getifaddr', iface]).strip()
    if not my_ip:
        return None
    base = '.'.join(my_ip.split('.')[:3])
    alive = {}

    def probe(i):
        ip = f'{base}.{i}'
        m = re.search(r'time=([\d.]+)', run(['ping', '-c', '1', '-W', '700', ip], timeout=3))
        if m:
            alive[ip] = round(float(m.group(1)))
    with ThreadPoolExecutor(64) as ex:
        list(ex.map(probe, range(1, 255)))
    # "arp -l" also says how long ago each device answered; devices that ignore pings still answer ARP
    fresh = {}
    for line in run(['arp', '-anl']).splitlines():
        parts = line.split()
        if len(parts) >= 5 and re.fullmatch(IPV4, parts[0]):
            fresh[parts[0]] = not any(re.fullmatch(r'expired|\(none\)', p) for p in parts[2:4])
    entries = []
    for m in re.finditer(r'\((\d+\.\d+\.\d+\.\d+)\) at ([0-9a-fA-F:]+) on (\S+)', run(['arp', '-an'])):
        ip, mac, ifc = m.groups()
        if ifc == iface and ip.startswith(base + '.') and not ip.endswith('.255'):
            entries.append((ip, '-'.join(x.zfill(2) for x in mac.split(':')).upper()))
    m = re.search(r'ether ([0-9a-f:]+)', run(['ifconfig', iface]))
    if m:
        entries.append((my_ip, '-'.join(x.zfill(2) for x in m.group(1).split(':')).upper()))
    names = {}
    ex = ThreadPoolExecutor(32)
    futs = {ex.submit(socket.gethostbyaddr, ip): ip for ip, _ in entries}
    done, _ = wait(futs, timeout=4)
    ex.shutdown(wait=False)                                        # slow name lookups must not hold up the check
    for f in done:
        try:
            names[futs[f]] = f.result()[0].split('.')[0]
        except Exception:
            pass
    old = load_json('devices.json', None)
    baseline = old is None
    known = {d['mac']: d for d in (old or {}).get('devices', [])}
    stamp = ts()
    seen, new = {}, []
    for ip, mac in entries:
        if mac in seen:
            continue
        prev = known.get(mac) or {}
        is_self = ip == my_ip
        online = is_self or ip == gw or ip in alive or fresh.get(ip, False)
        if not online and not prev:
            continue                                               # an old address nobody answers on is not a device
        d = {'mac': mac, 'ip': ip, 'host': socket.gethostname().split('.')[0] if is_self else (names.get(ip) or prev.get('host')),
             'label': prev.get('label'), 'role': 'This PC' if is_self else 'Router' if ip == gw else None, 'private': mac[1] in '26AE', 'online': online,
             'rtt': 0 if is_self else alive.get(ip), 'firstSeen': prev.get('firstSeen') or stamp, 'lastSeen': stamp if online else prev.get('lastSeen') or stamp}
        if not prev and not baseline and not is_self:
            new.append(d)
        seen[mac] = d
    for mac, d in known.items():
        if mac not in seen and d.get('role') != 'This PC':         # an old private Wi-Fi address of this Mac is not another device
            d['online'] = False
            seen[mac] = d
    result = {'scannedAt': stamp, 'subnet': f'{base}.0/24', 'devices': list(seen.values())}
    save_json('devices.json', result)
    try:
        with closing(db()) as con, con:                            # remembered for the online history of each device
            con.execute('INSERT OR REPLACE INTO dev_scan VALUES(?,?)', (stamp, result['subnet']))
            con.executemany('INSERT OR IGNORE INTO dev_seen VALUES(?,?)', [(m, stamp) for m, d in seen.items() if d.get('online')])
    except sqlite3.Error:
        log_error('device history')
    return dict(visible_devices(result), newDevices=new)


def visible_devices(data):
    """Only the network the Mac is on now, with maker names and online history. Devices from other networks stay in the file for when it returns there."""
    base = str(data.get('subnet') or '').rsplit('.', 1)[0] + '.'
    if base == '.':
        return data
    keep = [dict(d, maker=maker_of(d.get('mac'))) for d in data.get('devices', [])
            if str(d.get('ip', '')).startswith(base) and (d.get('role') != 'This PC' or d.get('online'))]
    try:
        add_device_history(keep, data.get('subnet'))
    except sqlite3.Error:
        log_error('device history')
    return dict(data, devices=keep)


_makers = None


def maker_of(mac):
    """The company that made a device, from the first part of its address. None for a private address: phones and laptops make those up."""
    global _makers
    mac = str(mac or '').replace('-', '').replace(':', '').upper()
    if len(mac) != 12 or mac[1] in '26AE':
        return None
    if _makers is None:
        _makers = {}
        try:
            with gzip.open(os.path.join(APP_DIR, 'mac', 'makers.txt.gz'), 'rt', encoding='utf-8') as f:
                for line in f:
                    prefix, _, name = line.rstrip('\n').partition('\t')
                    if name and not prefix.startswith('#'):
                        _makers[prefix] = name
        except (OSError, EOFError):
            log_error('maker list')
    return _makers.get(mac[:9]) or _makers.get(mac[:7]) or _makers.get(mac[:6])


def add_device_history(devices, subnet):
    """Per device: hours online today and in the last 7 days, and the last 24 hours hour by hour
    ('1' online, '0' scanned but not there, '-' no scan: the Mac was asleep, away or scans were off)."""
    t_now = now()
    week = (t_now - datetime.timedelta(days=7)).replace(minute=0, second=0, microsecond=0)
    with closing(db()) as con:
        scans = [datetime.datetime.fromisoformat(r[0]) for r in con.execute('SELECT t FROM dev_scan WHERE subnet = ? AND t >= ? ORDER BY t', (subnet, ts(week)))]
        seen = {}
        for mac, t in con.execute('SELECT mac, t FROM dev_seen WHERE t >= ?', (ts(week),)):
            seen.setdefault(mac, set()).add(t)
    if not scans:
        return
    every = (get_config().get('scanEvery') or 30) * 60
    # each scan stands for the time until the next one, but never more than one and a half scan intervals (the Mac may have slept)
    spans = [min((b - a).total_seconds(), every * 1.5) for a, b in zip(scans, scans[1:] + [t_now])]
    midnight = t_now.replace(hour=0, minute=0, second=0, microsecond=0)
    hour0 = t_now.replace(minute=0, second=0, microsecond=0) - datetime.timedelta(hours=23)
    scanned_hours = {int((s - hour0).total_seconds() // 3600) for s in scans if s >= hour0}
    for d in devices:
        if d.get('role') == 'This PC':                             # always on while NetPulse looks
            continue
        mine = seen.get(d.get('mac'), set())
        on = [(s, span) for s, span in zip(scans, spans) if ts(s) in mine]
        on_hours = {int((s - hour0).total_seconds() // 3600) for s, _ in on if s >= hour0}
        d['history'] = {'today': round(sum(span for s, span in on if s >= midnight) / 3600, 1),
                        'week': round(sum(span for _, span in on) / 3600, 1),
                        'hours': ''.join('1' if h in on_hours else '0' if h in scanned_hours else '-' for h in range(24)),
                        'since': ts(scans[0]), 'scans': len(scans)}


def set_device_label(mac, label):
    data = load_json('devices.json', None)
    if not data:
        return False
    hit = False
    for d in data.get('devices', []):
        if d.get('mac') == mac:
            d['label'] = label or None
            hit = True
    if hit:
        save_json('devices.json', data)
    return hit


# ---------------------------------------------------------------- sleep
def record_sleep(start, stop, kind='asleep'):
    """Remembers a time the Mac was asleep or off, so it is never shown as missing data or a drop."""
    a, b = (ts(datetime.datetime.fromtimestamp(x)) for x in (start, stop))
    before, after = load_json('state.json', {}).get('bat'), battery()
    pct0 = before['pct'] if before and after and not before.get('plugged') and not after['plugged'] else None
    pct1 = after['pct'] if pct0 is not None and after['pct'] <= pct0 else None
    with closing(db()) as con, con:
        last = con.execute('SELECT start, stop, pct0 FROM asleep ORDER BY start DESC LIMIT 1').fetchone()
        if last and last[1] >= ts(datetime.datetime.fromtimestamp(start - 180)):       # short wake-ups during the night are one sleep
            con.execute('UPDATE asleep SET stop = ?, pct1 = ? WHERE start = ?', (max(b, last[1]), pct1, last[0]))
        else:
            con.execute('INSERT OR REPLACE INTO asleep VALUES(?,?,?,?,?)', (a, b, kind, pct0 if pct1 is not None else None, pct1))


class SleepWatch(threading.Thread):
    """Notices sleep: the ordinary clock keeps going while the Mac sleeps, the monotonic clock stops."""
    def __init__(self):
        super().__init__(daemon=True)
        self.total, self.woke = 0.0, float('-inf')

    def run(self):
        wall, mono = time.time(), time.monotonic()
        while True:
            time.sleep(5)
            w, m = time.time(), time.monotonic()
            gap = (w - wall) - (m - mono)
            if gap > 20:
                self.total += gap
                self.woke = m
                try:
                    record_sleep(wall, w)
                except Exception:
                    log_error('sleep')
            wall, mono = w, m


def fully_awake():
    """False during the short wake-ups macOS does with the lid closed: the network is only half there."""
    m = re.search(r'Capabilities are:([^\n]*)', run(['pmset', '-g', 'systemstate']))
    return not m or 'Graphics' in m.group(1)


# ---------------------------------------------------------------- monitor
def ping_series(target, count):
    """One ping a second. {second: ms}; a second without an answer is simply missing."""
    out = run(['ping', '-i', '1', '-c', str(count), '-W', '1000', target], timeout=count + 8)
    return {int(m.group(1)): float(m.group(2)) for m in re.finditer(r'icmp_seq=(\d+).*?time=([\d.]+)', out)}


def analyse_pings(gw, g8, c1, seconds, t0):
    """Second by second: what answered, every drop of 3 seconds or more, and whether the router was still there."""
    gw_t, net_t, outages = [], [], []
    spikes, start, router = 0, None, False

    def close(end, **extra):
        if end - start >= 3:
            outages.append(dict({'start': ts(t0 + datetime.timedelta(seconds=start)), 'secs': end - start, 'router': router}, **extra))
    for s in range(seconds):
        g, n = gw.get(s), g8.get(s, c1.get(s))                     # a second server confirms before it counts as down
        if g is not None:
            gw_t.append(g)
        if n is None:
            if start is None:
                start, router = s, False
            router = router or g is None
            continue
        net_t.append(n)
        spikes += n > 150
        if start is not None:
            close(s)
            start = None
    if start is not None:
        close(seconds, ongoing=True)

    def stats(xs):
        if not xs:
            return None, None, None
        jit = sum(abs(b - a) for a, b in zip(xs, xs[1:])) / (len(xs) - 1) if len(xs) > 1 else 0
        return round(mean(xs), 1), round(max(xs)), round(jit, 1)
    g_avg, g_max, _ = stats(gw_t)
    n_avg, n_max, n_jit = stats(net_t)
    return {'samples': seconds, 'gwLoss': round((seconds - len(gw_t)) * 100 / seconds, 1), 'gwAvg': g_avg, 'gwMax': g_max,
            'netLoss': round((seconds - len(net_t)) * 100 / seconds, 1), 'netAvg': n_avg, 'netMax': n_max, 'netJit': n_jit,
            'spikes': spikes, 'longestDown': max([o['secs'] for o in outages] or [0]), 'outages': outages}


NEVER_STUCK = {'macOS core (kernel)', 'macOS display', 'Time Machine', 'Spotlight indexing', 'Photos analysis'}      # busy for good reasons, and they stop by themselves
LAST = {}                                                          # end of the previous check in this process (monotonic clock)


def cycle(seconds=WINDOW, watch=None):
    """One check: watch the connection and the Mac for a while, take a snapshot, store it, send alerts.
    Returns False when the Mac went to sleep in the middle: half a check would look like a drop."""
    cfg, state = get_config(), load_json('state.json', {})
    gw, iface, vpn = net_context()
    gw = gw or state.get('gw') or '192.168.1.1'
    is_wifi = iface is not None and iface == wifi_device()
    t0, wall0, mono0 = now(), time.time(), time.monotonic()
    procs0, proc_t0, disk0 = processes(), time.monotonic(), disk_counters()
    got = {}

    # --- 1. everything that needs time to measure runs side by side during the window
    def job(key, fn, *args):
        def work():
            try:
                got[key] = fn(*args)
            except Exception:
                log_error(f'reading {key}')
        t = threading.Thread(target=work, daemon=True)
        t.start()
        return t

    def left():
        return seconds - 4 - (time.monotonic() - mono0)

    def cpu_sampler():
        vals, last = [], cpu_ticks()
        if not last:                                               # fall back to top
            out = run(['top', '-l', str(max(2, seconds // 5)), '-s', '5', '-n', '0'], timeout=seconds + 10)
            return [100 - float(x) for x in re.findall(r'CPU usage:.*?([\d.]+)% idle', out)][1:]
        while left() > 0:
            time.sleep(5)
            cur = cpu_ticks()
            v = cpu_between(last, cur)
            if v is not None:
                vals.append(v)
            last = cur
        return vals

    def bandwidth_sampler():
        first, t_first = counters(), time.monotonic()
        last, t_last, peak = first, t_first, [0.0, 0.0]
        while left() > 0:
            time.sleep(5)
            cur, t = counters(), time.monotonic()
            for i in (0, 1):
                moved = sum(grown(v[i], last[k][i]) for k, v in cur.items() if k in last)
                peak[i] = max(peak[i], moved * 8 / (t - t_last) / 1e6)
            last, t_last = cur, t
        return {'peak': peak, 'seen': [sum(grown(v[i], first[k][i]) for k, v in last.items() if k in first) / 1e6 for i in (0, 1)]}

    def wifi_sampler():
        out = []
        while left() > 0:
            w = wifi_fast()
            if not w:
                w = wifi_slow() if not out else None
                return out + [w] if w else out
            out.append(w)
            time.sleep(max(1, min(15, left())))
        return out

    def heat_sampler():
        out, helper = [], Thermometer()
        try:
            while left() > 0:
                v = helper.read()
                if not v:                                          # an Intel Mac, or macOS stopped sharing them
                    break
                out.append(v)
                time.sleep(max(1, min(30, left())))
        finally:
            helper.stop(0)
        return out
    threads = [job('gw', ping_series, gw, seconds), job('g8', ping_series, '8.8.8.8', seconds), job('c1', ping_series, '1.1.1.1', seconds),
               job('cpu', cpu_sampler), job('bw', bandwidth_sampler), job('top', TOPS.sample, max(5, seconds - 16), cfg['interval'] <= 3), job('io', disk_activity, max(5, seconds - 10)),
               job('net', nettop_use, max(5, seconds - 8)), job('facts', facts), job('heat', heat_sampler)]
    if is_wifi:
        threads.append(job('wifi', wifi_sampler))
    for t in threads:
        t.join(max(0.1, seconds + 12 - (time.monotonic() - mono0)))
    if (time.time() - wall0) - (time.monotonic() - mono0) > 5:
        return False
    procs1, watched_s, disk1 = processes(), time.monotonic() - proc_t0, disk_counters()

    ping = analyse_pings(got.get('gw', {}), got.get('g8', {}), got.get('c1', {}), seconds, t0)
    outages, bw = ping['outages'], got.get('bw') or {'peak': [0.0, 0.0], 'seen': [0.0, 0.0]}

    # --- 2. short speed check (how often: your setting)
    speed, speed_mb, last_speed = None, 0.0, state.get('lastSpeed')
    due = not last_speed or (now() - datetime.datetime.fromisoformat(last_speed)).total_seconds() >= (cfg['speedEvery'] - 1) * 60
    if cfg['speedEvery'] and due and bw['peak'][0] <= 8 and ping['netLoss'] < 25:       # not while you are downloading something
        speed, used = speed_check()
        speed_mb = used / 1e6
        if speed:
            speed['ping'] = ping['netAvg']
        state['lastSpeed'] = now().isoformat()

    # --- 3. data used since the last check, per adapter, so switching between Wi-Fi and cable loses nothing
    stamp, cur, prev = now(), counters(), state.get('ifs') or {}
    moved = {k: (grown(v[0], prev[k][0]) / 1e6, grown(v[1], prev[k][1]) / 1e6) for k, v in cur.items() if k in prev}
    awake_s = time.monotonic() - LAST['end'] if 'end' in LAST else None
    if awake_s is None and state.get('time'):
        awake_s = (stamp - datetime.datetime.fromisoformat(state['time'])).total_seconds()
    LAST['end'] = time.monotonic()
    span = min(awake_s or 1e9, cfg['interval'] * 90)
    rx_mb = round(max(0.0, sum(v[0] for v in moved.values()) - speed_mb), 2) if moved else None
    tx_mb = round(sum(v[1] for v in moved.values()), 2) if moved else None
    if cur:
        state.update({'time': stamp.isoformat(), 'ifs': cur, 'gw': gw})

    # --- 4. snapshot of this Mac
    tcp, udp, tw, tcp_apps, udp_apps, vm = connections(procs1)
    srv = dns_servers()
    mem, det, bat = memory(), battery_details(), battery()
    level, limit = thermal()
    footprint, power = got.get('top') or ({}, {})
    cpu_s = cpu_by_app(procs0, procs1)
    ram_app = sum_by_app(footprint or {k: v[3] for k, v in procs1.items()}, procs1)
    power_app = sum_by_app(power, procs1)
    ncpu, cpu = os.cpu_count() or 1, got.get('cpu') or []
    read, written = (round(max(0.0, b - a) / watched_s, 2) for a, b in zip(disk0, disk1)) if disk0 and disk1 else (None, None)

    def degrees(part):
        return r1(mean([v[part][0] for v in got.get('heat') or [] if part in v]))
    dk = disks()
    f = got.get('facts') or load_json('facts.json', {})
    up = uptime_days()
    state['bat'] = bat
    save_json('state.json', state)
    sysd = {'cpuAvg': r1(mean(cpu)), 'cpuMax': r1(max(cpu)) if cpu else None, 'perfAvg': limit, 'perfMin': limit,
            'ramTotalGB': mem['totalGB'], 'ramPct': mem['pct'], 'ramUsedGB': mem['usedGB'], 'memPressure': mem['pressure'], 'memLevel': mem['level'], 'swapGB': mem['swapGB'],
            'topCpu': {k: round(v * 100 / watched_s / ncpu, 1) for k, v in biggest(cpu_s, 8, 0.001 * watched_s * ncpu).items()},
            'topRam': {k: int(v) for k, v in biggest(ram_app, 8).items()}, 'topPower': {k: round(v, 1) for k, v in biggest(power_app, 8, 0.1).items()},
            'thermal': THERMAL_WORDS[level] if level is not None else None, 'thermalLevel': level, 'battery': bat, 'watts': det['watts'], 'batTempC': det['tempC'] if det['tempC'] is not None else degrees('battery'),
            'lowPower': low_power_mode(), 'gpuLoad': gpu_load(), 'gpu': None, 'boardC': None, 'uptimeDays': r1(up), 'diskMBs': got.get('io'),
            'diskFreeGB': int(dk[0]['free']) if dk else None, 'diskSizeGB': int(dk[0]['size']) if dk else None,
            'diskRead': read, 'diskWrite': written, 'chipC': degrees('chip'), 'gpuC': degrees('gpu'), 'ssdC': degrees('ssd')}
    mine = followed()
    for a in mine:
        sysd['topCpu'].setdefault(a, round(cpu_s.get(a, 0) * 100 / watched_s / ncpu, 1))
        if a in ram_app:
            sysd['topRam'].setdefault(a, int(ram_app[a]))
    rec = {'t': ts(stamp), 'v': 4, 'platform': 'mac', 'tcp': tcp, 'udp': udp, 'tw': tw, 'tcpApps': tcp_apps, 'udpApps': udp_apps, 'twTo': '',
           'ping': ping, 'dns': measure_dns(srv[0]) if srv else None, 'rx': round(rx_mb * 8 / awake_s, 2) if rx_mb is not None and awake_s else None,
           'tx': round(tx_mb * 8 / awake_s, 2) if tx_mb is not None and awake_s else None, 'rxMB': rx_mb, 'txMB': tx_mb, 'rxPeak': r1(bw['peak'][0]), 'txPeak': r1(bw['peak'][1]),
           'speed': speed, 'link': None, 'vm': vm, 'vmApp': any(p[0] == 'Windows App' for p in procs1.values()), 'sys': sysd, 'conn': 'wifi' if is_wifi else 'wired',
           'vpn': vpn, 'span': round(span)}
    sig = [w['signal'] for w in got.get('wifi') or [] if w.get('signal') is not None]
    if is_wifi:
        w = dict((got.get('wifi') or [{}])[-1])
        if sig:
            w['sigAvg'], w['sigMin'] = r1(mean(sig)), int(min(sig))
        rec['wifi'] = dict(w, roams=0, events=[])
        rec['link'] = f"{int(w['rx'])} Mbps" if w.get('rx') else None

    # --- 5. alerts (macOS notifications, even when the app is closed)
    alerts_on = load_json('alerts-config.json', {'enabled': True}).get('enabled', True)
    memo = load_json('alert-state.json', {})
    sent, since, fired = memo.setdefault('sent', {}), memo.setdefault('since', {}), []
    if awake_s is None or awake_s > cfg['interval'] * 150 or (watch and watch.woke > mono0 - cfg['interval'] * 60):
        since.clear()                                              # the Mac slept or was paused: "for 20 minutes" starts again

    def alert(key, title, body, cooldown_min):
        last = sent.get(key)
        if last and (now() - datetime.datetime.fromisoformat(last)).total_seconds() < cooldown_min * 60:
            return
        shown = notify(title, body) if alerts_on else False
        sent[key] = now().isoformat()
        fired.append({'key': key, 'title': title, 'body': body, 'shown': shown})

    def lasting(key, true, minutes):
        """How many minutes something has been true without a break, once that reaches the limit."""
        if not true:
            since.pop(key, None)
            return 0
        m = (now() - datetime.datetime.fromisoformat(since.setdefault(key, t0.isoformat()))).total_seconds() / 60
        return round(m) if m >= minutes else 0
    link_word = 'Wi-Fi link' if is_wifi else 'local link'
    if outages:
        lr = max(outages, key=lambda o: o['secs'])
        alert('drop', 'Internet dropped', f"{plural(len(outages), 'drop')} in the last 2 minutes, longest {lr['secs']}s. Cause: "
              + (f'{link_word} (router not answering).' if lr['router'] else 'internet provider (router was fine).'), 20)
    if is_wifi and sig and min(sig) < 45:
        alert('wifiweak', 'Weak Wi-Fi signal', f'Signal dropped to {int(min(sig))}%. Move closer to the router.', 120)
    if ping['netLoss'] >= 10:
        alert('loss', 'Unstable internet', f"{ping['netLoss']}% of pings were lost in the last 2 minutes.", 30)
    m = lasting('mem', mem['level'] == 'critical', 4) or lasting('memwarn', mem['level'] in ('warn', 'critical'), cfg['limMem'])
    if m and cfg['limMem']:
        k = next(iter(sysd['topRam'].items()), ('?', 0))
        alert('ram', 'Memory is under strain', f'Your Mac has been short of memory for {m} minutes. Biggest user: {k[0]} ({k[1] / 1024:.1f} GB).', 60)
    m = lasting('cpu', bool(cfg['limCpu']) and (sysd['cpuAvg'] or 0) >= cfg['limCpu'], cfg['limCpuMin'])
    if m:
        alert('cpu', 'CPU maxed out' if cfg['limCpu'] >= 90 else f"CPU over your limit of {cfg['limCpu']}%",
              f"CPU at {sysd['cpuAvg']}% for {m} minutes. Busiest: {next(iter(sysd['topCpu']), '?')}.", 60)
    busy = {a for a, s in cpu_s.items() if s >= 0.8 * watched_s and a not in NEVER_STUCK} if cfg['limApp'] else set()
    for key in [k for k in since if k.startswith('stuck_') and k[6:] not in busy]:
        since.pop(key)
    for a in busy:
        m = lasting('stuck_' + a, True, cfg['limApp'])
        if m:
            alert('stuck_' + a, f'{a} keeps your Mac busy', f'It has used a full processor core for {m} minutes. If you are not using it, quit it.', 360)
    if cfg['limHeat'] and ((level or 0) >= 2 or (limit or 100) < 90):
        alert('throttle', 'Your Mac is hot', 'macOS is slowing it down to cool off. Give it some air or close heavy apps.', 180)
    elif cfg['limHeat'] > 1 and (sysd['chipC'] or 0) >= cfg['limHeat']:
        alert('chip', f"Chip over your limit of {cfg['limHeat']} \u00b0C", f"{sysd['chipC']:.0f} \u00b0C on average in the last check. Busiest: {next(iter(sysd['topCpu']), '?')}.", 60)
    if dk and cfg['limDisk'] and (dk[0]['free'] < 10 or dk[0]['free'] / dk[0]['size'] < 0.08):
        alert('disk_mac', 'Disk almost full', f"Only {int(dk[0]['free'])} GB free. Free up some space.", 720)
    elif dk and cfg['limDisk'] > 1 and dk[0]['free'] < cfg['limDisk']:
        alert('disk_limit', f"Less than {cfg['limDisk']} GB free", f"{int(dk[0]['free'])} GB left on the disk, under the limit you set.", 1440)
    if cfg['limBat'] and bat and not bat.get('plugged') and bat['pct'] < cfg['limBat']:
        alert('battery_low', f"Battery below {cfg['limBat']}%", f"{bat['pct']}% left.", 120)
    if f.get('hasBattery') and battery_worn(f):
        alert('battery_worn', 'Battery is worn', f"It holds {f.get('maxPct') or '?'}% of what it did when new. Consider a battery service.", 30 * 1440)
    if max(tcp, udp) > 8000:
        alert('ports', 'Too many connections', f'TCP {tcp} / UDP {udp}. See Apps on the This Mac page.', 30)
    if cfg['scanEvery'] and (not memo.get('lastScan') or (now() - datetime.datetime.fromisoformat(memo['lastScan'])).total_seconds() >= (cfg['scanEvery'] - 1) * 60):
        memo['lastScan'] = now().isoformat()
        try:
            scan = net_scan()
        except Exception:
            log_error('device scan')
            scan = None
        if scan:
            rec['devicesOnline'] = sum(1 for d in scan['devices'] if d.get('online'))
            for nd in scan['newDevices']:
                alert('newdev_' + nd['mac'], 'New device on your network',
                      f"{nd.get('host') or 'Unknown device'} ({nd['ip']})" + (', private address: likely a phone or laptop' if nd.get('private') else ''), 10 ** 6)

    # --- 6. store it
    with closing(db()) as con, con:
        hour, day = stamp.strftime('%Y-%m-%d %H'), stamp.strftime('%Y-%m-%d')
        add_metrics(con, rec)
        down_app, up_app = data_by_app(got.get('net'), procs1)
        for dev, (d_rx, d_tx) in moved.items():
            if d_rx + d_tx <= 0.001:
                continue
            if dev == iface:
                nid = network_id(con, gw, 'wifi' if is_wifi else 'cable', (rec.get('wifi') or {}).get('ssid'))
                shares = share_out(max(0.0, d_rx - speed_mb), down_app, bw['seen'][0]), share_out(d_tx, up_app, bw['seen'][1])
                if speed_mb:
                    shares[0]['NetPulse speed checks'] = speed_mb
            else:                                                  # an adapter that is not the main one: count it, without guessing the app
                nid = network_id(con, None, 'cable', None)
                shares = {'(system)': d_rx}, {'(system)': d_tx}
            add_bytes(con, 'usage', hour, None, nid, d_rx, d_tx)
            for a in set(shares[0]) | set(shares[1]):
                a_rx, a_tx = shares[0].get(a, 0.0), shares[1].get(a, 0.0)
                if a_rx + a_tx >= 0.001:
                    add_bytes(con, 'app_hour', hour, a, nid, a_rx, a_tx)
                    add_bytes(con, 'app_day', day, a, nid, a_rx, a_tx)
        scale = max(1.0, min(span / watched_s, 2.0))               # the seconds between two checks count like the ones watched
        for a in set(biggest(cpu_s, 40, 0.1)) | set(biggest(ram_app, 25, 50)) | set(biggest(power_app, 25, 0.1)) | {a for a in mine if a in ram_app}:
            con.execute('INSERT INTO app_use VALUES(?,?,?,?,?) ON CONFLICT(day, app) DO UPDATE SET cpu = cpu + excluded.cpu, energy = energy + excluded.energy, mem = MAX(mem, excluded.mem)',
                        (day, a, round(cpu_s.get(a, 0) * scale, 2), round(power_app.get(a, 0) * span / 60, 2), round(ram_app.get(a, 0))))
        check_allowance(con, cfg, alert)
        if memo.get('daily') != day:                               # once a day
            memo['daily'] = day
            prune(con, cfg)
            trend = disk_trend(con, dk[0]['free'] if dk else None)
            if trend.get('fullInDays') and trend['fullInDays'] <= 14:
                alert('disk_soon', 'Disk is filling up', f"At this pace it is full in about {plural(trend['fullInDays'], 'day')}.", 3 * 1440)
    rec['alerts'] = fired
    save_json('alert-state.json', memo)
    rotate('netwatch.jsonl', 8 * 2 ** 20)
    append_line('netwatch.jsonl', json.dumps(rec, separators=(',', ':')))
    if time.time() - (os.path.getmtime(dpath('usage.json')) if os.path.exists(dpath('usage.json')) else 0) >= (cfg['usageEvery'] - 1) * 60:
        build_usage()

    # --- plain-text event log
    lines = [f"{o['start']}  INTERNET DOWN     {o['secs']:>4}s  cause: " + (link_word if o['router'] else 'internet provider (router was fine)') for o in outages]
    if speed:
        lines.append(f"{rec['t']}  SPEED CHECK       {speed['down']} Mbps ({speed['server']})")
    if ping['netLoss'] >= 5:
        lines.append(f"{rec['t']}  HIGH PACKET LOSS  {ping['netLoss']}% (router loss {ping['gwLoss']}%)")
    lines += [f"{rec['t']}  ALERT             {a['title']}: {a['body']}" for a in fired]
    rotate('events.log', 2 * 2 ** 20)
    for line in sorted(lines):
        append_line('events.log', line)
    return True


def loop():
    """Runs forever: a check every few minutes (your setting), none while paused or asleep."""
    init_db()
    last, boot = load_json('state.json', {}).get('time'), first_number(r'sec = (\d+)', sysctl('kern.boottime'))
    if last and boot and datetime.datetime.fromisoformat(last).timestamp() < boot - 60:
        record_sleep(datetime.datetime.fromisoformat(last).timestamp(), boot, 'off')
    watch = SleepWatch()
    watch.start()
    started = float('-inf')
    while True:
        cfg, t = get_config(), time.monotonic()
        woke = watch.woke > started
        if is_paused(cfg) or t - watch.woke < 20 or (not woke and t - started < cfg['interval'] * 60):     # 20 s after waking: let Wi-Fi reconnect first
            if is_paused(cfg):
                TOPS.stop()
            time.sleep(2)
            continue
        if not fully_awake():
            time.sleep(15)
            continue
        started = t
        try:
            cycle(WINDOW, watch)
        except Exception:
            log_error('check')
            time.sleep(10)


# ---------------------------------------------------------------- what the app reads
def read_records(cut, files=('netwatch.jsonl.old', 'netwatch.jsonl')):
    keep = []
    for name in files:
        try:
            with open(dpath(name)) as f:
                for line in f:
                    m = re.match(r'\{"t":"([\d\- :]{19})"', line)
                    if m and m.group(1) >= cut and line.rstrip().endswith('}'):
                        keep.append(line.strip())
        except FileNotFoundError:
            pass
    return keep


_data = {'key': None, 'body': b'', 'mtime': 0}
_data_lock = threading.Lock()


def data_json():
    """(body, time of the newest file). Put together when the app asks and kept in memory, so nothing is rewritten on disk every 2 minutes."""
    def stat(name):
        try:
            s = os.stat(dpath(name))
            return s.st_mtime, s.st_size
        except OSError:
            return 0, 0
    key = tuple(stat(n) for n in ('netwatch.jsonl', 'netwatch.jsonl.old', 'speedchecks.jsonl'))
    with _data_lock:
        if key != _data['key']:
            cut = ts(now() - datetime.timedelta(days=7))
            with closing(db()) as con:
                asleep = [{'from': r[0], 'to': r[1], 'kind': r[2]} for r in con.execute('SELECT start, stop, kind FROM asleep WHERE stop >= ? ORDER BY start', (cut,))]
            made = datetime.datetime.fromtimestamp(key[0][0]) if key[0][0] else now()
            head = json.dumps({'generatedAt': made.strftime('%Y-%m-%dT%H:%M:%S'), 'platform': 'mac', 'version': VERSION, 'computer': socket.gethostname().split('.')[0],
                               'dataDir': DATA_DIR, 'lines': [], 'events': [], 'asleep': asleep}, separators=(',', ':'))
            body = head[:-1] + ',"records":[' + ','.join(read_records(cut)) + '],"manual":[' + ','.join(read_records(cut, ('speedchecks.jsonl',))) + ']}'
            _data.update(key=key, body=body.encode(), mtime=int(max(k[0] for k in key)) or int(time.time()))
        return _data['body'], _data['mtime']


def disk_trend(con, free):
    """Where free space is heading: a straight line through the daily averages of the last 30 days."""
    rows = con.execute("SELECT substr(hour, 1, 10), SUM(total) / SUM(n) FROM metric WHERE key = 'disk' AND hour >= ? GROUP BY 1 ORDER BY 1",
                       ((now() - datetime.timedelta(days=30)).strftime('%Y-%m-%d'),)).fetchall()
    if len(rows) < 5:
        return {'days': len(rows)}
    xs = [datetime.date.fromisoformat(r[0]).toordinal() for r in rows]
    ys = [r[1] for r in rows]
    mx, my = mean(xs), mean(ys)
    slope = sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / sum((x - mx) ** 2 for x in xs)
    full = round(free / -slope) if free is not None and slope < -0.05 else None
    return {'days': len(rows), 'perDay': round(slope, 2), 'fullInDays': full if full is not None and full <= 365 else None}


def mac_page(rng):
    """Everything on the This Mac page that goes back further than the raw checks."""
    days, width = {'7d': (7, 13), '30d': (30, 13), '1y': (366, 10)}.get(rng, (1, 13))
    points = {}
    with closing(db()) as con:
        for t, key, avg, lo, hi in con.execute('SELECT substr(hour, 1, ?), key, SUM(total) / SUM(n), MIN(lo), MAX(hi) FROM metric WHERE hour >= ? GROUP BY 1, 2 ORDER BY 1',
                                               (width, (now() - datetime.timedelta(days=days)).strftime('%Y-%m-%d %H'))):
            points.setdefault(t, {}).update({key: round(avg, 2), key + 'Lo': round(lo, 2), key + 'Hi': round(hi, 2)})
        start, earlier = (now() - datetime.timedelta(days=d) for d in (days, 2 * days))
        before = {key: round(avg, 2) for key, avg, hours in con.execute('SELECT key, SUM(total) / SUM(n), COUNT(*) FROM metric WHERE hour >= ? AND hour < ? GROUP BY key',
                                                                        (earlier.strftime('%Y-%m-%d %H'), start.strftime('%Y-%m-%d %H'))) if hours >= days * 2.4}
        apps = {}
        for name, back in (('today', 0), ('7d', 6), ('30d', 29)):
            cut = (now() - datetime.timedelta(days=back)).strftime('%Y-%m-%d')
            rows = {r[0]: {'app': r[0], 'cpu': round(r[1]), 'energy': round(r[2], 1), 'mem': round(r[3]), 'data': 0.0}
                    for r in con.execute('SELECT app, SUM(cpu), SUM(energy), MAX(mem) FROM app_use WHERE day >= ? GROUP BY app', (cut,))}
            for a, mb in con.execute('SELECT app, SUM(rx + tx) FROM app_day WHERE day >= ? GROUP BY app', (cut,)):
                rows.setdefault(a, {'app': a, 'cpu': 0, 'energy': 0, 'mem': 0})['data'] = round(mb, 1)
            all_energy = sum(r['energy'] for r in rows.values()) or 1
            for r in rows.values():
                r['share'] = round(r['energy'] * 100 / all_energy, 1)
            keep = set()
            for k in ('cpu', 'energy', 'mem', 'data'):
                keep |= {r['app'] for r in sorted(rows.values(), key=lambda r: -r[k])[:12] if r[k] > 0}
            apps[name] = [r for a, r in rows.items() if a in keep]
        week = {}
        for hour, key, avg in con.execute("SELECT hour, key, total / n FROM metric WHERE hour >= ? AND key IN ('cpu', 'press', 'tchip', 'btemp')",
                                          ((now() - datetime.timedelta(days=6)).strftime('%Y-%m-%d'),)):
            week.setdefault(key, {})[hour] = round(avg, 1)
        dk = disks()
        trend = disk_trend(con, dk[0]['free'] if dk else None)
        nap = con.execute('SELECT start, stop, pct0, pct1 FROM asleep WHERE pct1 IS NOT NULL ORDER BY start DESC LIMIT 1').fetchone()
    f = load_json('facts.json', {})
    return {'points': [dict(v, t=t + (':00:00' if width == 13 else ' 12:00:00')) for t, v in points.items()], 'apps': apps, 'trend': trend, 'week': week, 'before': before, 'follow': followed(),
            'facts': dict({k: f.get(k) for k in ('hasBattery', 'condition', 'maxPct', 'cycles', 'smart', 'macos')}, worn=battery_worn(f)),
            'nap': {'from': nap[0], 'to': nap[1], 'before': nap[2], 'after': nap[3]} if nap else None}


def app_page(name):
    """One app, day by day for the last 30 days."""
    cut, days = (now() - datetime.timedelta(days=29)).strftime('%Y-%m-%d'), {}
    with closing(db()) as con:
        for d, cpu, mem, energy, all_energy in con.execute(
                'SELECT a.day, a.cpu, a.mem, a.energy, (SELECT SUM(energy) FROM app_use b WHERE b.day = a.day) FROM app_use a WHERE a.app = ? AND a.day >= ?', (name, cut)):
            days[d] = {'cpu': round(cpu), 'mem': round(mem), 'share': round(energy * 100 / all_energy, 1) if all_energy else 0}
        for d, mb in con.execute('SELECT day, SUM(rx + tx) FROM app_day WHERE app = ? AND day >= ? GROUP BY day', (name, cut)):
            days.setdefault(d, {})['data'] = round(mb, 1)
        first = con.execute('SELECT MIN(day) FROM app_use WHERE day >= ?', (cut,)).fetchone()[0]
    return {'app': name, 'days': [dict(v, d=d) for d, v in sorted(days.items())], 'since': first}


# ---------------------------------------------------------------- health check
def health_check():
    res = []

    def add(area, name, sev, detail, fix=None):
        res.append({'area': area, 'name': name, 'sev': sev, 'detail': detail, 'fix': fix})
    gw, iface, vpn = net_context()
    if not iface:
        add('Internet', 'Connection', 'crit', 'No active network connection.', 'reconnect')
        return res
    if iface == wifi_device():
        w = wifi_info()
        if w and w.get('signal') is not None:
            sev = 'good' if w['signal'] >= 70 else 'warn' if w['signal'] >= 50 else 'crit'
            add('Internet', 'Wi-Fi signal', sev, f"{w['signal']}% ({w['rssi']} dBm) on {w.get('band') or 'Wi-Fi'} channel {w.get('ch')}, {int(w['rx'] or 0)} Mbps link."
                + ('' if sev == 'good' else ' Move closer to the router.'), None if sev == 'good' else 'reconnect')
        else:
            add('Internet', 'Wi-Fi', 'good', f'Connected over Wi-Fi ({iface}). macOS gave no signal reading just now.')
    else:
        add('Internet', 'Connection type', 'good', f'Cable / adapter connection ({iface}).')
    if vpn:
        add('Internet', 'VPN', 'good', 'A VPN is on. Websites can load slower, and speed and ping include the VPN.')
    if gw:
        r = ping_summary(gw)
        sev = 'good' if r['loss'] == 0 and (r['avg'] or 99) < 10 else 'warn' if r['loss'] <= 10 and (r['avg'] or 99) < 40 else 'crit'
        add('Internet', 'Router', sev, f'The router ({gw}) is not answering.' if r['avg'] is None else f"Router answers in {r['avg']} ms (worst {r['max']} ms), {r['loss']:.0f}% lost.",
            None if sev == 'good' else 'reconnect')
    r = ping_internet()
    sev = 'good' if r['loss'] == 0 and (r['avg'] or 999) < 100 and (r['jit'] or 0) < 20 else 'warn' if r['loss'] <= 10 and (r['avg'] or 999) < 200 else 'crit'
    add('Internet', 'Internet', sev, 'The internet is not reachable right now.' if r['avg'] is None else f"Ping {r['avg']} ms, jitter {r['jit']} ms, {r['loss']:.0f}% lost.")
    srv = dns_servers()
    cur, pub = measure_dns(srv[0]) if srv else None, measure_dns('1.1.1.1')
    fast = bool(srv) and srv[0] in ('1.1.1.1', '8.8.8.8')
    if cur is None:
        add('Internet', 'DNS (website lookups)', 'crit', 'Website names could not be looked up.', 'flushdns' if fast else 'fastdns')
    elif cur < 150 or (pub and cur <= pub * 2):
        add('Internet', 'DNS (website lookups)', 'good', f"New websites are looked up in {cur} ms{' (fast DNS)' if fast else ''}.")
    else:
        add('Internet', 'DNS (website lookups)', 'warn', f'New websites take {cur} ms to look up through your router; fast DNS takes {pub} ms. Switching DNS makes new sites open faster.', 'fastdns')
    tcp, udp, *_ = connections()
    add('This Mac', 'Network connections', 'good' if max(tcp, udp) < 5000 else 'warn' if max(tcp, udp) < 12000 else 'crit', f'{tcp} TCP and {udp} UDP open.')
    cfg = get_config()
    try:
        age = (time.time() - os.path.getmtime(dpath('netwatch.jsonl'))) / 60
    except OSError:
        age = 999
    if is_paused(cfg):
        add('This Mac', 'NetPulse monitor', 'warn', 'Collection is paused. Resume it on the Data page.')
    else:
        add('This Mac', 'NetPulse monitor', 'good' if age < cfg['interval'] + 5 else 'crit',
            f'Running; last check {round(age)} min ago.' if age < cfg['interval'] + 5 else 'The background monitor has not written data for a while. Right after waking up, give it 3 minutes.')
    mem = memory()
    if mem['level']:
        add('This Mac', 'Memory', {'normal': 'good', 'warn': 'warn', 'critical': 'crit'}[mem['level']],
            f"{mem['usedGB']} of {mem['totalGB']} GB in use, {MEM_WORDS[mem['level']]}." + (f" {mem['swapGB']} GB moved to disk (swap)." if (mem['swapGB'] or 0) >= 0.1 else '')
            + ('' if mem['level'] == 'normal' else ' Close apps you are not using.'), None if mem['level'] == 'normal' else 'slow')
    cpu = cpu_now()
    if cpu is not None:
        add('This Mac', 'CPU', 'good' if cpu < 80 else 'warn' if cpu < 95 else 'crit', f'{cpu:.0f}% busy right now.', 'slow' if cpu >= 80 else None)
    level, limit = thermal()
    if level is not None:
        add('This Mac', 'Heat', ['good', 'good', 'warn', 'crit'][level], f'{THERMAL_WORDS[level]}.' + (' macOS slows the Mac down until it cools off.' if level >= 2 else ''))
    for d in disks():
        low = d['free'] < 20 or d['free'] / d['size'] < 0.1
        add('This Mac', 'Disk' if d['d'] == 'Macintosh HD' else f"Drive {d['d']}", 'good' if not low else 'warn' if d['free'] >= 8 or d['d'] != 'Macintosh HD' else 'crit',
            f"{int(d['free'])} GB free of {int(d['size'])} GB.", 'space' if low and d['d'] == 'Macintosh HD' else None)
    f = facts()
    if f.get('smart') and f['smart'] != 'Not Supported':
        ok = f['smart'] == 'Verified'
        add('This Mac', 'Disk health', 'good' if ok else 'crit', 'The disk reports no problems.' if ok else f"The disk reports: {f['smart']}. Back up your files now.")
    b = battery()
    if b:
        add('This Mac', 'Battery charge', 'good' if b['pct'] >= 20 or b['plugged'] else 'warn', f"{b['pct']}%, {b['state']}.")
        if f.get('maxPct'):
            worn = battery_worn(f)
            add('This Mac', 'Battery health', 'warn' if worn else 'good', f"Holds {f['maxPct']}% of its original charge" + (f" after {f['cycles']} charge cycles" if f.get('cycles') is not None else '')
                + ('. Consider a battery service.' if worn else '.'))
    days = uptime_days()
    if days is not None:
        add('This Mac', 'Last restart', 'good' if days < 14 else 'warn', f'{days:.1f} days ago' + ('. A restart now and then keeps macOS fast.' if days >= 14 else '.'))
    return res


# ---------------------------------------------------------------- quick fixes
def dns_mode():
    _, iface, _ = net_context()
    svc = service_for_device(iface or wifi_device())
    out = run(['networksetup', '-getdnsservers', svc])
    servers = [] if "aren't any" in out else [l.strip() for l in out.splitlines() if l.strip()]
    return {'adapter': svc, 'servers': servers or dns_servers()[:2], 'fast': any(s in ('1.1.1.1', '8.8.8.8') for s in servers)}


def done(ok, message, rows=None, nxt=None):
    return {'ok': bool(ok), 'message': message, 'rows': rows or [], 'next': {'id': nxt[0], 'label': nxt[1]} if nxt else None}


def admin_done(r, good, bad='macOS could not do that.'):
    return done(False, 'Cancelled. This one needs your Mac password.') if r is None else done(r, good if r else bad)


def set_fast_dns(on):
    _, iface, _ = net_context()
    svc = service_for_device(iface or wifi_device()).replace("'", "'\\''")
    cmd = (f"networksetup -setdnsservers '{svc}' 1.1.1.1 8.8.8.8 2606:4700:4700::1111 2001:4860:4860::8888" if on else f"networksetup -setdnsservers '{svc}' empty") \
        + '; dscacheutil -flushcache; killall -HUP mDNSResponder'
    return admin_done(admin_shell(cmd), 'Now using fast DNS (Cloudflare and Google). New websites should open faster.' if on else 'DNS is back to automatic (from your router).',
                      'macOS could not change the DNS setting.')


def wait_online(seconds=25):
    for i in range(seconds):
        time.sleep(1)
        if 'time=' in run(['ping', '-c', '1', '-W', '1000', '8.8.8.8' if i % 2 else '1.1.1.1'], timeout=3):
            return i + 1
    return None


def wifi_reconnect(fresh=False):
    dev = wifi_device()
    if not run(['ipconfig', 'getifaddr', dev]).strip() and 'Off' in run(['networksetup', '-getairportpower', dev]):
        return done(False, 'Wi-Fi is switched off on this Mac, so there is nothing to reconnect.')
    if fresh:
        ok = admin_shell(f'dscacheutil -flushcache; killall -HUP mDNSResponder; networksetup -setairportpower {dev} off; sleep 3; networksetup -setairportpower {dev} on')
        if not ok:
            return admin_done(ok, '')
    else:
        run(['networksetup', '-setairportpower', dev, 'off'])
        time.sleep(2)
        run(['networksetup', '-setairportpower', dev, 'on'])
    secs = wait_online()
    if secs is None:
        return done(False, "Wi-Fi was restarted, but the internet isn't back yet. Give it a few more seconds, then check the router.")
    w = wifi_info() or {}
    return done(True, f'Reconnected in about {secs + 2} seconds' + (f" ({w['signal']}% signal)." if w.get('signal') is not None else '.'))


def renew_ip():
    iface = net_context()[1] or wifi_device()
    if 'Manual' in run(['networksetup', '-getinfo', service_for_device(iface)]).split('\n')[0]:
        return done(False, 'This Mac uses a fixed address that someone set by hand, so NetPulse leaves it alone.')
    r = admin_shell(f'ipconfig set {iface} DHCP')
    if r:
        time.sleep(3)
    ip = run(['ipconfig', 'getifaddr', iface]).strip()
    return admin_done(r, f"The address was renewed{': ' + ip if ip else ''}.")


def running(app_path):
    return any(p[1].startswith(app_path + '/Contents/MacOS/') for p in processes().values())


def quit_app(app_path, wait_s=25):
    """Asks an app to quit the normal way, so it can still offer to save your work. True once it has closed."""
    same = f'u.path.js === {json.dumps(app_path)}'
    if '/Cryptexes/' in app_path:                                  # Safari: macOS runs it from another place than it says
        same = f'u.lastPathComponent.js === {json.dumps(os.path.basename(app_path))}'
    jxa('ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.runningApplications.js.forEach(function (a) { var u = a.bundleURL; '
        f'if (!u.isNil() && {same}) a.terminate; }}); "ok"')
    for _ in range(wait_s):
        if not running(app_path):
            return True
        time.sleep(1)
    return False


def restart_app(app_path, label, note):
    if not os.path.isdir(app_path):
        return done(False, f'{label} was not found in Applications.')
    if running(app_path) and not quit_app(app_path):
        return done(False, f'{label} did not close. It may be asking you something: check its window, then try again.')
    time.sleep(2)
    run(['open', '-g', app_path])
    time.sleep(4)
    return done(running(app_path), note if running(app_path) else f'{label} was closed but did not start again. Open it from Applications.')


def files_in(root, older_days=0, skip=lambda top: False):
    """(path, size) of ordinary files below a folder. Never follows links out of it."""
    cut = time.time() - older_days * 86400
    for folder, dirs, names in os.walk(root):
        if folder == root:
            dirs[:] = [d for d in dirs if not skip(d)]
            names = [n for n in names if not skip(n)]
        for n in names:
            p = os.path.join(folder, n)
            try:
                s = os.lstat(p)
            except OSError:
                continue
            if (s.st_mode & 0o170000) == 0o100000 and (not older_days or max(s.st_mtime, s.st_atime) < cut):
                yield p, s.st_blocks * 512


def delete_files(found):
    freed = count = 0
    for p, size in list(found):
        try:
            os.unlink(p)
            freed, count = freed + size, count + 1
        except OSError:
            pass
    return freed, count


CACHES, LOGS = os.path.join(HOME, 'Library/Caches'), os.path.join(HOME, 'Library/Logs')
BROWSERS = [('Microsoft Edge', '/Applications/Microsoft Edge.app', os.path.join(CACHES, 'Microsoft Edge')),
            ('Google Chrome', '/Applications/Google Chrome.app', os.path.join(CACHES, 'Google/Chrome'))]
TEAMS = '/Applications/Microsoft Teams.app'
TEAMS_DATA = [os.path.join(HOME, 'Library/Containers/com.microsoft.teams2/Data/Library'), os.path.join(HOME, 'Library/Group Containers/UBF8T346G9.com.microsoft.teams')]
CACHE_FOLDERS = {'Caches', 'Cache', 'Cache_Data', 'Code Cache', 'GPUCache', 'CacheStorage', 'ScriptCache', 'ShaderCache', 'GrShaderCache', 'DawnGraphiteCache', 'DawnWebGPUCache'}


def old_files():
    """Caches and logs nobody touched for 14 days. Apple's own and the browsers' caches are left out."""
    yield from files_in(CACHES, 14, lambda top: top.startswith(('com.apple.', 'CloudKit', 'Microsoft Edge', 'Google')))
    yield from files_in(LOGS, 14)


def teams_cache():
    if not os.path.isdir(TEAMS):
        return done(False, 'Microsoft Teams was not found in Applications.')
    was_open = running(TEAMS)
    if was_open and not quit_app(TEAMS):
        return done(False, 'Teams did not close. If you are in a call, finish it first, then try again.')
    freed = count = 0
    blocked = False
    for root in TEAMS_DATA:
        try:
            if os.path.isdir(root):
                os.listdir(root)
        except PermissionError:
            blocked = True
            continue
        for folder, dirs, _ in os.walk(root):
            for d in [d for d in dirs if d in CACHE_FOLDERS]:
                f, c = delete_files(files_in(os.path.join(folder, d)))
                freed, count = freed + f, count + c
                dirs.remove(d)
    if was_open:
        run(['open', '-g', TEAMS])
    if blocked and not count:
        return done(False, 'macOS did not let NetPulse into the Teams folder. Allow it when macOS asks, then try again.')
    return done(True, f'Teams cache cleared ({size_text(freed)}). You stay signed in.' + (' Teams is opening again; the first start is slower than usual.' if was_open else ''))


FINDER_HELP = 'macOS did not let NetPulse talk to the Finder. Allow it in System Settings, Privacy and Security, Automation.'


def bin_count():
    out = run(['osascript', '-e', 'tell application "Finder" to count items of trash'], timeout=60).strip()
    return int(out) if out.isdigit() else None


# ---------------------------------------------------------------- deep dives (read only)
def row(label, value, detail='', sev='info', share=None, app=False):
    return {'label': str(label), 'value': str(value), 'detail': detail, 'sev': sev, 'share': share, 'app': app}


SUGGESTED = {}                                                     # the one app "Why is my Mac slow?" may offer to quit


def dive_slow():
    a, t = processes(), time.monotonic()
    ticks = cpu_ticks()
    footprint, _ = top_sample(4)
    b, wall = processes(), time.monotonic() - t
    busy = cpu_between(ticks, cpu_ticks())
    busy = cpu_now() if busy is None else busy
    cpu = cpu_by_app(a, b)
    ram = sum_by_app(footprint or {k: v[3] for k, v in b.items()}, b)
    mem, (level, _), dk, up = memory(), thermal(), disks(), uptime_days()
    sev = {'normal': 'good', 'warn': 'warn', 'critical': 'crit'}.get(mem['level'], 'info')
    rows = [row('Processor', f'{busy or 0:.0f}%', 'in use right now', 'crit' if (busy or 0) >= 90 else 'warn' if (busy or 0) >= 70 else 'good'),
            row('Memory', f"{mem['usedGB']} GB", f"of {mem['totalGB']} GB, {MEM_WORDS.get(mem['level'], 'no pressure reading')}" + (f", {mem['swapGB']} GB on disk (swap)" if mem['swapGB'] else ''), sev)]
    if level:
        rows.append(row('Heat', THERMAL_WORDS[level], 'macOS slows down when it gets hot', 'warn' if level < 3 else 'crit'))
    cores = os.cpu_count() or 1
    rows += [row(k, f'{v * 100 / wall / cores:.0f}% CPU', 'processor', app=True) for k, v in biggest(cpu, 4, 0.01 * wall * cores).items()]
    rows += [row(k, size_text(v * 2 ** 20), 'memory', app=True) for k, v in biggest(ram, 4).items()]
    cause, hog = 'Nothing is overloaded at the moment.', None
    if (busy or 0) >= 70:
        hog = next(iter(biggest(cpu, 1)), None)
        cause = f'The processor is the bottleneck, mostly because of {hog}.'
    elif mem['level'] in ('warn', 'critical'):
        hog = next(iter(biggest(ram, 1)), None)
        cause = f'Memory is the bottleneck. {hog} uses the most.'
    elif level and level >= 2:
        hog, cause = next(iter(biggest(cpu, 1)), None), 'Your Mac is hot, so macOS slows it down.'
    elif dk and dk[0]['free'] < 15:
        cause = f"The disk is nearly full ({dk[0]['free']:.0f} GB free), which slows everything down."
    if up and up > 14:
        cause += f' The Mac has been on for {up:.0f} days; a restart often helps.'
    SUGGESTED.clear()
    path = next((bundle for p in b.values() if p[0] == hog for bundle in [app_bundle(p[1])] if bundle), None)
    if path:
        SUGGESTED.update(name=hog, path=path)
    return done(True, cause, rows, ('quitapp', f'Quit {hog}') if path else None)


def dive_hogs():
    procs = processes()
    down, up = data_by_app(nettop_use(6), procs)
    live = {a: (down.get(a, 0) + up.get(a, 0)) for a in set(down) | set(up)}
    rows = [row(a, f'{v * 8 / 6:.1f} Mbps', 'right now', app=True) for a, v in biggest(live, 4, 0.02).items()]
    with closing(db()) as con:
        past = con.execute('SELECT app, SUM(rx), SUM(tx) FROM app_hour WHERE hour >= ? GROUP BY app ORDER BY SUM(rx + tx) DESC',
                           ((now() - datetime.timedelta(hours=1)).strftime('%Y-%m-%d %H'),)).fetchall()
    total = sum(r[1] + r[2] for r in past)
    rows += [row('System and unattributed' if a == '(system)' else a, size_text((rx + tx) * 1e6), f'{size_text(rx * 1e6)} down, {size_text(tx * 1e6)} up', share=round((rx + tx) * 100 / total))
             for a, rx, tx in past[:8] if rx + tx >= 0.1]
    return done(True, f'{size_text(total * 1e6)} used since {(now() - datetime.timedelta(hours=1)).strftime("%H:00")}.' if total >= 0.1 else 'Almost nothing used the internet in the last hour.', rows)


def dive_route():
    gw = net_context()[0]
    rows, prev, worst = [], 0.0, (0, 'your router')
    for m in re.finditer(r'^\s*(\d+)\s+(\d+\.\d+\.\d+\.\d+)\s+([\d.]+) ms', run(['traceroute', '-n', '-w', '1', '-q', '1', '-m', '16', '1.1.1.1'], timeout=40), re.M):
        hop, ip, ms = m.group(1), m.group(2), float(m.group(3))
        private = re.match(r'(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)', ip)
        where = 'Your router' if ip == gw else 'Destination (Cloudflare)' if ip == '1.1.1.1' else 'Your internet provider' if private or int(hop) <= 3 else 'Wider internet'
        add = max(0.0, ms - prev)
        worst = max(worst, (add, where))
        rows.append(row(f'{hop}. {where}', f'{ms:.1f} ms', f'{ip}, adds {add:.0f} ms', 'crit' if add >= 60 else 'warn' if add >= 25 else 'good'))
        prev = max(prev, ms)
    return done(rows, f'Most of the delay ({worst[0]:.0f} ms) is added at: {worst[1]}.' if rows else 'No answer from any hop. The internet may be down.', rows)


def dive_wifi_channel():
    for item in airport_report().get('SPAirPortDataType', []):
        for iface in item.get('spairport_airport_interfaces', []):
            cur = iface.get('spairport_current_network_information')
            if not cur:
                continue
            mine, band = channel_of(str(cur.get('spairport_network_channel', '')))
            others = []
            for n in iface.get('spairport_airport_other_local_wireless_networks', []):
                ch, b = channel_of(str(n.get('spairport_network_channel', '')))
                rssi = first_number(r'(-?\d+)\s*dBm', str(n.get('spairport_signal_noise', '')))
                if ch and b == band:
                    others.append((ch, wifi_signal_pct(rssi) if rssi is not None else 30, n.get('_name') or ''))
            if not mine or not others:
                return done(True, 'No other networks were found on your band, or macOS did not share the list just now.', [row('Your network', f'channel {mine}', band or '', 'good')] if mine else [])
            if band == '2.4 GHz':                                  # channels overlap with their neighbours
                slots = {str(c): range(c - 3, c + 4) for c in (1, 6, 11)}
                home = min(slots, key=lambda s: abs(int(s) - mine))
            else:                                                  # blocks of four channels
                starts = [36, 52, 100, 116, 132, 149] if band == '5 GHz' else list(range(1, 222, 16))
                slots = {str(s): range(s, s + 16) for s in starts}
                home = next((s for s in slots if mine in slots[s]), None)
            load = {s: sum(o[1] for o in others if o[0] in r) for s, r in slots.items()}
            near = sorted((o for o in others if home and o[0] in slots[home]), key=lambda o: -o[1])
            best = min(load, key=load.get)
            rows = [row('Your network', f'channel {mine}', band or '', 'good')]
            rows += [row('Neighbour' if not name or 'redacted' in name else name, f'channel {ch}', f'{pct}% signal, shares your channel space', 'warn' if pct >= 50 else 'info') for ch, pct, name in near[:8]]
            msg = 'Your channel is clear. Nobody nearby is sharing it.' if not near else \
                f'{plural(len(near), "nearby network")} on your channel space, but you are already on the quietest option.' if load[best] >= load[home] else \
                f"{plural(len(near), 'nearby network')} on your channel space. In your router's Wi-Fi settings, try channel {best} if it is offered."
            return done(True, msg, rows)
    return done(False, 'This Mac is not on Wi-Fi.')


def dive_space():
    places = [('Downloads', '~/Downloads', 'Yours to sort through'), ('Bin', '~/.Trash', 'Use "Empty the Bin"'), ('App caches', '~/Library/Caches', 'Use "Clean up old files"'),
              ('iPhone backups', '~/Library/Application Support/MobileSync', 'Delete old ones in Storage settings'), ('Movies', '~/Movies', 'Yours to sort through'),
              ('Pictures', '~/Pictures', 'Includes your Photos library'), ('Apps', '/Applications', 'Remove apps you do not use'), ('Xcode files', '~/Library/Developer', 'Xcode rebuilds these'),
              ('Docker', '~/Library/Containers/com.docker.docker', 'Clean up inside Docker')]
    found, blocked = [], []

    def measure(p):
        path = os.path.expanduser(p[1])
        if not os.path.exists(path):
            return
        _, out, err = run_full(['du', '-skx', path], timeout=90)
        kb = out.split()[0] if out.split() else '0'
        if 'not permitted' in err and p[0] in ('Bin', 'iPhone backups', 'Downloads'):
            blocked.append(p[0])
        if kb.isdigit() and int(kb) > 50000:
            found.append((p[0], int(kb) * 1024, p[2]))
    with ThreadPoolExecutor(4) as ex:
        list(ex.map(measure, places))
    found.sort(key=lambda x: -x[1])
    rows = [row(n, size_text(b), d, 'warn' if b > 20e9 else 'info', share=round(b * 100 / found[0][1])) for n, b, d in found]
    snaps = len(re.findall(r'com\.apple\.TimeMachine', run(['tmutil', 'listlocalsnapshots', '/'])))
    if snaps:
        rows.append(row('Time Machine snapshots', snaps, 'kept on this disk; macOS deletes them when it needs the space'))
    for n in blocked:
        rows.append(row(n, 'not allowed', 'macOS keeps this folder closed to background tools', 'info'))
    d = disks()[0]
    with closing(db()) as con:
        trend = disk_trend(con, d['free'])
    msg = f"{d['free']:.0f} GB free of {d['size']:.0f} GB." + (f" At this pace it is full in about {plural(trend['fullInDays'], 'day')}." if trend.get('fullInDays') else '')
    return done(True, msg, rows, ('open-storage', 'Open Storage settings'))


def dive_crashes():
    cut, groups = time.time() - 7 * 86400, {}
    for folder in (os.path.join(HOME, 'Library/Logs/DiagnosticReports'), '/Library/Logs/DiagnosticReports'):
        try:
            names = os.listdir(folder)
        except OSError:
            continue
        for n in names:
            p = os.path.join(folder, n)
            try:
                when = os.path.getmtime(p)
            except OSError:
                continue
            if when < cut or not n.endswith(('.ips', '.crash', '.hang', '.spin', '.panic', '.diag')):
                continue
            app = re.split(r'[-_]\d{4}-\d\d-\d\d', n)[0]
            kind = 'stopped responding' if n.endswith(('.hang', '.spin')) else 'used far too much processor or disk' if n.endswith('.diag') else 'crashed'
            try:
                with open(p, errors='replace') as f:
                    app = json.loads(f.readline()).get('app_name') or app
            except (OSError, ValueError, AttributeError):
                pass
            if 'panic' in n.lower():
                app, kind = 'macOS', 'the whole Mac crashed and restarted'
            elif app.startswith('JetsamEvent'):
                app, kind = 'macOS', 'ran out of memory and closed apps'
            elif app.startswith(('Analytics', 'SiriSearchFeedback', 'log-power')):
                continue
            g = groups.setdefault((app, kind), [0, 0])
            g[0], g[1] = g[0] + 1, max(g[1], when)
    rows = [row(MAC_NAMES.get(a, a), f'{c}x', f"{k}, last {datetime.datetime.fromtimestamp(t).strftime('%b %d, %H:%M')}", 'crit' if c >= 5 or a == 'macOS' else 'warn')
            for (a, k), (c, t) in sorted(groups.items(), key=lambda x: -x[1][0])[:12]]
    return done(True, f'{plural(len(rows), "thing")} worth knowing from the last 7 days.' if rows else 'No crashes or freezes in the last 7 days.', rows)


def dive_startup():
    off = {m.group(1) for dom in (f'gui/{os.getuid()}', f'user/{os.getuid()}', 'system') for m in re.finditer(r'"([^"]+)"\s*=>\s*(?:disabled|true)', run(['launchctl', 'print-disabled', dom]))}
    code, out, _ = run_full(['osascript', '-e', 'tell application "System Events" to get name of every login item'], timeout=40)
    rows = [row(n.strip(), 'On', 'opens when you sign in') for n in out.strip().split(',') if n.strip()]
    if code != 0:
        rows.append(row('Apps that open at login', 'see settings', 'macOS did not share this list with NetPulse'))
    for folder, what in ((os.path.join(HOME, 'Library/LaunchAgents'), 'in the background, for you'), ('/Library/LaunchAgents', 'in the background, for everyone'), ('/Library/LaunchDaemons', 'in the background, with full rights')):
        try:
            names = sorted(os.listdir(folder))
        except OSError:
            continue
        for n in names:
            if not n.endswith('.plist'):
                continue
            try:
                with open(os.path.join(folder, n), 'rb') as f:
                    p = plistlib.load(f)
            except Exception:
                continue
            label, prog = str(p.get('Label') or n[:-6]), str(p.get('Program') or (p.get('ProgramArguments') or [''])[0])
            own = re.search(r'/([^/]+)\.app/', prog)
            name = 'NetPulse' if label.startswith('com.mstack360.netpulse') else own.group(1) if own else label
            rows.append(row(name, 'Off' if label in off or p.get('Disabled') is True else 'On', f'{what} ({label})', 'good' if label in off else 'info'))
    on = sum(1 for r in rows if r['value'] == 'On')
    return done(True, f'{plural(on, "item")} start with your Mac' + ('. Switching off the ones you do not need makes it faster.' if on > 12 else '.'), rows, ('open-login', 'Choose what starts'))


def dive_battery():
    b = battery()
    if not b:
        return done(True, 'This Mac has no battery.')
    f, det = facts(0), battery_details()
    if det['tempC'] is None:                                       # newer macOS keeps it only in the sensors
        det['tempC'] = (temperatures_once().get('battery') or [None])[0]
    worn = battery_worn(f)
    rows = [row('Charge', f"{b['pct']}%", b['state'], 'good' if b['pct'] >= 20 or b['plugged'] else 'warn')]
    if f.get('maxPct'):
        rows.append(row('Holds', f"{f['maxPct']}%", 'of the charge it held when new', 'warn' if worn else 'good'))
    if f.get('cycles') is not None:
        rows.append(row('Charge cycles', f['cycles'], 'most MacBook batteries are built for 1,000'))
    if det['tempC'] is not None:
        rows.append(row('Temperature', f"{det['tempC']:.0f} °C", 'above 40 °C wears it out faster', 'warn' if det['tempC'] >= 40 else 'good'))
    if det['watts'] is not None:
        rows.append(row('Power use', f"{det['watts']:.1f} W", 'right now'))
    with closing(db()) as con:
        nap = con.execute('SELECT start, stop, pct0, pct1 FROM asleep WHERE pct1 IS NOT NULL ORDER BY start DESC LIMIT 1').fetchone()
        apps = con.execute('SELECT app, energy FROM app_use WHERE day = ? AND energy > 0 ORDER BY energy DESC LIMIT 6', (now().strftime('%Y-%m-%d'),)).fetchall()
        total = con.execute('SELECT SUM(energy) FROM app_use WHERE day = ?', (now().strftime('%Y-%m-%d'),)).fetchone()[0]
    if nap:
        hours = (datetime.datetime.fromisoformat(nap[1]) - datetime.datetime.fromisoformat(nap[0])).total_seconds() / 3600
        lost = nap[2] - nap[3]
        rows.append(row('Lost while asleep', f'{lost}%', f'in {hours:.1f} hours, last time on battery', 'warn' if hours >= 1 and lost / hours > 2 else 'good'))
    rows += [row(a, f'{e * 100 / total:.0f}%', "of today's app energy", share=round(e * 100 / total)) for a, e in apps if total]
    return done(True, 'Your battery is worn. Consider a battery service.' if worn else 'Your battery is in good shape.' if f.get('maxPct') else 'macOS did not share the battery health just now.', rows)


def dive_awake():
    who = {}
    for m in re.finditer(r'pid \d+\(([^)]+)\):.*?(\d+):(\d+):\d+ (\w+) named: "([^"]*)"', run(['pmset', '-g', 'assertions'])):
        name, hours, minutes, kind, why = m.groups()
        if 'Sleep' in kind and name != 'powerd':
            who.setdefault(MAC_NAMES.get(name, name), (int(hours) * 60 + int(minutes), kind, why))
    rows = [row(n, f'{t // 60} h {t % 60} min' if t >= 60 else f'{t} min', ('keeps the screen on' if 'Display' in k else 'keeps the Mac awake') + (f': {w}' if w else ''), 'warn' if t >= 120 else 'info')
            for n, (t, k, w) in sorted(who.items(), key=lambda x: -x[1][0])]
    return done(True, f'{plural(len(rows), "app")} stopping your Mac from going to sleep.' if rows else 'Nothing is keeping your Mac awake.', rows)


def dive_updates():
    code, out, err = run_full(['softwareupdate', '-l'], timeout=150)
    rows = [row(m.group(1), m.group(2) or '', 'needs a restart' if 'restart' in m.group(0).lower() else '', 'warn') for m in re.finditer(r'Title: ([^,]+), Version: ([^,]*),[^\n]*', out)]
    if rows:
        return done(True, f'{plural(len(rows), "update")} waiting.', rows, ('open-update', 'Open Software Update'))
    if code is None or 'No new software' not in out + err:
        return done(False, 'Apple did not answer in time. Try again later, or look in Software Update.', None, ('open-update', 'Open Software Update'))
    return done(True, f"macOS {run(['sw_vers', '-productVersion']).strip()} is up to date.")


def dive_full_test():
    try:
        j = json.loads(run(['networkQuality', '-c'], timeout=90))
    except ValueError:
        return done(False, "Apple's speed test did not finish. It needs macOS 12 or newer and a working connection.")
    rows = [row('Download', f"{(j.get('dl_throughput') or 0) / 1e6:.0f} Mbps"), row('Upload', f"{(j.get('ul_throughput') or 0) / 1e6:.0f} Mbps")]
    rpm = j.get('responsiveness')
    if rpm:
        word, sev = ('High: calls stay smooth during downloads', 'good') if rpm >= 1000 else ('Medium', 'info') if rpm >= 200 else ('Low: calls stutter while something downloads', 'warn')
        rows.append(row('Responsiveness', f'{rpm:.0f} RPM', word, sev))
    if j.get('base_rtt'):
        rows.append(row('Ping', f"{j['base_rtt']:.0f} ms", 'with nothing else going on'))
    return done(True, "Measured with Apple's own full speed test.", rows)


def dive_ports():
    tcp, udp, _, ta, ua, _ = connections()
    both = {k: ta.get(k, 0) + ua.get(k, 0) for k in set(ta) | set(ua)}
    return done(True, f'{tcp + udp:,} connections open now.', [row(k, v, 'connections', app=True) for k, v in biggest(both, 8).items()])


# ---------------------------------------------------------------- the fixed list of actions: nothing else can ever run
def act_finder():
    run(['killall', 'Finder'])
    run(['killall', 'Dock'])
    return done(True, 'Finder and the Dock were restarted.')


def act_printer():
    jobs = len(run(['lpstat', '-o']).splitlines())
    if not jobs:
        return done(True, 'There are no waiting print jobs.')
    run(['cancel', '-a'])
    if run(['lpstat', '-o']).strip():
        return admin_done(admin_shell('cancel -a'), f'{plural(jobs, "print job")} cleared. Print your document again.')
    return done(True, f'{plural(jobs, "print job")} cleared. Print your document again.')


def act_browser_preview():
    rows = [row(n, size_text(sum(s for _, s in files_in(c))), 'open now: quit it first' if running(a) else 'closed, can be cleared', 'warn' if running(a) else 'good') for n, a, c in BROWSERS if os.path.isdir(c)]
    if not rows:
        return done(True, 'No Edge or Chrome cache was found.')
    ready = any(r['sev'] == 'good' for r in rows)
    return done(True, 'Bookmarks, passwords and sign-ins stay. Pages load a little slower the first time.' if ready else 'Quit your browser first, then try again.', rows, ('browserclean', 'Clear now') if ready else None)


def act_browser_clean():
    freed, names = 0, []
    for n, a, c in BROWSERS:
        if os.path.isdir(c) and not running(a):
            freed += delete_files(files_in(c))[0]
            names.append(n)
    return done(names, f"Cleared {size_text(freed)} from {' and '.join(names)}." if names else 'The browser is open. Quit it first.')


def act_clean_preview():
    found = list(old_files())
    size = sum(s for _, s in found)
    if size < 1e6:
        return done(True, 'Nothing worth cleaning: there are almost no old files.')
    return done(True, f'{plural(len(found), "cache and log file")} not used for 14 days take up {size_text(size)}. Apps make new ones when they need them.', None, ('cleanup', f'Delete {size_text(size)}'))


def act_cleanup():
    freed, count = delete_files(old_files())
    return done(True, f'Deleted {plural(count, "old file")} and freed {size_text(freed)}.')


def act_bin_preview():
    n = bin_count()
    if n is None:
        return done(False, FINDER_HELP)
    return done(True, f'{plural(n, "item")} in the Bin. Emptying it cannot be undone.', None, ('binempty', f'Delete {plural(n, "item")} for good')) if n else done(True, 'The Bin is already empty.')


def act_bin_empty():
    code, _, _ = run_full(['osascript', '-e', 'with timeout of 600 seconds', '-e', 'tell application "Finder" to empty trash', '-e', 'end timeout'], timeout=620)
    return done(code == 0, 'The Bin is empty.' if code == 0 else 'The Bin was not emptied. The Finder may have asked you something, or a file is in use.')


def act_quit():
    if not SUGGESTED:
        return done(False, 'Run "Why is my Mac slow?" again first.')
    ok = quit_app(SUGGESTED['path'])
    return done(ok, f"{SUGGESTED['name']} was closed." if ok else f"{SUGGESTED['name']} is still open. It may be asking whether to save your work.")


def opens(url, what):
    return lambda: done(run_full(['open', url])[0] == 0, f'Opened {what}.')


ACTIONS = [
    {'id': 'reconnect', 'group': 'Internet', 'title': 'Reconnect Wi-Fi', 'button': 'Reconnect', 'desc': 'Turns Wi-Fi off and on again. Fixes most stuck connections.', 'do': wifi_reconnect,
     'confirm': 'Reconnect Wi-Fi now? The internet, calls and remote sessions pause for about 10 seconds.'},
    {'id': 'freshwifi', 'group': 'Internet', 'title': 'Fresh start for Wi-Fi', 'button': 'Start fresh', 'desc': 'Clears old lookups, restarts Wi-Fi and gets a new address in one go.', 'admin': True,
     'do': lambda: wifi_reconnect(True), 'confirm': 'Restart Wi-Fi from scratch now? The internet pauses for about 15 seconds.'},
    {'id': 'flushdns', 'group': 'Internet', 'title': 'Clear DNS cache', 'button': 'Clear', 'desc': 'For websites that will not load or open the wrong page.', 'admin': True,
     'do': lambda: admin_done(admin_shell('dscacheutil -flushcache; killall -HUP mDNSResponder'), 'DNS cache cleared. Websites will be looked up fresh.', 'Could not clear the DNS cache.')},
    {'id': 'fastdns', 'group': 'Internet', 'title': 'Fast DNS', 'button': 'Turn on', 'desc': 'Looks up websites through Cloudflare and Google instead of your router.', 'admin': True, 'undo': 'autodns', 'do': lambda: set_fast_dns(True)},
    {'id': 'renewip', 'group': 'Internet', 'title': 'Get a new IP address', 'button': 'Renew', 'desc': 'For "no internet" or IP conflict messages.', 'admin': True, 'do': renew_ip,
     'confirm': 'Renew the IP address now? The internet pauses for a few seconds.'},
    {'id': 'finder', 'group': 'Mac', 'title': 'Restart Finder and Dock', 'button': 'Restart', 'desc': 'For a frozen Dock, menu bar or Finder window.', 'do': act_finder,
     'confirm': 'Restart Finder and the Dock? Open Finder windows will close.'},
    {'id': 'audio', 'group': 'Mac', 'title': 'Fix sound', 'button': 'Restart', 'desc': 'Restarts the sound system when there is no sound.', 'admin': True,
     'do': lambda: admin_done(admin_shell('killall coreaudiod'), 'Sound was restarted. If you still hear nothing, check the selected output.')},
    {'id': 'printer', 'group': 'Mac', 'title': 'Unstick printer', 'button': 'Clear', 'desc': 'Clears stuck print jobs.', 'do': act_printer, 'confirm': 'Clear all waiting print jobs?'},
    {'id': 'clock', 'group': 'Mac', 'title': 'Sync the clock', 'button': 'Sync', 'desc': 'For sign-in and certificate errors caused by a wrong clock.', 'admin': True,
     'do': lambda: admin_done(admin_shell('/usr/bin/sntp -sS time.apple.com'), f'The clock was synced: {now().strftime("%H:%M:%S")}.', 'No time server answered.')},
    {'id': 'onedrive', 'group': 'Mac', 'title': 'Restart OneDrive', 'button': 'Restart', 'desc': 'For files stuck on "syncing". Nothing is deleted or downloaded again.',
     'do': lambda: restart_app('/Applications/OneDrive.app', 'OneDrive', 'OneDrive was restarted and is checking your files again.')},
    {'id': 'outlook', 'group': 'Mac', 'title': 'Restart Outlook', 'button': 'Restart', 'desc': 'For mail that does not arrive or a search that hangs. Your mail stays.',
     'do': lambda: restart_app('/Applications/Microsoft Outlook.app', 'Outlook', 'Outlook was restarted.'), 'confirm': 'Close and reopen Outlook? Save any open draft first.'},
    {'id': 'teamscache', 'group': 'Mac', 'title': 'Clear Teams cache', 'button': 'Clear', 'desc': 'For a slow, blank or looping Teams. Closes and reopens it.', 'do': teams_cache,
     'confirm': 'Close Teams and clear its cache? Do not do this during a call. Your chats and files are safe.'},
    {'id': 'browserpreview', 'group': 'Mac', 'title': 'Clear browser cache', 'button': 'Check', 'desc': 'Edge and Chrome, for pages that look broken or old. Shows the size first.', 'do': act_browser_preview},
    {'id': 'cleanpreview', 'group': 'Mac', 'title': 'Clean up old files', 'button': 'Check', 'desc': 'Old caches and logs. Shows how much can go first. Only files unused for 14 days.', 'do': act_clean_preview},
    {'id': 'binpreview', 'group': 'Mac', 'title': 'Empty the Bin', 'button': 'Check', 'desc': 'Shows how much is in it first.', 'do': act_bin_preview},
    {'id': 'slow', 'group': 'Deep dives', 'title': 'Why is my Mac slow?', 'button': 'Look', 'desc': 'Processor, memory and heat right now, and which app is behind it.', 'do': dive_slow},
    {'id': 'hogs', 'group': 'Deep dives', 'title': 'Who is using my internet?', 'button': 'Look', 'desc': 'Data used by each app, right now and in the last hour.', 'do': dive_hogs},
    {'id': 'route', 'group': 'Deep dives', 'title': 'Where is the delay?', 'button': 'Trace', 'desc': 'Follows your connection hop by hop: home, provider or beyond.', 'do': dive_route},
    {'id': 'wifichan', 'group': 'Deep dives', 'title': 'Is my Wi-Fi channel crowded?', 'button': 'Scan', 'desc': 'Neighbouring networks on your channel, and a quieter one to try.', 'do': dive_wifi_channel},
    {'id': 'ports', 'group': 'Deep dives', 'title': 'Who is holding connections?', 'button': 'Look', 'desc': 'Apps with the most open connections.', 'do': dive_ports},
    {'id': 'fulltest', 'group': 'Deep dives', 'title': 'Full speed test', 'button': 'Test', 'desc': "Apple's own test: download, upload and how calls hold up.", 'do': dive_full_test,
     'confirm': 'Run a full speed test? It fills your connection for about 20 seconds and can use several hundred MB. Not during a call.'},
    {'id': 'space', 'group': 'Deep dives', 'title': 'What is filling my disk?', 'button': 'Look', 'desc': 'Sizes of the usual suspects, and when the disk will be full.', 'do': dive_space},
    {'id': 'battery', 'group': 'Deep dives', 'title': 'How is my battery?', 'button': 'Look', 'desc': 'Wear, temperature, what uses it and what it loses while asleep.', 'do': dive_battery},
    {'id': 'awake', 'group': 'Deep dives', 'title': 'What keeps my Mac awake?', 'button': 'Look', 'desc': 'Apps that stop it from going to sleep.', 'do': dive_awake},
    {'id': 'errors', 'group': 'Deep dives', 'title': 'What has been crashing?', 'button': 'Look', 'desc': 'App crashes and freezes from the last 7 days.', 'do': dive_crashes},
    {'id': 'startup', 'group': 'Deep dives', 'title': 'What starts with my Mac?', 'button': 'Look', 'desc': 'Apps and background helpers that start by themselves.', 'do': dive_startup},
    {'id': 'updates', 'group': 'Deep dives', 'title': 'Is my Mac up to date?', 'button': 'Check', 'desc': 'Asks Apple for waiting updates. Can take a minute.', 'do': dive_updates},
    # reached from a result or as the undo of another action
    {'id': 'autodns', 'title': 'Automatic DNS', 'hidden': True, 'do': lambda: set_fast_dns(False)},
    {'id': 'browserclean', 'title': 'Clear browser cache', 'hidden': True, 'do': act_browser_clean},
    {'id': 'cleanup', 'title': 'Clean up old files', 'hidden': True, 'do': act_cleanup},
    {'id': 'binempty', 'title': 'Empty the Bin', 'hidden': True, 'do': act_bin_empty},
    {'id': 'quitapp', 'title': 'Quit app', 'hidden': True, 'do': act_quit},
    {'id': 'open-storage', 'title': 'Storage settings', 'hidden': True, 'do': opens('x-apple.systempreferences:com.apple.settings.Storage', 'Storage settings')},
    {'id': 'open-login', 'title': 'Login items', 'hidden': True, 'do': opens('x-apple.systempreferences:com.apple.LoginItems-Settings.extension', 'Login Items in System Settings')},
    {'id': 'open-update', 'title': 'Software Update', 'hidden': True, 'do': opens('x-apple.systempreferences:com.apple.Software-Update-Settings.extension', 'Software Update')}]
QUIET = ('browserpreview', 'cleanpreview', 'binpreview')           # only look, so they do not belong in the event log
JOBS, RUNNING = {}, {}


def start_action(act):
    item = next((a for a in ACTIONS if a['id'] == act), None)
    if not item:
        return None
    if act in RUNNING:
        return RUNNING[act]
    job = '%032x' % random.SystemRandom().getrandbits(128)
    for old in list(JOBS)[:-50]:
        JOBS.pop(old, None)
    JOBS[job], RUNNING[act] = {'state': 'running'}, job

    def work():
        try:
            res = item['do']()
        except Exception as e:
            log_error(f'action {act}')
            res = done(False, f'Something went wrong: {e}')
        JOBS[job] = dict(res, state='done', id=act, title=item['title'], t=now().strftime('%Y-%m-%dT%H:%M:%S'))
        RUNNING.pop(act, None)
        if item.get('group') != 'Deep dives' and act not in QUIET and not act.startswith('open-'):
            append_line('events.log', f"{ts()}  QUICK FIX         {item['title']}: {res['message']}")
    threading.Thread(target=work, daemon=True).start()
    return job


def action_list():
    fast = dns_mode()['fast']
    return [dict({k: v for k, v in a.items() if k not in ('hidden', 'do')}, admin=bool(a.get('admin')), **({'on': fast} if a['id'] == 'fastdns' else {})) for a in ACTIONS if not a.get('hidden')]


# ---------------------------------------------------------------- local web service
def speed_check_now():
    p = ping_internet(3)
    r, _ = speed_check()
    if not r:
        return None
    rec = {'t': ts(), 'down': r['down'], 'server': r['server'], 'ping': p['avg'], 'manual': True}
    append_line('speedchecks.jsonl', json.dumps(rec, separators=(',', ':')))
    return rec


_cache, _cache_lock = {}, threading.Lock()


def cached(key, ttl, fn):
    with _cache_lock:
        t, v = _cache.get(key, (float('-inf'), None))
        if time.monotonic() - t > ttl:
            v = fn()
            _cache[key] = (time.monotonic(), v)
        return v


_live_cpu = {'at': float('-inf'), 'ticks': None}


def live_cpu():
    """Processor load since the previous live reading."""
    last, _live_cpu['ticks'] = _live_cpu['ticks'], cpu_ticks()
    age, _live_cpu['at'] = time.monotonic() - _live_cpu['at'], time.monotonic()
    v = cpu_between(last, _live_cpu['ticks']) if 1 < age < 60 else cpu_now(0.5)
    return None if v is None else round(v)


def live_reading():
    """Quick reading for the live panel (called every 5 seconds): kept light on purpose."""
    gw, iface, _ = cached('route', 30, net_context)
    p = ping_internet(1)
    r = ping_summary(gw, 1) if gw else {'avg': None}
    w = cached('wifi', 10, wifi_fast) if iface and iface == cached('wdev', 300, wifi_device) else None
    return {'t': now().strftime('%Y-%m-%dT%H:%M:%S'), 'ping': round(p['avg']) if p['avg'] is not None else None,
            'router': round(r['avg']) if r['avg'] is not None else None, 'cpu': live_cpu(), 'ram': memory()['pct'], 'wifi': w.get('signal') if w else None}


class Thermometer:
    """Asks the helper process for temperatures. Three failures in a row and it stays quiet for an hour."""
    def __init__(self):
        self.proc, self.fails, self.quiet_until = None, 0, float('-inf')

    def read(self):
        if time.monotonic() < self.quiet_until:
            return {}
        try:
            if self.proc is None or self.proc.poll() is not None:
                self.proc = subprocess.Popen([sys.executable, os.path.abspath(__file__), 'sensors'], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                             stderr=subprocess.DEVNULL, env=ENV)
            self.proc.stdin.write(b'\n')
            self.proc.stdin.flush()
            if not select.select([self.proc.stdout], [], [], 4)[0]:
                raise ValueError('no answer')
            got = json.loads(self.proc.stdout.readline() or b'')
            self.fails = 0
            if not got:                                            # this Mac does not share them
                self.stop(3600)
            return got
        except (OSError, ValueError):
            self.fails += 1
            if self.fails == 3:
                log_error('temperatures', 'the helper process failed three times; it is tried again in an hour')
            self.stop(3600 if self.fails >= 3 else 5)
            return {}

    def stop(self, quiet_s):
        self.quiet_until = time.monotonic() + quiet_s
        if self.proc:
            self.proc.kill()
            try:
                self.proc.communicate(timeout=3)
            except subprocess.TimeoutExpired:
                pass
            self.proc = None


class TopWatch:
    """One top that keeps running and reports once per check (every 2 minutes), for energy and memory per app.
    Starting top costs about a second of processor time, every report after that a fifth of one, so this is far cheaper
    than a new top for every check. It ends by itself when NetPulse stops: its next report has nobody to go to."""
    EVERY = 120

    def __init__(self, every=None):
        self.proc, self.lock, self.last = None, threading.Lock(), (float('-inf'), {}, {})
        self.every = every or self.EVERY

    def start(self):
        if self.proc and self.proc.poll() is None:
            return
        r, w = os.pipe()                                           # an open input that never sends anything, as for nettop
        try:
            self.proc = subprocess.Popen(['top', '-l', '0', '-s', str(self.every), '-stats', 'pid,mem,power'], stdin=r, stdout=subprocess.PIPE,
                                         stderr=subprocess.DEVNULL, env=ENV)
        except OSError:
            self.proc = None
            return
        finally:
            os.close(r)
        threading.Thread(target=self.follow, args=(self.proc, w), daemon=True).start()

    def follow(self, proc, keep_open):
        """Reads the reports as they come. Each arrives in one piece; a short silence means it is complete."""
        fd, text, first = proc.stdout.fileno(), b'', True
        try:
            while True:
                if select.select([fd], [], [], 0.5)[0]:
                    chunk = os.read(fd, 1 << 16)
                    if not chunk:
                        break
                    text += chunk
                elif text:
                    mem, power = read_top_text(text.decode('utf-8', 'replace'), first)
                    if mem:
                        with self.lock:
                            self.last = (time.monotonic(), mem, power)
                    text, first = b'', False
        except (OSError, ValueError):
            pass
        finally:
            os.close(keep_open)

    def sample(self, wait, keep=True):
        """The newest report at the end of a check's window. A short top of its own if this one does not answer.
        keep: False when checks are more than 3 minutes apart. A short top of its own for each check then costs less."""
        if not keep:
            self.stop()
            return top_sample(max(5, wait // 2))
        self.start()
        time.sleep(max(0, wait))
        with self.lock:
            at, mem, power = self.last
        if mem and time.monotonic() - at < self.every + 15:
            return mem, power                                      # just started: energy follows from the next check on
        self.stop()
        return top_sample(5)

    def stop(self):
        if self.proc:
            self.proc.kill()
            try:
                self.proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                pass
            self.proc = None
        with self.lock:
            self.last = (float('-inf'), {}, {})                    # an old report must not count as new after a restart


TOPS = TopWatch()


class Live(threading.Thread):
    """Readings for the dashboards on the This Mac page: every 2 seconds while the page is open, every 15 seconds otherwise,
    so the last hour is already there when you open it. Kept in memory only."""
    DETAIL, HOUR = 330, 3600                                       # seconds kept with every reading, and as one point per 15 seconds

    def __init__(self):
        super().__init__(daemon=True)
        self.lock, self.wake, self.asked = threading.Lock(), threading.Event(), float('-inf')
        self.points, self.hour, self.batch, self.last, self.ok = [], [], [], None, True
        self.heat, self.kept, self.state = Thermometer(), {}, {}
        self.procs, self.snaps, self.apps, self.apps_at, self.apps_t, self.bundles = None, [], [], 0, float('-inf'), {}
        self.gone = []                                             # (time, app, MB) of processes that ended in the last minute
        self.top, self.top_t, self.tops = ({}, {}), float('-inf'), TopWatch(30)      # energy while the page is open: a top that reports every 30 seconds

    def watched(self):
        return time.monotonic() - self.asked < 12

    def run(self):
        while True:
            watched = self.watched()
            try:
                if watched or not is_paused(get_config()):
                    self.sample(watched)
                self.ok = True
            except Exception:
                if self.ok:                                        # once, not every 2 seconds
                    log_error('live readings')
                self.ok = False
            self.wake.wait(1 if self.ok and self.last and not self.points else 2 if watched else 15)
            if self.wake.is_set():
                self.wake.clear()
                time.sleep(0.5)

    def every(self, key, seconds, fn):
        """Slow or rarely changing readings: asked again only after some seconds."""
        at, v = self.kept.get(key, (float('-inf'), None))
        if time.monotonic() - at >= seconds:
            v = fn()
            self.kept[key] = (time.monotonic(), v)
        return v

    def sample(self, watched):
        single = None if (cores := core_ticks()) else cpu_ticks()
        cores, t, mem, disk = cores or ([single] if single else []), time.monotonic(), memory(), disk_counters()
        last, self.last = self.last, {'t': t, 'cores': cores, 'disk': disk, 'swap': mem['swapMoved']}
        if not watched:
            self.top, self.top_t = ({}, {}), float('-inf')         # energy is only measured while the page is open
            self.tops.stop()
        else:
            if not (self.tops.proc and self.tops.proc.poll() is None):
                threading.Thread(target=self.first_energy, daemon=True).start()      # the running top's first report has no energy yet
            self.tops.start()
            with self.tops.lock:
                at, top_mem, top_power = self.tops.last
            if top_mem and at > self.top_t:
                self.top, self.top_t = (top_mem, top_power or self.top[1]), at
        if t - self.apps_t >= (4 if watched else 30):
            self.read_apps()
        if not last or not 0.3 <= t - last['t'] <= 60:             # the first reading, or the first after a pause, is only a starting point
            return
        dt, p = t - last['t'], {'t': int(time.time() * 1000)}
        moved = [[(y - x) % 2 ** 32 for x, y in zip(a, b)] for a, b in zip(last['cores'], cores)]
        moved = [[d if d < 2 ** 31 else 0 for d in c] for c in moved]                           # idle time can step back a little between two readings
        total = sum(map(sum, moved))
        if total:
            user, system, _, nice = (sum(c[i] for c in moved) for i in range(4))
            p.update(u=r1((user + nice) * 100 / total), s=r1(system * 100 / total))
            if len(moved) > 1:
                p['c'] = [round((sum(c) - c[2]) * 100 / sum(c)) if sum(c) else 0 for c in moved]
        p.update(ram=mem['pct'], press=mem['pressure'], ml={'normal': 0, 'warn': 1, 'critical': 2}.get(mem['level']), swap=mem['swapGB'])
        if mem['swapMoved'] and last['swap']:
            p.update(si=r1(max(0.0, mem['swapMoved'][0] - last['swap'][0]) / dt), so=r1(max(0.0, mem['swapMoved'][1] - last['swap'][1]) / dt))
        if disk and last['disk']:
            p.update(dr=round(max(0.0, disk[0] - last['disk'][0]) / dt, 2), dw=round(max(0.0, disk[1] - last['disk'][1]) / dt, 2))
        p['gpu'], gpu_gb = self.every('gpu', 4 if watched else 60, gpu)
        heat = self.every('heat', 4 if watched else 15, self.heat.read)
        p.update({key: heat[part][0] for key, part in (('tchip', 'chip'), ('tgpu', 'gpu'), ('tssd', 'ssd')) if part in heat})
        level = heat_level()
        p['h'] = level if level is not None else self.every('level', 60, thermal_state)
        power, bat = self.every('power', 10 if watched else 60, lambda: (battery_details(), battery()))
        p.update(watts=power['watts'], btemp=power['tempC'] if power['tempC'] is not None else (heat.get('battery') or [None])[0], bat=bat['pct'] if bat else None)       # newer macOS keeps it only in the sensors
        if self.apps and t - self.apps_t < 35:
            p['a'] = max(((a['n'], a['cpu']) for a in self.apps), key=lambda x: x[1])
        p = {k: v for k, v in p.items() if v is not None}
        state = {'mem': dict(mem['parts'] or {}, total=mem['totalGB'], used=mem['usedGB'], level=mem['level']), 'kinds': self.every('kinds', 10 ** 9, core_kinds),
                 'ncpu': os.cpu_count(), 'load': r1(os.getloadavg()[0]), 'gpuGB': gpu_gb, 'heat': heat, 'bat': bat, 'saver': self.every('saver', 30 if watched else 120, low_power_mode),
                 'drives': self.every('drives', 30 if watched else 120, disks), 'moved': [round(v / 1000, 1) for v in disk] if disk else None, 'up': self.every('up', 300, uptime_days)}
        with self.lock:
            self.state = state
            if self.points and p['t'] < self.points[-1]['t'] - 60000:                         # the clock was set back: start again
                self.points, self.hour, self.batch = [], [], []
            self.points = [x for x in self.points if x['t'] > p['t'] - self.DETAIL * 1000] + [p]
            self.batch.append(p)
            if not self.hour or p['t'] - self.hour[-1]['t'] >= 14000:
                self.hour = [x for x in self.hour if x['t'] > p['t'] - self.HOUR * 1000] + [self.average(self.batch)]
                self.batch = []

    @staticmethod
    def average(batch):
        out = {'t': batch[-1]['t']}
        for k in {k for p in batch for k in p} - {'t', 'c', 'a'}:
            out[k] = round(mean([p[k] for p in batch if k in p]), 2)
        for k in ('h', 'ml'):                                      # levels: the worst one counts
            if k in out:
                out[k] = max(p[k] for p in batch if k in p)
        out['hi'] = r1(max(p.get('u', 0) + p.get('s', 0) for p in batch))
        tops = [p['a'] for p in batch if 'a' in p]
        if tops:
            out['a'] = max(tops, key=lambda a: a[1])
        return out

    def read_apps(self):
        """Processor, memory, disk and energy per app since the last time."""
        t, procs = time.monotonic(), processes()
        own = {pid: u for pid, u in ((pid, usage_of(pid)) for pid in procs) if u}
        before, self.procs = self.procs, (t, procs)
        self.snaps.append((t, {pid: u[1:] for pid, u in own.items()}))
        while len(self.snaps) > 2 and t - self.snaps[1][0] >= 60:  # compare with about a minute ago
            self.snaps.pop(0)
        if not before or not 0.5 <= t - before[0] <= 120:
            return
        ncpu, (since, old) = os.cpu_count() or 1, self.snaps[0]
        cpu = {a: v * 100 / (t - before[0]) / ncpu for a, v in cpu_by_app(before[1], procs).items()}
        mem = sum_by_app({pid: own[pid][0] if pid in own else self.top[0].get(pid, p[3]) for pid, p in procs.items()}, procs)
        part = min(1.0, 60 / max(1.0, t - since))
        disk = sum_by_app({pid: max(0.0, sum(u[1:]) - sum(old.get(pid, (0, 0)))) * part for pid, u in own.items()}, procs)
        if len(self.snaps) >= 2:                                   # a process that ended still used the disk in this minute
            prev = self.snaps[-2][1]
            self.gone = [g for g in self.gone if t - g[0] < 60] + [
                (t, before[1][pid][0], max(0.0, sum(u) - sum(old.get(pid, (0, 0)))) * part) for pid, u in prev.items() if pid not in own and pid in before[1]]
        for _, app, mb in self.gone:
            if mb > 0.05:
                disk[app] = disk.get(app, 0.0) + mb
        energy, count, bundles = sum_by_app(self.top[1], procs), {}, {}
        for app, path, _, _ in procs.values():
            count[app] = count.get(app, 0) + 1
            if app not in bundles:
                bundle = app_bundle(path)
                if bundle and path.startswith(bundle + '/Contents/MacOS/'):                    # the app itself is open, not only its widget or helper
                    bundles[app] = bundle
        rows = [{'n': a, 'cpu': round(cpu.get(a, 0), 1), 'mem': round(mem.get(a, 0)), 'disk': round(disk.get(a, 0), 1), 'energy': round(energy.get(a, 0), 1),
                 'k': count.get(a, 0), 'q': int(a in bundles)} for a in list(count) + [x for x in disk if x not in count and disk[x] >= 0.1]]
        with self.lock:
            self.apps, self.apps_at, self.apps_t, self.bundles = rows, int(time.time() * 1000), t, bundles

    def first_energy(self):
        """Energy within seconds of opening the page: one short top, until the running one has its own figures."""
        try:
            got = top_sample(4)
            if got[1] and not self.top[1]:
                self.top = got
        except Exception:
            log_error('energy per app')

    def glance(self, since):
        """The Overview: the readings already taken every 15 seconds. Unlike answer(), it does not ask for the faster ones, so an open Overview adds no work."""
        keys = ('t', 'u', 's', 'press', 'ml', 'swap', 'gpu', 'tchip', 'h', 'a')
        with self.lock:
            hour = self.hour + ([self.average(self.batch)] if self.batch else [])
            apps, st = self.apps, self.state
            out = {'now': int(time.time() * 1000), 'mem': st.get('mem'), 'load': st.get('load'), 'ncpu': st.get('ncpu'), 'bat': st.get('bat'), 'appsAt': self.apps_at,
                   'hour': [{k: p[k] for k in keys if k in p} for p in hour if p['t'] > since]}
        top = {a['n']: a for k in ('cpu', 'mem') for a in sorted(apps, key=lambda a: -a[k])[:8]}
        out['apps'] = [{'n': a['n'], 'cpu': a['cpu'], 'mem': a['mem']} for a in top.values()]
        return out

    def answer(self, since, apps_since, hour):
        """What is new since the page last asked."""
        if not self.watched():
            self.asked = time.monotonic()
            self.wake.set()                                        # just opened: measure now, not in 15 seconds
        self.asked = time.monotonic()
        with self.lock:
            out = dict(self.state, now=int(time.time() * 1000), points=[p for p in self.points if p['t'] > since])
            if self.apps_at > apps_since:
                out.update(apps=self.apps, appsAt=self.apps_at)
            if hour:
                out['hour'] = self.hour + ([self.average(self.batch)] if self.batch else [])
        return out


LIVE = Live()


def close_app(name, force):
    """Quit or force quit from the app list. Only apps from the Applications folders that the sampler has just seen running."""
    path = LIVE.bundles.get(name)
    if not path:
        return done(False, f'{name} is not running any more.')
    if force:
        for pid, p in processes().items():
            if app_bundle(p[1]) == path and pid != os.getpid():
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
        for _ in range(10):
            if not running(path):
                break
            time.sleep(0.5)
        closed = not running(path)
    else:
        closed = quit_app(path, 15)
    append_line('events.log', f"{ts()}  {'FORCE QUIT       ' if force else 'QUIT APP         '} {name}: {'closed' if closed else 'still open'}")
    if closed:
        return done(True, f'{name} was closed.')
    return done(False, f'{name} is still open.' + ('' if force else ' It may be asking whether to save your work: look at its window.'))


def awake_for():
    """Seconds since the Mac last woke up, or None if it has not slept since it started."""
    woke = first_number(r'sec = (\d+)', sysctl('kern.waketime'))
    return round(time.time() - woke) if woke else None


def page(name, body):
    """The app's files are shared with Windows. The Mac service adds the Mac screens while serving them."""
    if name == 'index.html':
        text = body.decode('utf-8')
        text = text.replace('<html lang="en">', '<html lang="en" data-os="mac">', 1)
        text = text.replace('</head>', f'<link rel="stylesheet" href="/mac.css?v={VERSION}">\n</head>', 1)
        retry = 'setTimeout(function(){location.reload()},3000)'   # without the Mac part the page would be wrong, so try again
        return text.replace('</body>', f'<script src="/mac.js?v={VERSION}" onerror="{retry}"></script>\n</body>', 1).encode()
    if name == 'sw.js':                                            # its own cache name, so an update is picked up
        return re.sub(r"netpulse-v\d+", f'netpulse-mac-{VERSION}', body.decode('utf-8'), count=1).encode()
    return body


class Handler(BaseHTTPRequestHandler):
    last_action = {}
    lock = threading.Lock()

    def log_message(self, *args):
        pass

    def send(self, code, body=b'', ctype=None, headers=None):
        self.send_response(code)
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if ctype:
            self.send_header('Content-Type', ctype)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if body and self.command != 'HEAD':
            self.wfile.write(body)

    def json(self, code, obj):
        self.send(code, json.dumps(obj).encode(), 'application/json; charset=utf-8')

    def host_ok(self):
        host = (self.headers.get('Host') or '').split(':')[0]
        return host in ('localhost', '127.0.0.1')          # DNS-rebinding guard

    def guarded(self, fn):
        try:
            fn()
        except ConnectionError:
            pass                                                   # the page was closed
        except Exception:
            log_error(f'page {self.path}')
            try:
                self.json(500, {'error': 'NetPulse could not read that just now.'})
            except OSError:
                pass

    def do_GET(self):
        self.guarded(self.get)

    def do_POST(self):
        self.guarded(self.post)

    def get(self):
        if not self.host_ok():
            return self.send(403)
        path = self.path.split('?')[0]
        if path == '/api/live':
            return self.json(200, live_reading())
        if path == '/api/mac':
            m = re.search(r'[?&]range=(24h|7d|30d|1y)\b', self.path)
            return self.json(200, mac_page(m.group(1) if m else '24h'))
        if path == '/api/mac/app':
            return self.json(200, app_page(parse_qs(urlsplit(self.path).query).get('name', [''])[0]))
        if path == '/api/mac/live':
            num = {k: int(v) for k, v in re.findall(r'[?&](since|apps|hour)=(\d{1,15})', self.path)}
            return self.json(200, LIVE.answer(num.get('since', 0), num.get('apps', 0), num.get('hour')))
        if path == '/api/mac/glance':
            m = re.search(r'[?&]since=(\d{1,15})', self.path)
            return self.json(200, LIVE.glance(int(m.group(1)) if m else 0))
        if path == '/api/awake':
            return self.json(200, {'seconds': awake_for()})
        if path == '/api/devices':
            return self.json(200, visible_devices(load_json('devices.json', {'scannedAt': None, 'devices': []})))
        if path == '/api/alerts':
            return self.json(200, {'enabled': load_json('alerts-config.json', {'enabled': True}).get('enabled', True)})
        if path == '/api/config':
            return self.json(200, get_config())
        if path == '/api/actions':
            return self.json(200, {'actions': action_list()})
        if path == '/api/job':
            m = re.fullmatch(r'.*[?&]id=([0-9a-f]{32})', self.path)
            return self.json(200, JOBS.get(m.group(1), {'state': 'done', 'ok': False, 'message': 'The action stopped before it finished.'})) if m else self.json(400, {'error': 'bad request'})
        name = 'index.html' if path == '/' else path.lstrip('/')
        if name == 'data.json':
            body, mtime = data_json()
            ctype = 'application/json; charset=utf-8'
        else:
            f = dpath(name) if name == 'usage.json' else os.path.join(WEB_DIR, name)
            if name not in STATIC or not os.path.exists(f):
                return self.send(404, b'Not found', 'text/plain')
            with open(f, 'rb') as fh:
                body = page(name, fh.read())
            mtime, ctype = int(os.path.getmtime(f)), STATIC[name]
        hdr = {'Last-Modified': formatdate(mtime, usegmt=True)}
        try:
            if mtime <= parsedate_to_datetime(self.headers.get('If-Modified-Since') or '').timestamp():
                return self.send(304, headers=hdr)
        except (TypeError, ValueError, IndexError):
            pass
        if name == 'sw.js':
            hdr['Service-Worker-Allowed'] = '/'
        self.send(200, body, ctype, hdr)

    def post(self):
        if not self.host_ok():
            return self.send(403)
        if self.headers.get('X-NetPulse') != '1':
            return self.json(403, {'error': 'forbidden'})                 # blocks other websites
        path = self.path.split('?')[0]
        act = path[len('/api/'):] if path.startswith('/api/') else ''
        wait_s = 60 if act == 'speedcheck' else 0 if act in ('action', 'config', 'networks/name', 'mac/quit', 'mac/follow') else 5
        with self.lock:
            last = self.last_action.get(act, 0)
            if time.time() - last < wait_s:
                return self.json(429, {'error': 'Please wait a minute between speed checks.' if act == 'speedcheck' else 'Please wait a few seconds.'})
            self.last_action[act] = time.time()
        length = int(self.headers.get('Content-Length') or 0)
        body = {}
        if length:
            try:
                body = json.loads(self.rfile.read(min(length, 10000)) or b'{}')
            except Exception:
                body = {}
        if not isinstance(body, dict):
            body = {}
        if act == 'speedcheck':
            r = speed_check_now()
            return self.json(200, r) if r else self.json(502, {'error': 'The speed check servers did not respond. Is the internet down?'})
        if act == 'devices/scan':
            r = net_scan()
            return self.json(200, r) if r else self.json(500, {'error': 'Scan failed: no network connection.'})
        if act == 'devices/name':
            mac, label = str(body.get('mac', '')), str(body.get('label', '')).strip()
            if not re.fullmatch(r'[0-9A-F]{2}(-[0-9A-F]{2}){5}', mac) or len(label) > 40:
                return self.json(400, {'error': 'bad request'})
            return self.json(200, {'ok': set_device_label(mac, label)})
        if act == 'networks/name':
            old, new = str(body.get('old', '')), ' '.join(str(body.get('new', '')).split())
            if not old or not new or len(new) > 40:
                return self.json(400, {'error': 'bad request'})
            ok = rename_network(old, new)
            build_usage()
            return self.json(200, {'ok': ok})
        if act == 'mac/quit':
            return self.json(200, close_app(str(body.get('app', '')), body.get('force') is True))
        if act == 'mac/follow':
            names, err = follow(str(body.get('app', '')), body.get('on') is True)
            return self.json(400, {'error': err}) if err else self.json(200, {'follow': names})
        if act == 'check':
            return self.json(200, {'t': now().strftime('%Y-%m-%dT%H:%M:%S'), 'results': health_check()})
        if act == 'action':
            job = start_action(str(body.get('id', '')))
            return self.json(200, {'job': job}) if job else self.json(400, {'error': 'unknown action'})
        if act == 'config':
            cfg, err = set_config(body)
            return self.json(400, {'error': err}) if err else self.json(200, cfg)
        if act == 'usage/sync':
            build_usage()
            return self.json(200, {'ok': True})
        if act == 'alerts':
            on = bool(body.get('enabled'))
            save_json('alerts-config.json', {'enabled': on})
            return self.json(200, {'enabled': on})
        if act == 'alerts/test':
            return self.json(200, {'ok': notify('Test alert', 'Alerts are working. You will see messages like this when something needs attention.')})
        self.json(404, {'error': 'unknown action'})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128                                       # the default of 5 loses files when several pages open at once


def serve():
    init_db()
    build_usage()
    LIVE.start()
    Server(('127.0.0.1', PORT), Handler).serve_forever()


# ---------------------------------------------------------------- selftest
def selftest():
    """Tries every reading once. "EMPTY" means this Mac gave nothing usable. Also saved as selftest.txt."""
    print('This takes about 30 seconds.\n')
    procs = processes()

    def live_sample():
        s = Live()
        for _ in range(3):
            s.sample(True)
            time.sleep(1.5)
        s.read_apps()
        s.heat.stop(0)
        s.tops.stop()
        return {'points': s.points[-1:], 'apps': sorted(s.apps, key=lambda a: -a['cpu'])[:3], 'can be closed': len(s.bundles), 'state': s.state} if s.points and s.apps else None
    ctx = net_context()
    probes = [
        ('macOS version', lambda: run(['sw_vers', '-productVersion']).strip()), ('router, adapter, VPN', lambda: ctx if ctx[1] else None),
        ('router address (names the network)', lambda: router_mac(ctx[0])), ('adapter counters', counters), ('Wi-Fi, fast way', wifi_fast), ('Wi-Fi, slow way', wifi_slow),
        ('ping to the router', lambda: ping_summary(ctx[0], 3) if ctx[0] else None), ('ping to the internet', lambda: ping_internet(3)), ('DNS servers', dns_servers),
        ('speed check', lambda: speed_check()[0]), ('processor ticks', cpu_ticks), ('processor load', lambda: r1(cpu_now())), ('every core', lambda: (lambda c: f'{len(c)} cores, the first {c[0]}' if c else None)(core_ticks())),
        ('core types (Apple silicon only)', core_kinds), ('memory', lambda: memory() if memory()['pct'] is not None else None), ('where memory goes', lambda: memory()['parts']),
        ('memory pressure', lambda: memory()['level']), ('swap', lambda: memory()['swapGB']), ('processes', lambda: f'{len(procs)} found, for example {next(iter(procs.values()))[0]}' if procs else None),
        ('memory and energy per app', lambda: (lambda m, p: f'{len(m)} with memory, {len(p)} with energy, top energy {biggest(sum_by_app(p, procs), 3)}' if m and p else None)(*top_sample(3))),
        ('data per app', lambda: (lambda r: f'{len(r)} processes, top {sorted(r, key=lambda x: -x[2])[:2]}' if r else None)(nettop_use(5))),
        ('battery', battery), ('battery details', lambda: battery_details() if battery_details()['cycles'] is not None else None), ('battery and disk health', lambda: facts(0)),
        ('heat level', lambda: thermal()[0]), ('heat level, as apps see it', thermal_state), ('temperatures (Apple silicon only)', temperatures_once), ('processor speed limit (Intel Macs only)', lambda: thermal()[1]), ('graphics load', gpu_load), ('disks', disks), ('disk activity', lambda: disk_activity(3)), ('disk counters', disk_counters), ('memory and disk of one app', lambda: usage_of(os.getpid())), ('live dashboards', live_sample),
        ('fully awake', fully_awake), ('connections', lambda: connections(procs)[:2]), ('time awake', awake_for), ('uptime in days', lambda: r1(uptime_days()))]
    lines = [f'NetPulse {VERSION} selftest, {ts()}']
    with ThreadPoolExecutor(6) as ex:
        futs = [(name, ex.submit(fn)) for name, fn in probes]
        for name, f in futs:
            try:
                v = f.result()
                line = f'{"EMPTY" if v is None or v == "" or v == [] or v == {} else "OK   "}  {name}: {v}'
            except Exception as e:
                line = f'ERROR  {name}: {type(e).__name__}: {e}'
            print(line)
            lines.append(line)
    with open(dpath('selftest.txt'), 'w') as fh:
        fh.write('\n'.join(lines) + '\n')


if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'serve'
    if cmd == 'loop':
        loop()
    elif cmd == 'monitor':
        init_db()
        cycle(int(sys.argv[2]) if len(sys.argv) > 2 else WINDOW)
    elif cmd == 'serve':
        serve()
    elif cmd == 'check':
        init_db()
        for r in health_check():
            print(f"{r['sev'].upper():5} {r['name']}: {r['detail']}")
    elif cmd == 'selftest':
        selftest()
    elif cmd == 'sensors':
        sensors('once' in sys.argv[2:])
    elif cmd == 'version':
        print(VERSION)
    else:
        print(__doc__)
