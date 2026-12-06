'use strict';
/**
 * Runs as root during MGU Store install/reinstall of `tailscale-qr-fix`
 * (Node 8.16.2, zero shell, no head-unit reboot needed):
 *  1. Populates /run/iteriodev-tailscale/resolv.conf from mgu-uplink lease.json
 *     plus fallback public DNS (1.1.1.1, 8.8.8.8) so Tailscale controlplane
 *     always resolves even when DHCP lease omitted DNS.
 *  2. Checks head-unit system clock via plain HTTP Date header (dropping to an
 *     mgu-uplink-allowed UID) and corrects clock skew > 60s so TLS cert dates
 *     (x509 notBefore/notAfter) validate cleanly.
 *  3. Restarts/starts iteriodev-tailscale.service if installed (always restarts
 *     when clock was adjusted) and waits up to 8 seconds for tailscaled.sock.
 *  4. Opens socket permissions to 0666 immediately.
 *  5. Calls LocalAPI Start + login-interactive while watching IPN bus and
 *     writes any AuthURL to /run/iteriodev-tailscale/qr-url.txt (0644).
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const childProcess = require('child_process');

const TS_UID = 3910;
const STATE_DIR = '/var/opt/iteriodev-tailscale/state';
const RUN_DIR = '/run/iteriodev-tailscale';
const SOCK = path.join(RUN_DIR, 'tailscaled.sock');
const RESOLV = path.join(RUN_DIR, 'resolv.conf');
const QR_OUT = path.join(RUN_DIR, 'qr-url.txt');
const LEASE = '/run/mgu-uplink/lease.json';
const UPLINK_UIDS_DIR = '/var/opt/mgu-uplink/uids.d';
const UNIT_FILE = '/etc/systemd/system/iteriodev-tailscale.service';
const HOST = 'local-tailscaled.sock';
const DEFAULT_CLOCK_ENDPOINTS = [
    { host: '1.1.1.1', port: 80, path: '/' },
    { host: '1.0.0.1', port: 80, path: '/' }
];
const MIN_VALID_EPOCH_MS = Date.UTC(2025, 0, 1);
const MAX_VALID_EPOCH_MS = Date.UTC(2040, 0, 1);

function mkdirp(dir) {
    if (fs.existsSync(dir)) return;
    const parent = path.dirname(dir);
    if (parent && parent !== dir && !fs.existsSync(parent)) mkdirp(parent);
    try { fs.mkdirSync(dir); } catch (e) { /* exists */ }
}

function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function syncDns() {
    mkdirp(RUN_DIR);
    try { fs.chownSync(RUN_DIR, TS_UID, TS_UID); } catch (e) { /* ignore */ }
    try { fs.chmodSync(RUN_DIR, 0o755); } catch (e) { /* ignore */ }

    const servers = [];
    try {
        const lease = JSON.parse(fs.readFileSync(LEASE, 'utf8'));
        if (lease && Array.isArray(lease.dns)) {
            lease.dns.forEach(function (ip) {
                if (typeof ip === 'string' && /^[0-9a-fA-F.:]+$/.test(ip) && servers.indexOf(ip) < 0) {
                    servers.push(ip);
                }
            });
        }
    } catch (e) {
        /* no lease yet */
    }
    ['1.1.1.1', '8.8.8.8'].forEach(function (fb) {
        if (servers.indexOf(fb) < 0) servers.push(fb);
    });

    const content = servers.map(function (s) { return 'nameserver ' + s; }).join('\n') + '\n';
    fs.writeFileSync(RESOLV, content);
    try { fs.chownSync(RESOLV, TS_UID, TS_UID); } catch (e) { /* ignore */ }
    try { fs.chmodSync(RESOLV, 0o644); } catch (e) { /* ignore */ }
    return servers;
}

function pad2(n) {
    return n < 10 ? ('0' + n) : String(n);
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

function fetchHttpDateWithUid(uid, endpoints, timeoutMs) {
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
        encoding: 'utf8',
        timeout: (perTimeout * eps.length) + 1500
    };
    if (uid !== null && uid !== undefined && typeof process.getuid === 'function' && process.getuid() === 0) {
        spawnOpts.uid = uid;
        spawnOpts.gid = uid;
    }

    try {
        const res = childProcess.spawnSync(process.execPath, ['-e', script], spawnOpts);
        if (res && res.status === 0 && res.stdout) {
            const ms = Number(String(res.stdout).trim());
            if (!Number.isNaN(ms) && ms >= MIN_VALID_EPOCH_MS && ms <= MAX_VALID_EPOCH_MS) {
                return ms;
            }
        }
    } catch (e) {
        /* ignore spawn failure */
    }
    return null;
}

