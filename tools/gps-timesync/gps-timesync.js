'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const cp = require('child_process');

const VERSION = '1.2.1';
const CATALOG = '/etc/oap/someip/someip-interfaces.json';
const APPMGMT = '/usr/lib/oap-mainapp/src/AppManagement/AppManagement.js';
const SOMEIP_MOD = '/usr/lib/someip.node';
const RUN_DIR = '/run/gps-timesync';
const DATA_DIR = '/var/opt/gps-timesync';
const LOG_FILE = path.join(DATA_DIR, 'sync.log');
const LAST_GOOD_FILE = path.join(DATA_DIR, 'last-good-utc.json');
const STATUS_FILE = path.join(RUN_DIR, 'status.json');
const UPLINK_UIDS_DIR = '/var/opt/mgu-uplink/uids.d';
const TS_SOCK = '/run/iteriodev-tailscale/tailscaled.sock';
const TS_SERVICE = 'iteriodev-tailscale.service';
const DEFAULT_CLOCK_ENDPOINTS = [
  { host: '1.1.1.1', port: 80, path: '/' },
  { host: '1.0.0.1', port: 80, path: '/' }
];
const MIN_VALID_EPOCH_MS = Date.UTC(2025, 0, 1);
const MAX_VALID_EPOCH_MS = Date.UTC(2040, 0, 1);
const MAX_LOG = 128 * 1024;
const WATCHDOG_INTERVAL_MS = 1000;
const CHECK_INTERVAL_MS = 30000;
const GPS_ANCHOR_GRACE_MS = 10 * 60 * 1000;
const HTTP_RETRY_NO_ANCHOR_MS = 20000;
const HTTP_REFRESH_MS = 5 * 60 * 1000;
const LAST_GOOD_SAVE_INTERVAL_MS = 10 * 60 * 1000;
const SOMEIP_RETRY_MS = 60000;
const TS_KICK_COOLDOWN_MS = 180000;
const KOMBI_SYNC_COOLDOWN_MS = 30000;

function mkdirpNode8(dir) {
  if (fs.existsSync(dir)) return;
  const parent = path.dirname(dir);
  if (parent && parent !== dir && !fs.existsSync(parent)) {
    mkdirpNode8(parent);
  }
  try {
    fs.mkdirSync(dir);
  } catch (e) {
    if (!fs.existsSync(dir)) throw e;
  }
}

function log(msg) {
  const line = new Date().toISOString() + ' ' + msg + '\n';
  try {
    mkdirpNode8(path.dirname(LOG_FILE));
    let sz = 0;
    try { sz = fs.statSync(LOG_FILE).size; } catch (e) { /* ignore */ }
    if (sz + line.length > MAX_LOG) {
      try { fs.renameSync(LOG_FILE, LOG_FILE + '.1'); } catch (e) { /* ignore */ }
    }
    fs.appendFileSync(LOG_FILE, line);
  } catch (e) {
    /* ignore */
  }
}

function writeStatus(st) {
  try {
    mkdirpNode8(RUN_DIR);
    fs.writeFileSync(STATUS_FILE + '.tmp', JSON.stringify(st, null, 2) + '\n');
    fs.renameSync(STATUS_FILE + '.tmp', STATUS_FILE);
  } catch (e) {
    /* ignore */
  }
}

function loadLastGoodHttpUtc(filePath) {
  try {
    const raw = fs.readFileSync(filePath || LAST_GOOD_FILE, 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj.utcMs === 'number' && obj.utcMs >= MIN_VALID_EPOCH_MS && obj.utcMs <= MAX_VALID_EPOCH_MS) {
      return obj.utcMs;
    }
  } catch (e) {
    /* ignore */
  }
  return null;
}

