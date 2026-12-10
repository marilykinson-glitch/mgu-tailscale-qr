'use strict';
/**
 * Tailscale LocalAPI & IPN Bus client for BMW MGU (Node 8.16.2, http/fs only).
 *
 * Fixes all reasons Tailscale fails to display a login QR on the head unit:
 *  1. Unsticks BackendState === "NoState", "Starting" (without node key), or
 *     "Stopped" by calling POST /localapi/v0/start with UpdatePrefs
 *     (WantRunning: true, LoggedOut: false), matching `tailscale up`.
 *  2. Opens a live GET /localapi/v0/watch-ipn-bus?mask=0 stream BEFORE calling
 *     start + login-interactive so Notify.BrowseToURL is captured immediately
 *     even when Status.AuthURL lags or popBrowserAuthNow only notifies watchers.
 *  3. Auto-detects all Tailscale socket paths on MGU and checks DNS / Uplink
 *     health so the driver sees exact root-cause diagnostics on screen.
 */
const fs = require('fs');
const http = require('http');
const EventEmitter = require('events');

const DEFAULT_SOCKETS = [
    '/run/iteriodev-tailscale/tailscaled.sock',
    '/run/tailscale/tailscaled.sock',
    '/var/run/tailscale/tailscaled.sock'
];
const HOST = 'local-tailscaled.sock';
const UPLINK_STATUS = '/run/mgu-uplink/status.json';
const UPLINK_LEASE = '/run/mgu-uplink/lease.json';
const TS_RESOLV = '/run/iteriodev-tailscale/resolv.conf';
const CACHED_QR_FILE = '/run/iteriodev-tailscale/qr-url.txt';
const GPS_SYNC_STATUS = '/run/gps-timesync/status.json';
const DEFAULT_CLOCK_ENDPOINTS = [
    { host: '1.1.1.1', port: 80, path: '/' },
    { host: '1.0.0.1', port: 80, path: '/' }
];
const MIN_VALID_EPOCH_MS = Date.UTC(2025, 0, 1);
const MAX_VALID_EPOCH_MS = Date.UTC(2040, 0, 1);

function isValidAuthUrl(u) {
    return typeof u === 'string' && /^https:\/\/[^\s]+$/i.test(u.trim());
}

function readTextSafe(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch (e) {
        return '';
    }
}

function readJsonSafe(file) {
    const raw = readTextSafe(file);
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch (e) {
        return null;
    }
}

function pickSocket(opts) {
    if (opts && opts.socket) return opts.socket;
    if (process.env.TS_SOCKET) return process.env.TS_SOCKET;
    const list = (opts && opts.sockets) || DEFAULT_SOCKETS;
    for (let i = 0; i < list.length; i += 1) {
        try {
            if (fs.statSync(list[i]).isSocket()) return list[i];
        } catch (e) {
            /* try next */
        }
    }
    return list[0];
}

function call(method, apiPath, body, opts) {
    const o = opts || {};
    const socketPath = pickSocket(o);
    return new Promise(function (resolve, reject) {
        const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
        const headers = { Host: HOST };
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = payload.length;
        }
        let settled = false;
        const done = function (err, val) {
            if (settled) return;
            settled = true;
            if (err) reject(err);
            else resolve(val);
        };
        const req = http.request({
            socketPath: socketPath,
            method: method,
            path: '/localapi/v0/' + apiPath,
            headers: headers
        }, function (res) {
            const chunks = [];
            res.on('data', function (c) { chunks.push(c); });
            res.on('end', function () {
                const text = Buffer.concat(chunks).toString('utf8');
                if (res.statusCode < 200 || res.statusCode > 299) {
                    const err = new Error(apiPath + ': HTTP ' + res.statusCode + ' ' + text.trim().slice(0, 140));
                    err.statusCode = res.statusCode;
                    return done(err);
                }
                if (!text) return done(null, null);
                try {
                    return done(null, JSON.parse(text));
                } catch (e) {
                    return done(null, text);
                }
            });
        });
        req.setTimeout(o.timeoutMs || 5000, function () {
            req.abort();
            done(new Error(apiPath + ': timeout'));
        });
        req.on('error', function (err) {
            err.socketPath = socketPath;
            done(err);
        });
        if (payload) req.end(payload);
        else req.end();
    });
}

/**
 * Watches /localapi/v0/watch-ipn-bus?mask=0 and emits:
 *   'url'    (browseToUrl)
 *   'notify' (parsed Notify JSON)
 *   'error'  (err)
 */
