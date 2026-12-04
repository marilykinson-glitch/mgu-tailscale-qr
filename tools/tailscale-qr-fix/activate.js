'use strict';
/**
 * Runs as root during MGU Store install/reinstall of `tailscale-qr-fix`
 * (Node 8.16.2, zero shell, no head-unit reboot needed):
 *  1. Populates /run/iteriodev-tailscale/resolv.conf from mgu-uplink lease.json
 *     plus fallback public DNS (1.1.1.1, 8.8.8.8) so Tailscale controlplane
 *     always resolves even when DHCP lease omitted DNS.
 *  2. Restarts/starts iteriodev-tailscale.service if installed and waits up to
 *     8 seconds for /run/iteriodev-tailscale/tailscaled.sock.
 *  3. Opens socket permissions to 0666 immediately.
 *  4. Calls LocalAPI Start + login-interactive while watching IPN bus and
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
const UNIT_FILE = '/etc/systemd/system/iteriodev-tailscale.service';
const HOST = 'local-tailscaled.sock';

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

function ensureServiceUp() {
    if (!fs.existsSync(UNIT_FILE) && !fs.existsSync('/var/opt/iteriodev-tailscale/current/tailscaled')) {
        return false;
    }
    mkdirp(STATE_DIR);
    try { fs.chownSync(STATE_DIR, TS_UID, TS_UID); } catch (e) { /* ignore */ }
    try { fs.chmodSync(STATE_DIR, 0o700); } catch (e) { /* ignore */ }

    const active = childProcess.spawnSync('/bin/systemctl', ['is-active', 'iteriodev-tailscale.service'], { encoding: 'utf8' });
    if (!active || (active.stdout || '').trim() !== 'active' || !fs.existsSync(SOCK)) {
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
    const installed = ensureServiceUp();
    if (!installed) {
        console.log(JSON.stringify({ status: 'DNS synced (' + dns.join(', ') + '); iteriodev-tailscale not installed yet' }));
        return Promise.resolve();
    }
    return waitSocket(8000)
        .then(function (ready) {
            if (!ready) {
                console.log(JSON.stringify({ status: 'DNS synced; tailscaled.sock not ready yet' }));
                return null;
            }
            return kickLogin().then(function (res) {
                if (res && res.url) {
                    fs.writeFileSync(QR_OUT, res.url + '\n');
                    try { fs.chmodSync(QR_OUT, 0o644); } catch (e) { /* ignore */ }
                    console.log(JSON.stringify({ status: 'Tailscale QR ready (' + res.state + ')' }));
                } else {
                    console.log(JSON.stringify({ status: 'Tailscale kicked (' + ((res && res.state) || 'ok') + '), DNS ' + dns.slice(0, 2).join(',') }));
                }
            });
        });
}

main().catch(function (err) {
    // Never fail install rollback on transient network issues
    console.log(JSON.stringify({ status: 'completed with warning: ' + String((err && err.message) || err) }));
    process.exit(0);
});