function saveLastGoodHttpUtc(utcMs, filePath) {
  const target = filePath || LAST_GOOD_FILE;
  try {
    mkdirpNode8(path.dirname(target));
    fs.writeFileSync(target + '.tmp', JSON.stringify({ utcMs: utcMs, iso: new Date(utcMs).toISOString() }) + '\n');
    fs.renameSync(target + '.tmp', target);
  } catch (e) {
    /* ignore */
  }
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

function formatUtcDate(ms) {
  const d = new Date(ms);
  return d.getUTCFullYear() + '-' +
    pad2(d.getUTCMonth() + 1) + '-' +
    pad2(d.getUTCDate()) + ' ' +
    pad2(d.getUTCHours()) + ':' +
    pad2(d.getUTCMinutes()) + ':' +
    pad2(d.getUTCSeconds());
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function applyLinuxClock(utcMs, syncRtc) {
  const utcIso = formatUtcDate(utcMs);
  const epochStr = '@' + Math.floor(utcMs / 1000);
  const bins = ['/bin/date', '/usr/bin/date', 'date'];
  let updated = false;
  for (let i = 0; i < bins.length; i++) {
    const bin = bins[i];
    try {
      const r1 = cp.spawnSync(bin, ['-u', '-s', utcIso], { encoding: 'utf8', timeout: 3000 });
      if (r1 && r1.status === 0) {
        updated = true;
        break;
      }
      const r2 = cp.spawnSync(bin, ['-u', '-s', epochStr], { encoding: 'utf8', timeout: 3000 });
      if (r2 && r2.status === 0) {
        updated = true;
        break;
      }
    } catch (e) {
      /* try next binary */
    }
  }
  if (updated && syncRtc === true) {
    const hwBins = ['/sbin/hwclock', '/usr/sbin/hwclock'];
    for (let j = 0; j < hwBins.length; j++) {
      try {
        const hw = cp.spawnSync(hwBins[j], ['-w', '-u'], { encoding: 'utf8', timeout: 2000 });
        if (hw && hw.status === 0) break;
      } catch (e) {
        /* best effort */
      }
    }
  }
  return updated;
}

function discoverUplinkUids(uidsDir) {
  const dir = uidsDir || UPLINK_UIDS_DIR;
  const out = [];
  const pushUid = function (val) {
    if (val === null) {
      if (out.indexOf(null) < 0) out.push(null);
      return;
    }
    const n = Number(val);
    if (Number.isInteger(n) && n > 0 && out.indexOf(n) < 0) {
      out.push(n);
    }
  };
  const readUidFile = function (file) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      raw.split(/\s+/).forEach(function (tok) {
        if (/^\d+$/.test(tok)) pushUid(Number(tok));
      });
    } catch (e) {
      /* ignore */
    }
  };

  try {
    const entries = fs.readdirSync(dir).filter(function (n) {
      return n && n.charAt(0) !== '.';
    });
    const priority = ['mgu-updater', 'iteriodev-tailscale'];
    priority.forEach(function (name) {
      if (entries.indexOf(name) >= 0) {
        readUidFile(path.join(dir, name));
      }
    });
    entries.sort().forEach(function (name) {
      if (priority.indexOf(name) < 0) {
        readUidFile(path.join(dir, name));
      }
    });
  } catch (e) {
    /* uids.d missing */
  }

  [3910, 12990].forEach(pushUid);
  pushUid(null);
  return out.slice(0, 4);
}