function watchIpnBus(opts) {
    const o = opts || {};
    const emitter = new EventEmitter();
    const socketPath = pickSocket(o);
    let closed = false;
    let req = null;
    let buf = '';

    req = http.request({
        socketPath: socketPath,
        method: 'GET',
        path: '/localapi/v0/watch-ipn-bus?mask=0',
        headers: { Host: HOST }
    }, function (res) {
        if (res.statusCode !== 200) {
            emitter.emit('error', new Error('watch-ipn-bus: HTTP ' + res.statusCode));
            res.resume();
            return;
        }
        emitter.emit('open');
        res.on('data', function (chunk) {
            if (closed) return;
            buf += chunk.toString('utf8');
            let nl = buf.indexOf('\n');
            while (nl >= 0) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (line) {
                    try {
                        const notify = JSON.parse(line);
                        emitter.emit('notify', notify);
                        if (isValidAuthUrl(notify.BrowseToURL)) {
                            emitter.emit('url', notify.BrowseToURL.trim());
                        }
                    } catch (e) {
                        /* partial or non-JSON frame */
                    }
                }
                nl = buf.indexOf('\n');
            }
        });
        res.on('end', function () {
            if (!closed) emitter.emit('close');
        });
    });

    req.on('error', function (err) {
        if (!closed) emitter.emit('error', err);
    });
    req.end();

    emitter.close = function () {
        if (closed) return;
        closed = true;
        if (req) {
            try { req.abort(); } catch (e) { /* ignore */ }
        }
    };
    return emitter;
}

function buildStartPrefs(curPrefs) {
    const base = (curPrefs && typeof curPrefs === 'object') ? Object.assign({}, curPrefs) : {};
    delete base.Persist;
    base.WantRunning = true;
    base.LoggedOut = false;
    return base;
}

function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

/**
 * Runs the full `tailscale up` interactive QR login activation flow:
 *  1. Starts watching IPN bus for BrowseToURL
 *  2. Calls POST /localapi/v0/start (when NoState / LoggedOut / !HaveNodeKey / forceNew)
 *  3. Calls PATCH /localapi/v0/prefs { WantRunningSet: true, WantRunning: true }
 *  4. Calls POST /localapi/v0/login-interactive
 *  5. Waits briefly for BrowseToURL or Status.AuthURL and returns { url, status }
 */
function activateQrLogin(opts) {
    const o = opts || {};
    const forceNew = !!o.forceNew;
    const waitMs = o.waitMs !== undefined ? o.waitMs : 3500;
    let busUrl = '';
    const bus = watchIpnBus(o);
    const busReady = new Promise(function (resolve) {
        let done = false;
        const finishReady = function () {
            if (done) return;
            done = true;
            resolve();
        };
        bus.on('open', finishReady);
        bus.on('error', finishReady);
        setTimeout(finishReady, 350);
    });
    bus.on('url', function (u) {
        if (!busUrl) busUrl = u;
    });
    bus.on('error', function () { /* handled via call errors */ });

    let st0 = null;
    let prefs0 = null;

    const finish = function (res, err) {
        bus.close();
        if (err) throw err;
        return res;
    };

    return busReady.then(function () {
        return call('GET', 'status', undefined, o);
    })
        .then(function (s) {
            st0 = s;
            if (!forceNew && s && isValidAuthUrl(s.AuthURL)) {
                return { url: s.AuthURL.trim(), status: s };
            }
            return call('GET', 'prefs', undefined, o).catch(function () { return null; })
                .then(function (p) {
                    prefs0 = p;
                    const state = (st0 && st0.BackendState) || 'NoState';
                    const needStart = forceNew ||
                        state === 'NoState' ||
                        state === 'Stopped' ||
                        !st0 ||
                        !st0.HaveNodeKey ||
                        !!(prefs0 && prefs0.LoggedOut);

                    let chain = Promise.resolve();
                    if (needStart) {
                        chain = chain.then(function () {
                            return call('POST', 'start', { UpdatePrefs: buildStartPrefs(prefs0) }, o)
                                .catch(function () {
                                    // Fallback minimal Start options if daemon rejects cloned prefs fields
                                    return call('POST', 'start', {
                                        UpdatePrefs: { WantRunning: true, LoggedOut: false }
                                    }, o).catch(function () { return null; });
                                });
                        });
                    }
                    return chain
                        .then(function () {
                            return call('PATCH', 'prefs', { WantRunningSet: true, WantRunning: true }, o);
                        })
                        .then(function () {
                            return call('POST', 'login-interactive', undefined, o);
                        })
                        .then(function () {
                            const started = Date.now();
                            const pollOnce = function () {
                                return call('GET', 'status', undefined, o).then(function (sNow) {
                                    const found = busUrl || (sNow && isValidAuthUrl(sNow.AuthURL) ? sNow.AuthURL.trim() : '');
                                    if (found || (sNow && sNow.BackendState === 'Running') || Date.now() - started >= waitMs) {
                                        return { url: found, status: sNow };
                                    }
                                    return sleep(450).then(pollOnce);
                                });
                            };
                            return pollOnce();
                        });
                });
        })
        .then(function (res) { return finish(res, null); }, function (err) { return finish(null, err); });
}