function applySystemClock(serverMs) {
    const utcStr = formatUtcDate(serverMs);
    const epochStr = '@' + Math.floor(serverMs / 1000);
    const dateBins = ['/bin/date', '/usr/bin/date', 'date'];
    let updated = false;

    for (let i = 0; i < dateBins.length && !updated; i += 1) {
        const bin = dateBins[i];
        try {
            const r1 = childProcess.spawnSync(bin, ['-u', '-s', utcStr], { encoding: 'utf8', timeout: 3000 });
            if (r1 && r1.status === 0) {
                updated = true;
                break;
            }
            const r2 = childProcess.spawnSync(bin, ['-u', '-s', epochStr], { encoding: 'utf8', timeout: 3000 });
            if (r2 && r2.status === 0) {
                updated = true;
                break;
            }
        } catch (e) {
            /* try next binary */
        }
    }

    if (updated) {
        const hwBins = ['/sbin/hwclock', '/usr/sbin/hwclock'];
        for (let j = 0; j < hwBins.length; j += 1) {
            try {
                const hw = childProcess.spawnSync(hwBins[j], ['-w', '-u'], { encoding: 'utf8', timeout: 3000 });
                if (hw && hw.status === 0) break;
            } catch (e) {
                /* best effort */
            }
        }
    }
    return updated;
}

function syncClock(opts) {
    const o = opts || {};
    const uids = discoverUplinkUids(o.uidsDir);
    let serverMs = null;
    for (let i = 0; i < uids.length; i += 1) {
        serverMs = fetchHttpDateWithUid(uids[i], o.endpoints, o.timeoutMs);
        if (serverMs !== null) break;
    }
    if (serverMs === null) {
        return { checked: false, adjusted: false };
    }
    const nowMs = (o.nowMs !== undefined) ? o.nowMs : Date.now();
    const skewSec = Math.round((serverMs - nowMs) / 1000);
    if (Math.abs(skewSec) <= 60) {
        return { checked: true, adjusted: false, skewSec: skewSec };
    }
    const applyFn = (typeof o.applyClock === 'function') ? o.applyClock : applySystemClock;
    const ok = !!applyFn(serverMs);
    return {
        checked: true,
        adjusted: ok,
        skewSec: skewSec,
        beforeIso: new Date(nowMs).toISOString().slice(0, 10),
        afterIso: new Date(serverMs).toISOString().slice(0, 10)
    };
}

function ensureServiceUp(forceRestart) {
    if (!fs.existsSync(UNIT_FILE) && !fs.existsSync('/var/opt/iteriodev-tailscale/current/tailscaled')) {
        return false;
    }
    mkdirp(STATE_DIR);
    try { fs.chownSync(STATE_DIR, TS_UID, TS_UID); } catch (e) { /* ignore */ }
    try { fs.chmodSync(STATE_DIR, 0o700); } catch (e) { /* ignore */ }

    const active = childProcess.spawnSync('/bin/systemctl', ['is-active', 'iteriodev-tailscale.service'], { encoding: 'utf8' });
    if (forceRestart || !active || (active.stdout || '').trim() !== 'active' || !fs.existsSync(SOCK)) {
        childProcess.spawnSync('/bin/systemctl', ['restart', 'iteriodev-tailscale.service'], { encoding: 'utf8' });
    }
    return true;
}

function apiCall(method, apiPath, body) {
    return new Promise(function (resolve, reject) {
        const data = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
        const headers = { Host: HOST };
        if (data) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = data.length;
        }
        const req = http.request({
            socketPath: SOCK,
            method: method,
            path: '/localapi/v0/' + apiPath,
            headers: headers
        }, function (res) {
            const chunks = [];
            res.on('data', function (c) { chunks.push(c); });
            res.on('end', function () {
                const txt = Buffer.concat(chunks).toString('utf8');
                if (res.statusCode < 200 || res.statusCode > 299) {
                    return reject(new Error(apiPath + ' HTTP ' + res.statusCode));
                }
                try { resolve(txt ? JSON.parse(txt) : null); } catch (e) { resolve(txt); }
                return null;
            });
        });
        req.setTimeout(4000, function () { req.abort(); reject(new Error('timeout')); });
        req.on('error', reject);
        if (data) req.end(data);
        else req.end();
    });
}

function waitSocket(maxMs) {
    const start = Date.now();
    const step = function () {
        try {
            if (fs.statSync(SOCK).isSocket()) {
                try { fs.chmodSync(SOCK, 0o666); } catch (e) { /* ignore */ }
                return Promise.resolve(true);
            }
        } catch (e) {
            /* keep waiting */
        }
        if (Date.now() - start >= maxMs) return Promise.resolve(false);
        return sleep(400).then(step);
    };
    return step();
}