function fetchHttpDateWithUidAsync(uid, endpoints, timeoutMs) {
  const eps = (Array.isArray(endpoints) && endpoints.length) ? endpoints : DEFAULT_CLOCK_ENDPOINTS;
  const perTimeout = (typeof timeoutMs === 'number' && timeoutMs > 0) ? timeoutMs : 2000;
  const script = [
    'var http=require("http");',
    'var eps=' + JSON.stringify(eps) + ';',
    'var t=' + perTimeout + ';',
    'var minMs=' + MIN_VALID_EPOCH_MS + ',maxMs=' + MAX_VALID_EPOCH_MS + ';',
    'var i=0;',
    'function next(){',
    '  if(i>=eps.length){process.exit(1);return;}',
    '  var e=eps[i++];',
    '  var done=false;',
    '  var req=http.request({host:e.host,port:e.port||80,path:e.path||"/",method:"HEAD"},function(res){',
    '    if(done)return;',
    '    var raw=res.headers&&res.headers.date;',
    '    res.resume();',
    '    var ms=raw?Date.parse(raw):NaN;',
    '    if(ms>=minMs&&ms<=maxMs){done=true;process.stdout.write(String(ms));process.exit(0);return;}',
    '    done=true;next();',
    '  });',
    '  req.setTimeout(t,function(){if(done)return;done=true;try{req.abort();}catch(err){}next();});',
    '  req.on("error",function(){if(done)return;done=true;next();});',
    '  req.end();',
    '}',
    'next();'
  ].join('');

  const spawnOpts = {
    stdio: ['ignore', 'pipe', 'ignore']
  };
  if (uid !== null && uid !== undefined && typeof process.getuid === 'function' && process.getuid() === 0) {
    spawnOpts.uid = uid;
    spawnOpts.gid = uid;
  }

  return new Promise(function (resolve) {
    let settled = false;
    let out = '';
    let child = null;
    let timer = null;
    const finish = function (val) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(val);
    };

    try {
      child = cp.spawn(process.execPath, ['-e', script], spawnOpts);
    } catch (e) {
      return finish(null);
    }

    timer = setTimeout(function () {
      try { if (child) child.kill(); } catch (e) { /* ignore */ }
      finish(null);
    }, (perTimeout * eps.length) + 1500);

    if (child.stdout) {
      child.stdout.on('data', function (chunk) {
        out += chunk.toString('utf8');
      });
    }
    child.on('error', function () { finish(null); });
    child.on('exit', function (code) {
      if (code === 0 && out) {
        const ms = Number(out.trim());
        if (!Number.isNaN(ms) && ms >= MIN_VALID_EPOCH_MS && ms <= MAX_VALID_EPOCH_MS) {
          return finish(ms);
        }
      }
      return finish(null);
    });
    return undefined;
  });
}

async function fetchHttpUtcAsync(opts) {
  const o = opts || {};
  const uids = discoverUplinkUids(o.uidsDir);
  for (let i = 0; i < uids.length; i++) {
    const ms = await fetchHttpDateWithUidAsync(uids[i], o.endpoints, o.timeoutMs);
    if (ms !== null) return ms;
  }
  return null;
}

function computeAnchoredUtcMs(anchor, hrNow) {
  if (!anchor || typeof anchor.utcMs !== 'number' || !Array.isArray(anchor.hr)) {
    return null;
  }
  let diffSec = 0;
  let diffNsec = 0;
  if (Array.isArray(hrNow)) {
    diffSec = hrNow[0] - anchor.hr[0];
    diffNsec = hrNow[1] - anchor.hr[1];
  } else {
    const delta = process.hrtime(anchor.hr);
    diffSec = delta[0];
    diffNsec = delta[1];
  }
  const elapsedMs = (diffSec * 1000) + Math.round(diffNsec / 1e6);
  return anchor.utcMs + Math.max(0, elapsedMs);
}

function validateGpsAgainstHttp(gpsMs, httpExpectedMs, lastGoodHttpUtcMs) {
  if (httpExpectedMs !== null && httpExpectedMs !== undefined && Math.abs(gpsMs - httpExpectedMs) > 10 * 60 * 1000) {
    return { ok: false, reason: 'gps_skewed_vs_http' };
  }
  if (lastGoodHttpUtcMs !== null && lastGoodHttpUtcMs !== undefined && gpsMs < lastGoodHttpUtcMs - 86400 * 1000) {
    return { ok: false, reason: 'gps_older_than_persisted_http' };
  }
  return { ok: true };
}

function setAnchor(state, utcMs, source) {
  const hr = process.hrtime();
  if (source !== 'gps' && state.anchor && state.anchor.source === 'gps') {
    const gpsAgeMs = computeAnchoredUtcMs({ utcMs: 0, hr: state.anchor.hr }, hr);
    if (gpsAgeMs !== null && gpsAgeMs < GPS_ANCHOR_GRACE_MS) {
      const existingExpected = computeAnchoredUtcMs(state.anchor, hr);
      if (existingExpected !== null && Math.abs(existingExpected - utcMs) <= 10 * 60 * 1000) {
        return false;
      }
    }
  }
  state.anchor = { utcMs: utcMs, hr: hr, source: source || 'http' };
  return true;
}