function readEnvironment(opts) {
    const o = opts || {};
    const socketPath = pickSocket(o);
    let socketExists = false;
    let socketMode = '';
    try {
        const st = fs.statSync(socketPath);
        socketExists = st.isSocket();
        socketMode = '0' + (st.mode & 0o777).toString(8);
    } catch (e) {
        socketExists = false;
    }

    const uplink = readJsonSafe(o.uplinkStatus || UPLINK_STATUS);
    const lease = readJsonSafe(o.uplinkLease || UPLINK_LEASE);
    const resolvRaw = readTextSafe(o.resolvConf || TS_RESOLV);
    const resolvServers = (resolvRaw.match(/^nameserver\s+\S+/gm) || []).map(function (l) {
        return l.replace(/^nameserver\s+/, '').trim();
    });
    const cachedQrRaw = readTextSafe(o.cachedQrFile || CACHED_QR_FILE).trim();
    const cachedQr = isValidAuthUrl(cachedQrRaw) ? cachedQrRaw : '';
    const gpsSync = readJsonSafe(o.gpsStatusFile || GPS_SYNC_STATUS);

    return {
        socketPath: socketPath,
        socketExists: socketExists,
        socketMode: socketMode,
        uplink: uplink,
        uplinkOnline: !!(uplink && uplink.state === 'online'),
        uplinkState: (uplink && uplink.state) || (lease ? 'lease-only' : 'missing'),
        uplinkDevice: (uplink && uplink.device && uplink.device.name) || (lease && lease.interface) || '',
        dnsServers: resolvServers,
        cachedQr: cachedQr,
        gpsSync: gpsSync
    };
}

function checkClockSkew(opts) {
    const o = opts || {};
    const eps = (Array.isArray(o.clockEndpoints) && o.clockEndpoints.length)
        ? o.clockEndpoints
        : DEFAULT_CLOCK_ENDPOINTS;
    const timeoutMs = (typeof o.clockTimeoutMs === 'number' && o.clockTimeoutMs > 0)
        ? o.clockTimeoutMs
        : 2500;
    const nowMs = (o.nowMs !== undefined) ? o.nowMs : Date.now();

    function tryIndex(idx) {
        if (idx >= eps.length) return Promise.resolve(null);
        const ep = eps[idx];
        return new Promise(function (resolve) {
            let settled = false;
            const done = function (val) {
                if (settled) return;
                settled = true;
                resolve(val);
            };
            const req = http.request({
                host: ep.host,
                port: ep.port || 80,
                path: ep.path || '/',
                method: 'HEAD'
            }, function (res) {
                const raw = res.headers && res.headers.date;
                res.resume();
                const ms = raw ? Date.parse(raw) : NaN;
                if (!Number.isNaN(ms) && ms >= MIN_VALID_EPOCH_MS && ms <= MAX_VALID_EPOCH_MS) {
                    const skewSec = Math.round((ms - nowMs) / 1000);
                    return done({
                        localDate: new Date(nowMs).toISOString().slice(0, 10),
                        serverDate: new Date(ms).toISOString().slice(0, 10),
                        skewSec: skewSec,
                        wrong: Math.abs(skewSec) > 300
                    });
                }
                return done(null);
            });
            req.setTimeout(timeoutMs, function () {
                try { req.abort(); } catch (e) { /* ignore */ }
                done(null);
            });
            req.on('error', function () {
                done(null);
            });
            req.end();
        }).then(function (res) {
            if (res) return res;
            return tryIndex(idx + 1);
        });
    }

    return tryIndex(0);
}

module.exports = {
    DEFAULT_SOCKETS: DEFAULT_SOCKETS,
    pickSocket: pickSocket,
    isValidAuthUrl: isValidAuthUrl,
    status: function (o) { return call('GET', 'status', undefined, o); },
    prefs: function (o) { return call('GET', 'prefs', undefined, o); },
    start: function (updatePrefs, o) { return call('POST', 'start', { UpdatePrefs: updatePrefs || { WantRunning: true, LoggedOut: false } }, o); },
    loginInteractive: function (o) { return call('POST', 'login-interactive', undefined, o); },
    activateQrLogin: activateQrLogin,
    watchIpnBus: watchIpnBus,
    connect: function (o) {
        return call('PATCH', 'prefs', { WantRunningSet: true, WantRunning: true }, o);
    },
    disconnect: function (o) {
        return call('PATCH', 'prefs', { WantRunningSet: true, WantRunning: false }, o);
    },
    logout: function (o) {
        return call('POST', 'logout', undefined, o);
    },
    setHostname: function (name, o) {
        return call('PATCH', 'prefs', { HostnameSet: true, Hostname: name || '' }, o);
    },
    readEnvironment: readEnvironment,
    checkClockSkew: checkClockSkew
};