function kickLogin() {
    let foundUrl = '';
    let busReq = null;
    const busOpen = new Promise(function (resolve) {
        let settled = false;
        const done = function () {
            if (settled) return;
            settled = true;
            resolve();
        };
        busReq = http.request({
            socketPath: SOCK,
            method: 'GET',
            path: '/localapi/v0/watch-ipn-bus?mask=0',
            headers: { Host: HOST }
        }, function (res) {
            done();
            let buf = '';
            res.on('data', function (c) {
                buf += c.toString('utf8');
                let idx = buf.indexOf('\n');
                while (idx >= 0) {
                    const line = buf.slice(0, idx).trim();
                    buf = buf.slice(idx + 1);
                    if (line) {
                        try {
                            const msg = JSON.parse(line);
                            if (msg && typeof msg.BrowseToURL === 'string' && /^https:\/\//.test(msg.BrowseToURL)) {
                                foundUrl = msg.BrowseToURL.trim();
                            }
                        } catch (e) { /* ignore */ }
                    }
                    idx = buf.indexOf('\n');
                }
            });
        });
        busReq.on('error', done);
        busReq.end();
        setTimeout(done, 350);
    });

    const stopBus = function () {
        try { if (busReq) busReq.abort(); } catch (e) { /* ignore */ }
    };

    return busOpen.then(function () { return apiCall('GET', 'status'); })
        .then(function (st) {
            if (st && st.BackendState === 'Running') {
                stopBus();
                return { state: 'Running', url: '' };
            }
            if (st && typeof st.AuthURL === 'string' && /^https:\/\//.test(st.AuthURL)) {
                stopBus();
                return { state: st.BackendState, url: st.AuthURL.trim() };
            }
            return apiCall('POST', 'start', { UpdatePrefs: { WantRunning: true, LoggedOut: false } })
                .catch(function () { return null; })
                .then(function () {
                    return apiCall('PATCH', 'prefs', { WantRunningSet: true, WantRunning: true });
                })
                .then(function () {
                    return apiCall('POST', 'login-interactive');
                })
                .then(function () {
                    const t0 = Date.now();
                    const poll = function () {
                        return apiCall('GET', 'status').then(function (s2) {
                            const url = foundUrl || ((s2 && typeof s2.AuthURL === 'string' && /^https:\/\//.test(s2.AuthURL)) ? s2.AuthURL.trim() : '');
                            if (url || (s2 && s2.BackendState === 'Running') || Date.now() - t0 >= 5000) {
                                stopBus();
                                return { state: (s2 && s2.BackendState) || 'Unknown', url: url };
                            }
                            return sleep(500).then(poll);
                        });
                    };
                    return poll();
                });
        })
        .catch(function (err) {
            stopBus();
            return { state: 'error', url: '', error: String((err && err.message) || err) };
        });
}

function main() {
    const dns = syncDns();
    const clockRes = syncClock();
    const clockTag = (clockRes && clockRes.adjusted)
        ? ('; clock fixed ' + clockRes.beforeIso + ' -> ' + clockRes.afterIso)
        : '';
    const installed = ensureServiceUp(!!(clockRes && clockRes.adjusted));
    if (!installed) {
        console.log(JSON.stringify({ status: 'DNS synced (' + dns.join(', ') + ')' + clockTag + '; iteriodev-tailscale not installed yet' }));
        return Promise.resolve();
    }
    return waitSocket(8000)
        .then(function (ready) {
            if (!ready) {
                console.log(JSON.stringify({ status: 'DNS synced' + clockTag + '; tailscaled.sock not ready yet' }));
                return null;
            }
            return kickLogin().then(function (res) {
                if (res && res.url) {
                    fs.writeFileSync(QR_OUT, res.url + '\n');
                    try { fs.chmodSync(QR_OUT, 0o644); } catch (e) { /* ignore */ }
                    console.log(JSON.stringify({ status: 'Tailscale QR ready (' + res.state + ')' + clockTag }));
                } else {
                    console.log(JSON.stringify({ status: 'Tailscale kicked (' + ((res && res.state) || 'ok') + '), DNS ' + dns.slice(0, 2).join(',') + clockTag }));
                }
            });
        });
}

if (require.main === module) {
    main().catch(function (err) {
        // Never fail install rollback on transient network issues
        console.log(JSON.stringify({ status: 'completed with warning: ' + String((err && err.message) || err) }));
        process.exit(0);
    });
}

module.exports = {
    formatUtcDate: formatUtcDate,
    discoverUplinkUids: discoverUplinkUids,
    fetchHttpDateWithUid: fetchHttpDateWithUid,
    syncClock: syncClock
};