function queryTailscaleRunning(sockPath) {
  const sock = sockPath || TS_SOCK;
  return new Promise(function (resolve) {
    let settled = false;
    const done = function (val) {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request({
      socketPath: sock,
      method: 'GET',
      path: '/localapi/v0/status',
      headers: { Host: 'local-tailscaled.sock' }
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        try {
          const st = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          done(!!(st && st.BackendState === 'Running'));
        } catch (e) {
          done(false);
        }
      });
    });
    req.setTimeout(1500, function () {
      try { req.abort(); } catch (e) { /* ignore */ }
      done(false);
    });
    req.on('error', function () { done(false); });
    req.end();
  });
}

function maybeKickTailscale(state, opts) {
  const o = opts || {};
  const monoNow = process.hrtime();
  if (state.lastTsKickHr) {
    const elapsed = computeAnchoredUtcMs({ utcMs: 0, hr: state.lastTsKickHr }, monoNow);
    if (elapsed !== null && elapsed < TS_KICK_COOLDOWN_MS) {
      return Promise.resolve(false);
    }
  }
  if (!fs.existsSync(o.tsSock || TS_SOCK)) {
    return Promise.resolve(false);
  }
  try {
    const active = cp.spawnSync('/bin/systemctl', ['is-active', TS_SERVICE], { encoding: 'utf8', timeout: 2000 });
    if (!active || (active.stdout || '').trim() !== 'active') {
      return Promise.resolve(false);
    }
  } catch (e) {
    return Promise.resolve(false);
  }

  state.lastTsKickHr = monoNow;
  return queryTailscaleRunning(o.tsSock || TS_SOCK).then(function (running) {
    if (running) return false;
    try {
      cp.spawnSync('/bin/systemctl', ['restart', TS_SERVICE], { encoding: 'utf8', timeout: 5000 });
      log('restarted ' + TS_SERVICE + ' after large Linux clock correction');
      return true;
    } catch (e) {
      return false;
    }
  });
}

function guardLinuxClockOnce(state, opts) {
  if (!state || !state.anchor) return false;
  const o = opts || {};
  const expectedUtcMs = computeAnchoredUtcMs(state.anchor, o.hrNow);
  if (expectedUtcMs === null) return false;

  const nowMs = (o.nowMs !== undefined) ? o.nowMs : Date.now();
  const diffMs = expectedUtcMs - nowMs;
  if (Math.abs(diffMs) < 2000) return false;

  const applyFn = (typeof o.applyClock === 'function') ? o.applyClock : applyLinuxClock;
  const syncRtc = Math.abs(diffMs) >= 60000;
  const ok = !!applyFn(expectedUtcMs, syncRtc);
  if (!ok) return false;

  state.linuxFixCount = (state.linuxFixCount || 0) + 1;
  log('watchdog corrected Linux clock (' + state.anchor.source + ', diff=' + diffMs + 'ms) -> ' + formatUtcDate(expectedUtcMs));

  if (syncRtc) {
    if (typeof o.onBigJump === 'function') {
      o.onBigJump(diffMs, expectedUtcMs);
    } else {
      maybeKickTailscale(state, o).catch(function () {});
    }
  }
  return true;
}

function generateConfigs(outDir) {
  const bundleText = fs.readFileSync(APPMGMT, 'utf8');
  const m = /"someip-interfaces-generator\/IFConfigGenerator(?:\.js)?":(\d+)/.exec(bundleText);
  if (!m) throw new Error('IFConfigGenerator not found');
  const tail = /,\{\},\[\d+\]\)\s*;?\s*$/;
  const bundleReq = new Function('require', 'return ' + bundleText.replace(tail, ',{},[])'))(require);
  const IFConfigGenerator = bundleReq(m[1]);

  const db = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
  const manifest = {
    proxies: {
      'de.bmw.infotainment.KombiIF': {
        instances: '*',
        attributes: {
          statusShowTimeDate: 'rs',
          statusTimeDate: 'rs',
          timeDate: 'w'
        }
      },
      'de.bmw.infotainment.navigation.positioning.Positioning': {
        instances: '*',
        attributes: { rawPositionData: 'rs' }
      }
    },
    services: {}
  };
  const ifs = IFConfigGenerator.generate(db, manifest);
  mkdirpNode8(outDir);
  Object.keys(ifs).forEach((id) => {
    fs.writeFileSync(path.join(outDir, id.replace(/\./g, '_') + '.json'), JSON.stringify(ifs[id]));
  });
}

function showToMs(cur) {
  return Date.UTC(
    cur.displayDateYear,
    cur.displayDateMonth - 1,
    cur.displayDateDay,
    cur.displayHour,
    cur.displayMinute,
    cur.displaySecond
  );
}

function posToMs(v) {
  const d = v.utcDateTime.date;
  const t = v.utcDateTime.time;
  return Date.UTC(d.year, d.month - 1, d.day, t.hour, t.minute, t.seconds);
}

function mDriftStr(d) {
  return (d >= 0 ? '+' : '') + d + 's';
}

async function start() {
  mkdirpNode8(RUN_DIR);
  const state = {
    anchor: null,
    httpRef: null,
    lastGoodHttpUtcMs: loadLastGoodHttpUtc(),
    lastSavedHttpHr: null,
    gpsSkewedDate: null,
    linuxFixCount: 0,
    lastHttpAttemptHr: null,
    lastTsKickHr: null,
    lastSomeipAttemptHr: null,
    lastSyncHr: null
  };

  let kombi = null;
  let pos = null;
  let tzOffsetMin = 420;
  let syncCount = 0;
  let lastSyncAtMs = 0;
  let busy = false;

  async function maybeRefreshHttpRef() {
    const monoNow = process.hrtime();
    const minWait = state.httpRef ? HTTP_REFRESH_MS : HTTP_RETRY_NO_ANCHOR_MS;
    if (state.lastHttpAttemptHr) {
      const sinceAttempt = computeAnchoredUtcMs({ utcMs: 0, hr: state.lastHttpAttemptHr }, monoNow);
      if (sinceAttempt !== null && sinceAttempt < minWait) return false;
    }
    state.lastHttpAttemptHr = monoNow;
    const httpMs = await fetchHttpUtcAsync();
    if (httpMs !== null) {
      state.httpRef = { utcMs: httpMs, hr: process.hrtime(), source: 'http' };
      const shouldSave = !state.lastGoodHttpUtcMs ||
        httpMs - state.lastGoodHttpUtcMs > 60000 ||
        !state.lastSavedHttpHr ||
        computeAnchoredUtcMs({ utcMs: 0, hr: state.lastSavedHttpHr }, state.httpRef.hr) >= LAST_GOOD_SAVE_INTERVAL_MS;
      if (shouldSave) {
        state.lastGoodHttpUtcMs = httpMs;
        state.lastSavedHttpHr = state.httpRef.hr;
        saveLastGoodHttpUtc(httpMs);
      }
      const changed = setAnchor(state, httpMs, 'http');
      if (changed) {
        log('HTTP Date anchor acquired: ' + formatUtcDate(httpMs));
      }
      guardLinuxClockOnce(state);
      return true;
    }
    return false;
  }

  function buildBaseStatus(extra) {
    const anchorMs = state.anchor ? computeAnchoredUtcMs(state.anchor) : null;
    const httpMs = state.httpRef ? computeAnchoredUtcMs(state.httpRef) : state.lastGoodHttpUtcMs;
    return Object.assign({
      version: VERSION,
      updatedUtc: new Date().toISOString(),
      source: state.anchor ? state.anchor.source : 'none',
      anchorUtc: anchorMs ? formatUtcDate(anchorMs) : null,
      httpUtc: httpMs ? formatUtcDate(httpMs) : null,
      gpsSkewedDate: state.gpsSkewedDate || null,
      linuxFixCount: state.linuxFixCount
    }, extra || {});
  }

  let someipCfgReady = false;

  async function initSomeip() {
    if (kombi && pos) return true;
    const monoNow = process.hrtime();
    if (state.lastSomeipAttemptHr) {
      const elapsed = computeAnchoredUtcMs({ utcMs: 0, hr: state.lastSomeipAttemptHr }, monoNow);
      if (elapsed !== null && elapsed < SOMEIP_RETRY_MS) return !!(kombi || pos);
    }
    state.lastSomeipAttemptHr = monoNow;

    const cfgDir = path.join(RUN_DIR, 'someip');
    let someip = null;
    try {
      if (!someipCfgReady) {
        generateConfigs(cfgDir);
        someipCfgReady = true;
      }
      someip = require(SOMEIP_MOD);
    } catch (e) {
      log('SOME/IP runtime unavailable (HTTP Date only): ' + ((e && e.message) || e));
      return false;
    }

    const openFirst = async function (iface) {
      const cfg = JSON.parse(fs.readFileSync(path.join(cfgDir, iface.replace(/\./g, '_') + '.json'), 'utf8'));
      const inst = Object.keys(cfg.instances || { '1': 1 })[0];
      const p = await someip.buildProxy(cfg, String(inst));
      await p.init();
      return p;
    };

    let newlyOpened = false;
    if (!kombi) {
      try {
        kombi = await openFirst('de.bmw.infotainment.KombiIF');
        kombi.subscribe({
          name: 'statusTimeDate',
          onReceive: (v) => {
            if (!v) return;
            const raw = Number(v.statusTimeZonesOffset);
            if (Number.isFinite(raw) && raw >= 0 && raw <= 104) {
              const nextMin = (raw - 32) * 15;
              if (nextMin !== tzOffsetMin) {
                log('tzOffset updated: ' + tzOffsetMin + ' -> ' + nextMin);
                tzOffsetMin = nextMin;
                state.lastSyncHr = null;
                setTimeout(checkAndSync, 500);
              }
            }
          }
        });
        newlyOpened = true;
        log('SOME/IP KombiIF initialized');
      } catch (e) {
        kombi = null;
        log('KombiIF init deferred: ' + ((e && e.message) || e));
      }
    }

    if (!pos) {
      try {
        pos = await openFirst('de.bmw.infotainment.navigation.positioning.Positioning');
        newlyOpened = true;
        log('SOME/IP Positioning initialized');
      } catch (e) {
        pos = null;
        log('Positioning unavailable (no GPS/ATM; HTTP Date active): ' + ((e && e.message) || e));
      }
    }

    if (newlyOpened) await sleep(1500);
    return !!(kombi || pos);
  }

  async function readValidatedGpsSample() {
    if (!pos) return null;
    const samples = [];
    for (let i = 0; i < 3; i++) {
      if (i > 0) await sleep(1000);
      const v = await pos.getValue('rawPositionData', 2500);
      if (!v || !v.utcDateTime || !v.utcDateTime.date || !v.utcDateTime.time) return null;
      const d = v.utcDateTime.date;
      const t = v.utcDateTime.time;
      if (d.invalid || t.invalid || d.year < 2025 || d.year > 2099) return null;
      samples.push({ utcMs: posToMs(v), d: d, t: t, fixType: String(v.fixType || 'NO_FIX') });
    }
    const step1 = (samples[1].utcMs - samples[0].utcMs) / 1000;
    const step2 = (samples[2].utcMs - samples[1].utcMs) / 1000;
    if (step1 < 0 || step1 > 3 || step2 < 0 || step2 > 3 || (samples[2].utcMs <= samples[0].utcMs)) {
      return null;
    }
    return samples[2];
  }

  // KombiIF.statusShowTimeDate broadcasts displaySecond in 5-second steps (:00, :05, :10, ...).
  // When rawDrift is outside [0..5]s, sample up to 5.6s for the next 5s transition to measure exact drift (±1s).
  async function measureExactDrift(initialCur, targetUtcProvider) {
    const baseSec = initialCur.displaySecond;
    for (let i = 0; i < 15; i++) {
      await sleep(400);
      const nextCur = await kombi.getValue('statusShowTimeDate', 2000);
      if (nextCur && nextCur.displayHour !== 255 && nextCur.displaySecond !== baseSec) {
        const utcNowMs = await targetUtcProvider();
        const targetLocalMs = utcNowMs + tzOffsetMin * 60000;
        const edgeLocalMs = showToMs(nextCur);
        return {
          exact: true,
          cur: nextCur,
          driftSec: Math.round((targetLocalMs - edgeLocalMs) / 1000)
        };
      }
    }
    const utcFallbackMs = await targetUtcProvider();
    const targetLocalMs = utcFallbackMs + tzOffsetMin * 60000;
    return {
      exact: false,
      cur: initialCur,
      driftSec: Math.round((targetLocalMs - showToMs(initialCur)) / 1000) - 2
    };
  }

  async function checkAndSync() {
    if (busy) return;
    busy = true;
    try {
      await maybeRefreshHttpRef();
      await initSomeip();

      if (kombi) {
        const td = await kombi.getValue('statusTimeDate', 2500);
        if (td) {
          const raw = Number(td.statusTimeZonesOffset);
          if (Number.isFinite(raw) && raw >= 0 && raw <= 104) {
            tzOffsetMin = (raw - 32) * 15;
          }
        }
      }

      let sample = null;
      try {
        sample = await readValidatedGpsSample();
      } catch (e) {
        sample = null;
      }

      const fixType = sample ? sample.fixType : 'NO_GPS';
      const hasSatFix = !!(sample && (sample.fixType === 'FIX_2D' || sample.fixType === 'FIX_3D'));
      const httpExpectedMs = state.httpRef ? computeAnchoredUtcMs(state.httpRef) : null;
      let gpsValid = { ok: false, reason: sample ? 'no_sat_fix' : 'no_gps' };
      if (hasSatFix) {
        gpsValid = validateGpsAgainstHttp(sample.utcMs, httpExpectedMs, state.lastGoodHttpUtcMs);
        if (gpsValid.ok) {
          state.gpsSkewedDate = null;
          setAnchor(state, sample.utcMs, 'gps');
          const linuxDiffMs = sample.utcMs - Date.now();
          if (Math.abs(linuxDiffMs) >= 2000) {
            if (applyLinuxClock(sample.utcMs, Math.abs(linuxDiffMs) >= 60000)) {
              state.linuxFixCount += 1;
              log('linux clock synced to GPS UTC: ' + formatUtcDate(sample.utcMs) + ' (diff=' + linuxDiffMs + 'ms)');
              if (Math.abs(linuxDiffMs) >= 60000) {
                maybeKickTailscale(state).catch(function () {});
              }
            }
          }
        } else {
          const badDate = formatUtcDate(sample.utcMs).slice(0, 10);
          if (state.gpsSkewedDate !== badDate) {
            state.gpsSkewedDate = badDate;
            log('rejected skewed GPS date ' + badDate + ' (' + gpsValid.reason + '); keeping ' +
              (state.anchor ? state.anchor.source : 'http') + ' UTC');
          }
        }
      }

      const useGpsTarget = hasSatFix && gpsValid.ok;
      const targetUtcMs = useGpsTarget
        ? sample.utcMs
        : (state.anchor ? computeAnchoredUtcMs(state.anchor) : null);

      const cur = kombi ? await kombi.getValue('statusShowTimeDate', 2500) : null;
      if (targetUtcMs !== null && cur && cur.displayHour !== 255 && cur.displayDateYear !== 65535) {
        const targetUtcProvider = async function () {
          if (useGpsTarget) {
            const freshPos = await pos.getValue('rawPositionData', 2000);
            if (freshPos && freshPos.utcDateTime && freshPos.utcDateTime.date && freshPos.utcDateTime.time) {
              return posToMs(freshPos);
            }
          }
          return computeAnchoredUtcMs(state.anchor);
        };

        const rawTargetMs = (await targetUtcProvider()) + tzOffsetMin * 60000;
        const rawDriftSec = Math.round((rawTargetMs - showToMs(cur)) / 1000);

        let driftSec = 0;
        let shownCur = cur;
        if (rawDriftSec < 0 || rawDriftSec > 5) {
          const m = await measureExactDrift(cur, targetUtcProvider);
          driftSec = m.driftSec;
          shownCur = m.cur;
        }

        const threshold = useGpsTarget ? 2 : 3;
        const kombiCooldownElapsed = state.lastSyncHr
          ? computeAnchoredUtcMs({ utcMs: 0, hr: state.lastSyncHr }, process.hrtime())
          : KOMBI_SYNC_COOLDOWN_MS;
        if (Math.abs(driftSec) >= threshold && (kombiCooldownElapsed === null || kombiCooldownElapsed >= KOMBI_SYNC_COOLDOWN_MS)) {
          let syncUtcMs = null;
          if (useGpsTarget) {
            const p0 = await pos.getValue('rawPositionData', 2000);
            let pSync = p0;
            const s0 = p0.utcDateTime.time.seconds;
            for (let i = 0; i < 6; i++) {
              await sleep(200);
              const p1 = await pos.getValue('rawPositionData', 2000);
              if (p1 && p1.utcDateTime && p1.utcDateTime.time.seconds !== s0) {
                pSync = p1;
                break;
              }
            }
            syncUtcMs = posToMs(pSync);
          } else {
            syncUtcMs = computeAnchoredUtcMs(state.anchor);
          }
          const loc = new Date(syncUtcMs + tzOffsetMin * 60000);
          const payload = {
            operationHour: loc.getUTCHours(),
            operationMinute: loc.getUTCMinutes(),
            operationSecond: loc.getUTCSeconds(),
            operationDateDay: loc.getUTCDate(),
            operationDateMonth: loc.getUTCMonth() + 1,
            operationDateYear: loc.getUTCFullYear(),
            operationDisplayClockTimeDate: 2
          };
          await kombi.setValue('timeDate', payload, 2500);
          const prevDrift = driftSec;
          state.lastSyncHr = process.hrtime();
          lastSyncAtMs = syncUtcMs;
          syncCount += 1;
          driftSec = 0;
          log('car clock synced (' + (useGpsTarget ? fixType : state.anchor.source) + ', drift ' + mDriftStr(prevDrift) + ') -> ' +
            pad2(payload.operationHour) + ':' + pad2(payload.operationMinute) + ':' + pad2(payload.operationSecond));
          await sleep(1500);
          const after = await kombi.getValue('statusShowTimeDate', 2000);
          if (after && after.displayHour !== 255) shownCur = after;
        }

        writeStatus(buildBaseStatus({
          fixType: fixType,
          tzOffsetMin: tzOffsetMin,
          inSync: Math.abs(driftSec) < threshold,
          estimatedDriftSec: driftSec,
          rawWindowSec: rawDriftSec,
          syncCount: syncCount,
          lastSyncAt: lastSyncAtMs ? new Date(lastSyncAtMs).toISOString() : null,
          carClock5s: shownCur ? (pad2(shownCur.displayHour) + ':' + pad2(shownCur.displayMinute) + ':' + pad2(shownCur.displaySecond)) : null
        }));
      } else {
        writeStatus(buildBaseStatus({
          fixType: fixType,
          tzOffsetMin: tzOffsetMin,
          state: state.anchor ? ('anchored_' + state.anchor.source) : 'waiting_clock_source'
        }));
      }
    } catch (e) {
      log('sync check error: ' + ((e && e.message) || e));
      await maybeRefreshHttpRef();
      writeStatus(buildBaseStatus({ state: 'error', error: String((e && e.message) || e) }));
    } finally {
      busy = false;
    }
  }

  log('gps-timesync ' + VERSION + ' started');
  await maybeRefreshHttpRef();
  writeStatus(buildBaseStatus({
    state: state.anchor ? ('boot_' + state.anchor.source) : 'booting'
  }));

  setInterval(function () {
    guardLinuxClockOnce(state);
  }, WATCHDOG_INTERVAL_MS);

  await checkAndSync();
  setInterval(checkAndSync, CHECK_INTERVAL_MS);
}

if (require.main === module) {
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
  start().catch((e) => {
    log('fatal: ' + ((e && e.stack) || e));
    process.exit(1);
  });
}

module.exports = {
  formatUtcDate: formatUtcDate,
  discoverUplinkUids: discoverUplinkUids,
  fetchHttpDateWithUidAsync: fetchHttpDateWithUidAsync,
  computeAnchoredUtcMs: computeAnchoredUtcMs,
  validateGpsAgainstHttp: validateGpsAgainstHttp,
  guardLinuxClockOnce: guardLinuxClockOnce
};
