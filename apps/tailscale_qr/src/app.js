'use strict';
/**
 * tailscale_qr — Native BMW RHMI Tailscale QR Login Activator (iDrive 7 & 8).
 *
 * Renders directly through BMW's stock RHMI widgets + ResourceBundle PNG
 * Graphics (zero dependency on mgu-render / idrive7-renderd) and drives
 * Tailscale's LocalAPI + IPN Bus stream to guarantee the QR login code appears
 * on cars where `iteriodev_tailscale` gets stuck on Starting / NoState /
 * NeedsLogin / blank renderer picture.
 *
 * Compatible with Node 8.16.2 on MGU18 / MGU21 / MGU22.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');
const tsapi = require('./tsapi.js');
const qr = require('./qr.js');

const FOREGROUND_REASONS = [
    'ENTRY_POINT', 'LUM', 'BOOKMARK', 'START_WIDGET', 'TRIGGER_HMI', 'SPEECH_COMMAND'
];
const POLL_MS = 2000;
const AUTO_RETRY_MS = 6000;
const PRESS_DEDUPE_MS = 400;
const MSG_HOLD_MS = 8000;
const ROW_KEY = 2;
const QR_PREFIX = 'tsqr_';

const S = {
    main: 'ST_OnlineApps_TailscaleQr',
    manage: 'ST_OnlineApps_TailscaleQrManage',
    logout: 'ST_OnlineApps_TailscaleQrLogout'
};

const C = {
    actionBtn: 'tsActionBtn',
    qrPic: 'tsQrPic',
    urlLabel: 'tsUrlLabel',
    statusText: 'tsStatusText',
    forceBtn: 'tsForceBtn',
    manageRow: 'tsManageRow',

    diagText: 'tsDiagText',
    hostBmwBtn: 'tsHostBmwBtn',
    hostCarBtn: 'tsHostCarBtn',
    hostDefBtn: 'tsHostDefBtn',
    toggleConnBtn: 'tsToggleConnBtn',
    openLogoutBtn: 'tsOpenLogoutBtn',
    backManageBtn: 'tsBackManageBtn',

    logoutInfo: 'tsLogoutInfo',
    logoutCancelBtn: 'tsLogoutCancelBtn',
    logoutConfirmBtn: 'tsLogoutConfirmBtn'
};

const ID8_CELLS = {
    Text: 'PrimaryText',
    Text1stCol: 'PrimaryText',
    Text2ndCol: 'FrequencyText'
};

const ID8_LABELS = new Set([
    C.urlLabel,
    C.statusText,
    C.diagText,
    C.logoutInfo
]);

function isTrue(raw) {
    return raw === true || raw === 'true' || raw === 1 || raw === '1';
}

function errText(e) {
    return String((e && e.message) || e).slice(0, 140);
}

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

function qrDir(customBase) {
    const base = customBase || (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
    const uid = typeof process.getuid === 'function' ? process.getuid() : '0';
    return path.join(base, 'tailscale_qr_' + uid);
}

class TailscaleQrApp extends OnlineApp {
    constructor(opts) {
        super();
        const o = opts || {};
        this._apiOpts = o.apiOpts || {};
        this._qrBaseDir = o.qrBaseDir || null;
        this._logger = o.logger || logging.getSDKLogger();

        this._hmi = 'ID7';
        this._states = {};
        this._components = {};
        this._actionById = {};
        this._lastPress = {};
        this._written = {};
        this._visible = false;
        this._sawForeground = false;
        this._shutdownPromise = null;
        this._pollTimer = null;
        this._bus = null;

        this._ts = null;
        this._prefs = null;
        this._env = null;
        this._tsErr = '';
        this._authUrl = '';
        this._busy = false;
        this._note = '';
        this._noteAt = 0;
        this._lastAutoTryAt = 0;
        this._manualLoggedOut = false;
        this._clock = null;
        this._lastClockCheckAt = 0;

        this._qr = { key: null, file: null, chain: Promise.resolve() };

        this.on('initialized', () => {
            this._onInitialized().catch((e) => this._log('init error: ' + errText(e)));
        });
        this.on('entryPointExecute', (uuid) => this._onEntryPointExecute(uuid));
        this.on('changeVisibility', (data) => {
            if (data && data.visible === false) this._setVisible(false);
        });
        this.on('shutdown', (reason) => this._onShutdown(reason));
        this.on('error', (e) => this._log('OnlineApp error: ' + errText(e)));
    }

    _log(msg) {
        const line = '[tailscale_qr] ' + msg;
        if (this._logger && typeof this._logger.info === 'function') {
            this._logger.info(line);
        }
    }

    _say(text) {
        this._note = text;
        this._noteAt = Date.now();
        this._render();
    }

    _startedForeground() {
        const data = this.getVisibilityData && this.getVisibilityData();
        const reason = (data && data.reason) || this.startReason;
        return FOREGROUND_REASONS.indexOf(reason) >= 0;
    }

    _onInitialized() {
        const rhmi = this.rhmiApplication;
        if (!rhmi) {
            this._log('background start without RhmiApplication');
            return this.initialized();
        }
        const foreground = this._startedForeground();
        return Promise.resolve()
            .then(() => this._setupRhmi(rhmi))
            .then(() => this._registerEntryPoint(this._states[S.main]))
            .then(() => {
                if (foreground) this.registerActive();
                return this.initialized();
            })
            .then(() => {
                this._log('initialized (' + (foreground ? 'foreground' : 'background') + ', ' + this._hmi + ')');
                if (foreground) {
                    this._sawForeground = true;
                    this._setVisible(true);
                }
                const uuid = this.getLastExecutedEntryPointUuid && this.getLastExecutedEntryPointUuid();
                return uuid ? this._onEntryPointExecute(uuid) : undefined;
            });
    }

    _setupRhmi(rhmi) {
        const stateNames = [S.main, S.manage, S.logout];
        for (let i = 0; i < stateNames.length; i += 1) {
            const name = stateNames[i];
            this._states[name] = rhmi.getByName(name);
            if (!this._states[name]) {
                return Promise.reject(new Error('uiDescription missing state ' + name));
            }
        }
        this._hmi = rhmi.getByName('tsHmiID8') ? 'ID8' : 'ID7';

        const compNames = Object.keys(C).map((k) => C[k]);
        for (let i = 0; i < compNames.length; i += 1) {
            const name = compNames[i];
            this._components[name] = rhmi.getByName(name);
        }

        this._cleanStaleQr();

        this._bind(C.actionBtn, () => this._onPrimaryAction());
        this._bind(C.forceBtn, () => this._triggerActivate(true));
        this._bind(C.manageRow, () => this._openState(S.manage));

        this._bind(C.hostBmwBtn, () => this._rename('bmw-mgu'));
        this._bind(C.hostCarBtn, () => this._rename('mgu-car'));
        this._bind(C.hostDefBtn, () => this._rename(''));
        this._bind(C.toggleConnBtn, () => this._toggleConnect());
        this._bind(C.openLogoutBtn, () => this._openState(S.logout));
        this._bind(C.backManageBtn, () => this._closeToMain(S.manage));

        this._bind(C.logoutCancelBtn, () => this._closeState(S.logout));
        this._bind(C.logoutConfirmBtn, () => this._confirmLogout());

        rhmi.on('userEvent', (ev) => {
            const entry = ev && ev.eventType === 'ACTION' && this._actionById[Number(ev.sourceId)];
            if (entry) {
                const row = Number((ev.parameterMap || {})[ROW_KEY]) || 0;
                this._press(entry.name, entry.handler, row);
            }
        });

        rhmi.on('applicationStackChanged', (stack) => {
            const keys = stack && typeof stack === 'object' ? Object.keys(stack) : [];
            if (!keys.length) return;
            if (Object.prototype.hasOwnProperty.call(stack, 'ROOT_APP')) {
                this._sawForeground = true;
                this._setVisible(true);
            } else if (this._sawForeground) {
                this._setVisible(false);
            }
        });

        rhmi.on('restoreHmi', () => {
            this._written = {};
            this._qr.key = null;
            this._render();
        });

        stateNames.forEach((name) => {
            this._states[name].on('visible', (ev) => {
                if (isTrue(ev && ev.visible)) {
                    this._sawForeground = true;
                    this._setVisible(true);
                }
            });
        });

        return Promise.all(stateNames.map((name) => this._states[name].updateResources()));
    }

    _registerEntryPoint(rootState) {
        const descriptions = (this.appDescription && this.appDescription.application && this.appDescription.application.entryPoints) || [];
        const ours = this.getEntryPoints().find((ep) => descriptions.some((d) => d.uuid === ep.getDescription().uuid));
        if (!ours) {
            this._log('no entry point handed over by manager');
            return Promise.resolve();
        }
        const d = ours.getDescription();
        return ours.init()
            .then(() => this.rhmiApplication.mapEntryState(d.uuid, rootState))
            .then(() => Promise.resolve()
                .then(() => ours.entryPoint.setText(d.textId))
                .then(() => (d.icon ? ours.entryPoint.setIcon(d.icon) : undefined))
                .catch((e) => this._log('entryPoint text/icon warning: ' + errText(e))))
            .then(() => ours.setAvailability('ENABLED'))
            .then(() => this._log('entry point ENABLED: ' + d.uuid));
    }

    _onEntryPointExecute(uuid) {
        if (this._shutdownPromise || !this.rhmiApplication || !uuid) return Promise.resolve();
        this._sawForeground = true;
        this._manualLoggedOut = false;
        this._lastAutoTryAt = 0;
        this._setVisible(true);
        return Promise.resolve(this.rhmiApplication.openEntryState(uuid))
            .catch((e) => this._log('openEntryState failed: ' + errText(e)));
    }

    _bind(name, handler) {
        const comp = this._components[name];
        if (!comp) return;
        let id = null;
        try { id = comp.getId(); } catch (e) { id = null; }
        if (id !== null) {
            this._actionById[Number(id)] = { name: name, handler: handler };
        }
        comp.on('action', (ev) => this._press(name, handler, Number(ev && ev.row) || 0));
    }

    _press(name, handler, row) {
        const now = Date.now();
        if (now - (this._lastPress[name] || 0) < PRESS_DEDUPE_MS) return;
        this._lastPress[name] = now;
        Promise.resolve().then(() => handler(row)).catch((e) => this._log('action ' + name + ' failed: ' + errText(e)));
    }

    _openState(name) {
        const st = this._states[name];
        if (!st || !this.rhmiApplication) return Promise.resolve();
        return Promise.resolve()
            .then(() => st.updateResources())
            .then(() => this.rhmiApplication.openState(name))
            .catch((e) => this._log('openState ' + name + ' failed: ' + errText(e)));
    }

    _closeState(name) {
        if (!this.rhmiApplication) return Promise.resolve();
        return Promise.resolve(this.rhmiApplication.closeState(name))
            .catch((e) => this._log('closeState ' + name + ' failed: ' + errText(e)));
    }

    _closeToMain(fromState) {
        if (this._hmi === 'ID8') {
            return this._openState(S.main).then(() => this._closeState(fromState));
        }
        return this._closeState(fromState);
    }

    _setVisible(visible) {
        if (this._shutdownPromise || this._visible === visible) return;
        this._visible = visible;
        this._log('screen ' + (visible ? 'visible' : 'hidden'));

        if (visible) {
            this._manualLoggedOut = false;
            this._startWatchers();
            this._refreshState(true);
        } else {
            this._stopWatchers();
        }

        if (this._initialized && this._appStatusService) {
            const reports = visible
                ? [this.registerActive(), this.registerHmiVisible()]
                : [this.unregisterHmiVisible(), this.registerInactive()];
            reports.forEach((r) => Promise.resolve(r).catch(() => {}));
        }
    }

    _startWatchers() {
        if (!this._pollTimer) {
            this._pollTimer = setInterval(() => {
                if (this._visible && !this._busy) {
                    this._refreshState(false);
                }
            }, POLL_MS);
        }
        this._connectBus();
    }

    _stopWatchers() {
        if (this._pollTimer) {
            clearInterval(this._pollTimer);
            this._pollTimer = null;
        }
        if (this._bus) {
            this._bus.close();
            this._bus = null;
        }
    }

    _connectBus() {
        if (this._bus || !this._visible) return;
        const bus = tsapi.watchIpnBus(this._apiOpts);
        this._bus = bus;
        bus.on('url', (url) => {
            if (tsapi.isValidAuthUrl(url) && url !== this._authUrl) {
                this._authUrl = url;
                this._log('received BrowseToURL over IPN bus');
                this._render();
            }
        });
        bus.on('notify', (n) => {
            if (n && n.State !== undefined && !this._busy) {
                this._refreshState(false);
            }
        });
        const resetBus = () => {
            if (this._bus === bus) {
                this._bus = null;
            }
        };
        bus.on('close', resetBus);
        bus.on('error', resetBus);
    }

    _kind() {
        if (!this._ts) return 'down';
        const st = this._ts.BackendState;
        if (st === 'Running') return 'connected';
        if (st === 'NeedsMachineAuth') return 'approval';
        if (st === 'Stopped' && this._ts.HaveNodeKey && !this._authUrl) return 'stopped';
        if (this._authUrl || (this._ts && tsapi.isValidAuthUrl(this._ts.AuthURL))) return 'login';
        if (st === 'NeedsLogin' || st === 'NoState' || !this._ts.HaveNodeKey) return 'needslogin';
        if (st === 'Stopped') return 'stopped';
        return 'starting';
    }

    _tailnetName() {
        const self = (this._ts && this._ts.Self) || {};
        return (self.DNSName || '').split('.')[0] || (this._prefs && this._prefs.Hostname) || self.HostName || 'mgu';
    }

    _tailnetIp() {
        const self = (this._ts && this._ts.Self) || {};
        return (self.TailscaleIPs && self.TailscaleIPs[0]) || '';
    }

    _tailnetUser() {
        const self = (this._ts && this._ts.Self) || {};
        const users = (this._ts && this._ts.User) || null;
        if (users && self.UserID !== undefined && users[self.UserID]) {
            return users[self.UserID].LoginName || '';
        }
        return '';
    }

    _hasCertError() {
        const health = this._ts && Array.isArray(this._ts.Health) ? this._ts.Health : [];
        return health.some((h) => /x509|certificate|not yet valid|expired|clock/i.test(String(h)));
    }

    _maybeCheckClock(k) {
        if (k === 'connected') return Promise.resolve();
        const opts = this._apiOpts || {};
        if (opts.disableClockCheck && !opts.clockEndpoints) return Promise.resolve();
        const now = Date.now();
        if (now - this._lastClockCheckAt < 30000) return Promise.resolve();
        this._lastClockCheckAt = now;
        return tsapi.checkClockSkew(opts)
            .then((res) => {
                if (res) {
                    this._clock = res;
                    this._render();
                }
            })
            .catch(() => {});
    }

    _refreshState(immediateActivate) {
        this._env = tsapi.readEnvironment(this._apiOpts);
        if (!this._bus && this._visible && this._env.socketExists) {
            this._connectBus();
        }
        return tsapi.status(this._apiOpts)
            .then((s) => {
                this._ts = s;
                this._tsErr = '';
                if (s && s.BackendState === 'Running') {
                    this._authUrl = '';
                } else if (s && tsapi.isValidAuthUrl(s.AuthURL)) {
                    this._authUrl = s.AuthURL.trim();
                } else if (!this._authUrl && this._env && this._env.cachedQr && (!s || !s.HaveNodeKey)) {
                    this._authUrl = this._env.cachedQr;
                }
                return tsapi.prefs(this._apiOpts).catch(() => null);
            }, (err) => {
                this._ts = null;
                this._prefs = null;
                const msg = errText(err);
                this._tsErr = /ENOENT|ECONNREFUSED|EACCES/.test(err.code || msg)
                    ? 'Không kết nối được socket Tailscale (' + (err.code || msg) + ')'
                    : msg;
                return null;
            })
            .then((p) => {
                if (p) this._prefs = p;
                this._render();

                const k = this._kind();
                const clockCheck = this._visible ? this._maybeCheckClock(k) : Promise.resolve();
                const now = Date.now();
                const shouldAutoActivate =
                    this._visible &&
                    !this._busy &&
                    !this._manualLoggedOut &&
                    this._ts !== null &&
                    !this._authUrl &&
                    (k === 'needslogin' || (k === 'starting' && !this._ts.HaveNodeKey)) &&
                    (immediateActivate || now - this._lastAutoTryAt >= AUTO_RETRY_MS);

                if (shouldAutoActivate) {
                    this._lastAutoTryAt = now;
                    return Promise.all([clockCheck, this._triggerActivate(false)]);
                }
                return clockCheck;
            });
    }

    _runAction(label, fn) {
        if (this._busy) return Promise.resolve();
        this._busy = true;
        this._say(label);
        const done = () => {
            this._busy = false;
            return this._refreshState(false);
        };
        return Promise.resolve()
            .then(fn)
            .then((res) => {
                if (res && tsapi.isValidAuthUrl(res.url)) {
                    this._authUrl = res.url.trim();
                }
                if (res && res.status) {
                    this._ts = res.status;
                }
            })
            .catch((e) => {
                this._log(label + ' failed: ' + errText(e));
                this._say('Lỗi: ' + errText(e));
            })
            .then(done, done);
    }

    _triggerActivate(forceNew) {
        this._manualLoggedOut = false;
        if (forceNew) {
            this._authUrl = '';
        }
        return this._runAction(
            forceNew ? 'Đang ép tạo phiên đăng nhập & mã QR mới...' : 'Đang kích hoạt Tailscale để lấy mã QR đăng nhập...',
            () => tsapi.activateQrLogin(Object.assign({}, this._apiOpts, { forceNew: !!forceNew }))
                .then((res) => {
                    if (res && res.url) {
                        this._say('Đã lấy được mã QR đăng nhập! Dùng điện thoại quét mã bên dưới.');
                    } else if (res && res.status && res.status.BackendState === 'Running') {
                        this._say('Xe đã kết nối vào mạng Tailnet thành công!');
                    } else if (this._env && !this._env.uplinkOnline) {
                        this._say('Chưa nhận được link QR vì xe chưa có mạng Internet Uplink (hãy kết nối Wi-Fi/4G trong MGU Store).');
                    } else {
                        this._say('Đã gửi lệnh mở phiên đăng nhập — đang chờ máy chủ Tailscale trả mã QR...');
                    }
                    return res;
                })
        );
    }

    _onPrimaryAction() {
        const k = this._kind();
        if (k === 'stopped') {
            return this._runAction('Đang kết nối lại Tailscale...', () => tsapi.connect(this._apiOpts));
        }
        if (k === 'connected' || k === 'approval') {
            return this._refreshState(false).then(() => {
                this._say('Đã làm mới trạng thái Tailscale.');
            });
        }
        return this._triggerActivate(false);
    }

    _toggleConnect() {
        const k = this._kind();
        if (k === 'connected') {
            return this._runAction('Đang tạm ngắt kết nối (vẫn giữ tài khoản)...', () => tsapi.disconnect(this._apiOpts));
        }
        if (k === 'stopped') {
            return this._runAction('Đang kết nối lại Tailnet...', () => tsapi.connect(this._apiOpts));
        }
        return this._triggerActivate(false);
    }

    _rename(name) {
        const label = name ? ('Đang đặt tên xe thành "' + name + '"...') : 'Đang đặt về tên mặc định (mgu)...';
        return this._runAction(label, () => tsapi.setHostname(name, this._apiOpts))
            .then(() => {
                this._say('Đã lưu tên xe: ' + (name || 'mgu'));
                return this._closeToMain(S.manage);
            });
    }

    _confirmLogout() {
        this._manualLoggedOut = false;
        this._authUrl = '';
        return this._closeState(S.logout)
            .then(() => this._closeToMain(S.manage))
            .then(() => this._runAction('Đang đăng xuất và cấp mã QR mới...', () => tsapi.logout(this._apiOpts)
                .then(() => tsapi.activateQrLogin(Object.assign({}, this._apiOpts, { forceNew: true })))));
    }

    /* ---- RHMI Differential Rendering ---- */

    _set(name, cell, value, type, row) {
        const r = row || 0;
        const comp = this._components[name];
        let targetCell = cell;
        if (this._hmi === 'ID8' && !ID8_LABELS.has(name)) {
            targetCell = ID8_CELLS[cell] || cell;
        }
        const key = name + '.' + r + '.' + targetCell;
        if (!comp || this._written[key] === value) return;
        this._written[key] = value;
        Promise.resolve(comp.setValue(r, targetCell, value, type))
            .catch((e) => this._log('setValue ' + key + ' failed: ' + errText(e)));
    }

    _show(name, visible) {
        const comp = this._components[name];
        const v = !!visible;
        const key = name + '.visible';
        if (!comp || this._written[key] === v) return;
        this._written[key] = v;
        Promise.resolve(comp.setProperty('Visible', v ? 1 : 0, 'UInt'))
            .catch((e) => this._log('setProperty Visible ' + name + ' failed: ' + errText(e)));
    }

    _enable(name, enabled) {
        const comp = this._components[name];
        const v = !!enabled;
        const key = name + '.enabled';
        if (!comp || this._written[key] === v) return;
        this._written[key] = v;
        Promise.resolve(comp.setProperty('Enabled', v ? 1 : 0, 'UInt'))
            .catch((e) => this._log('setProperty Enabled ' + name + ' failed: ' + errText(e)));
    }

    _text(name, text) {
        const val = text ? String(text) : '';
        if (val) {
            this._set(name, 'Text', val, 'Text');
        }
        this._show(name, !!val);
    }

    _cleanStaleQr() {
        const dir = qrDir(this._qrBaseDir);
        try {
            fs.readdirSync(dir)
                .filter((n) => n.indexOf(QR_PREFIX) === 0)
                .forEach((n) => {
                    try { fs.unlinkSync(path.join(dir, n)); } catch (e) { /* ignore */ }
                });
        } catch (e) {
            /* directory not created yet */
        }
    }

    _showQr(url) {
        const comp = this._components[C.qrPic];
        const rhmi = this.rhmiApplication;
        const cleanUrl = tsapi.isValidAuthUrl(url) ? url.trim() : '';
        this._show(C.qrPic, !!cleanUrl);
        if (this._qr.key === cleanUrl || !comp || !rhmi) return;

        this._qr.key = cleanUrl;
        this._qr.chain = this._qr.chain.then(() => {
            const bundle = rhmi.getResourceBundle();
            const oldFile = this._qr.file;
            if (!cleanUrl) {
                this._qr.file = null;
                return oldFile ? this._retireQr(bundle, oldFile) : undefined;
            }
            const dir = qrDir(this._qrBaseDir);
            mkdirpNode8(dir);
            try { fs.chmodSync(dir, 0o755); } catch (e) { /* ignore */ }

            const rendered = qr.qrPng(cleanUrl, { maxPx: 360 });
            const file = path.join(dir, QR_PREFIX + Date.now() + '.png');
            fs.writeFileSync(file, rendered.png);
            try { fs.chmodSync(file, 0o644); } catch (e) { /* ignore */ }

            return Promise.resolve(bundle.createResourceHandles([file]))
                .then(() => comp.setValue(0, 'Graphic', file, 'ResourceId'))
                .then(() => rhmi.flush())
                .then(() => {
                    this._qr.file = file;
                    this._log('QR rendered ' + rendered.width + 'x' + rendered.height + ' (' + rendered.modules + ' modules)');
                    return oldFile ? this._retireQr(bundle, oldFile) : undefined;
                }, (err) => this._retireQr(bundle, file).then(() => { throw err; }));
        }).catch((err) => {
            this._qr.key = null;
            this._log('QR render error: ' + errText(err));
        });
    }

    _retireQr(bundle, file) {
        return Promise.resolve()
            .then(() => bundle.destroyResourceHandles([file]))
            .catch(() => {})
            .then(() => {
                try { fs.unlinkSync(file); } catch (e) { /* already removed */ }
            });
    }

    _buildMainStatus(k) {
        const env = this._env || {};
        const netTag = env.uplinkOnline
            ? ('Internet: Online' + (env.uplinkDevice ? ' (' + env.uplinkDevice + ')' : ''))
            : ('Internet Uplink: ' + (env.uplinkState || 'Offline'));
        const dnsTag = (env.dnsServers && env.dnsServers.length)
            ? ('DNS: ' + env.dnsServers.slice(0, 2).join(', '))
            : 'DNS: Chưa có';
        const recentNote = (this._note && Date.now() - this._noteAt <= MSG_HOLD_MS) ? this._note : '';

        if (k === 'connected') {
            const name = this._tailnetName();
            const ip = this._tailnetIp() || '--';
            const user = this._tailnetUser() || '--';
            return [
                'ĐÃ KẾT NỐI TAILNET — Tên: ' + name + ' | IP: ' + ip,
                'Tài khoản: ' + user + ' | SSH: ssh root@' + ip,
                recentNote || (netTag + ' | ' + dnsTag)
            ].join('\n');
        }
        if (k === 'login') {
            return [
                'QUÉT MÃ QR ĐỂ ĐĂNG NHẬP TAILSCALE (Tên xe: ' + this._tailnetName() + ')',
                'Mở camera điện thoại quét mã QR phía trên và bấm Approve / Connect.',
                recentNote || (netTag + ' | ' + dnsTag)
            ].join('\n');
        }
        if (k === 'approval') {
            return [
                'ĐANG CHỜ DUYỆT THIẾT BỊ (NeedsMachineAuth)',
                'Hãy mở trang quản trị Tailscale Admin Console và bấm Approve cho xe "' + this._tailnetName() + '".',
                recentNote || (netTag + ' | ' + dnsTag)
            ].join('\n');
        }
        if (k === 'stopped') {
            return [
                'ĐÃ TẠM NGẮT KẾT NỐI (vẫn giữ phiên đăng nhập)',
                'Bấm "Kết nối lại Tailscale" để vào lại mạng Tailnet ngay mà không cần quét lại QR.',
                recentNote || (netTag + ' | ' + dnsTag)
            ].join('\n');
        }
        const clockWrong = !!(this._clock && this._clock.wrong);
        const certError = this._hasCertError();
        if ((clockWrong || certError) && (k === 'needslogin' || k === 'starting' || k === 'down')) {
            const headline = clockWrong
                ? ('ĐỒNG HỒ XE BỊ SAI (Xe: ' + this._clock.localDate + ' | Chuẩn: ' + this._clock.serverDate + ') — Tailscale bị lỗi chứng chỉ SSL!')
                : 'LỖI CHỨNG CHỈ SSL (có thể đồng hồ xe bị sai ngày)!';
            const gpsHint = env.gpsSync
                ? ('GPS-Sync đang chạy (' + (env.gpsSync.source || 'init') + ', fix=' + (env.gpsSync.linuxFixCount || 0) + ') — bấm "Ép cấp mã QR mới" để thử lại.')
                : 'Cách sửa: Cài "gps-timesync" trong MGU Store rồi giữ nút Volume 30s (reboot MGU 1 lần) để dịch vụ chạy nền.';
            return [
                headline,
                gpsHint,
                recentNote || (netTag + ' | ' + dnsTag)
            ].join('\n');
        }
        if (k === 'down') {
            return [
                'DỊCH VỤ TAILSCALE CHƯA CHẠY HOẶC BỊ CHẶN SOCKET',
                this._tsErr || 'Hãy cài công cụ Tailscale (iteriodev-tailscale) hoặc cài thêm "Tailscale QR Fix (Root & DNS)" trong MGU Store.',
                netTag + ' | ' + dnsTag
            ].join('\n');
        }
        return [
            'ĐANG KÍCH HOẠT PHIÊN ĐĂNG NHẬP TAILSCALE (' + ((this._ts && this._ts.BackendState) || 'Starting') + ')',
            recentNote || (!env.uplinkOnline
                ? 'Xe chưa có mạng Internet Uplink! Hãy vào MGU Store -> Cài đặt -> kết nối Wi-Fi / 4G trước.'
                : 'Đang yêu cầu máy chủ Tailscale cấp link & mã QR đăng nhập...'),
            netTag + ' | ' + dnsTag
        ].join('\n');
    }

    _buildDiagStatus(k) {
        const env = this._env || {};
        const st = (this._ts && this._ts.BackendState) || 'N/A';
        const ver = (this._ts && this._ts.Version) ? String(this._ts.Version).split('-')[0] : 'N/A';
        const keyOk = (this._ts && this._ts.HaveNodeKey) ? 'Có' : 'Chưa có';
        const health = (this._ts && Array.isArray(this._ts.Health) && this._ts.Health.length)
            ? this._ts.Health.join('; ').slice(0, 140)
            : 'Tốt';
        const clockDiag = this._clock
            ? (this._clock.wrong
                ? ('SAI (' + this._clock.localDate + ' -> ' + this._clock.serverDate + ')')
                : ('Chuẩn (' + this._clock.localDate + ')'))
            : 'Chưa kiểm tra';
        const gpsDiag = env.gpsSync
            ? ((env.gpsSync.source || 'init') + '/fix=' + (env.gpsSync.linuxFixCount || 0) +
                (env.gpsSync.gpsSkewedDate ? ('/gpsBad=' + env.gpsSync.gpsSkewedDate) : ''))
            : 'chưa chạy (cần reboot 1 lần)';
        return [
            'Tailscale: ' + ver + ' | Backend: ' + st + ' (' + k + ') | NodeKey: ' + keyOk,
            'Socket: ' + (env.socketPath || '--') + ' (' + (env.socketExists ? env.socketMode : 'missing') + ')',
            'Uplink: ' + (env.uplinkState || 'missing') + ' | DNS: ' + ((env.dnsServers && env.dnsServers.join(',')) || 'trống') + ' | Clock: ' + clockDiag + ' | GPS-Sync: ' + gpsDiag,
            'Health: ' + (this._tsErr || health)
        ].join('\n');
    }

    _render() {
        if (!this.rhmiApplication || this._shutdownPromise) return;
        const k = this._kind();
        const qrUrl = (k === 'login' && this._authUrl) ? this._authUrl : '';

        const primaryLabel = this._busy
            ? 'Đang xử lý...'
            : k === 'stopped'
                ? 'Kết nối lại Tailscale'
                : k === 'connected'
                    ? 'Làm mới trạng thái (Đã kết nối)'
                    : qrUrl
                        ? 'Lấy mã QR mới / Làm mới'
                        : 'Kích hoạt ngay để hiện mã QR';

        this._set(C.actionBtn, 'Text', primaryLabel, 'Text');
        this._enable(C.actionBtn, !this._busy);

        this._showQr(qrUrl);
        this._text(C.urlLabel, qrUrl ? ('Link đăng nhập: ' + qrUrl.replace(/^https?:\/\//, '')) : '');
        this._text(C.statusText, this._buildMainStatus(k));

        this._set(C.forceBtn, 'Text', 'Ép cấp mã QR mới (Force Re-auth)', 'Text');
        this._enable(C.forceBtn, !this._busy && k !== 'down');
        this._show(C.forceBtn, k !== 'connected');

        const rightCol = k === 'connected'
            ? (this._tailnetIp() || 'Connected')
            : k === 'login'
                ? 'Sẵn sàng quét QR'
                : ((this._ts && this._ts.BackendState) || 'Offline');
        this._set(C.manageRow, 'Text1stCol', 'Quản lý tên xe & Chẩn đoán', 'Text');
        this._set(C.manageRow, 'Text2ndCol', rightCol, 'Text');

        // Manage sub-screen
        this._text(C.diagText, this._buildDiagStatus(k));
        this._enable(C.hostBmwBtn, !this._busy && k !== 'down');
        this._enable(C.hostCarBtn, !this._busy && k !== 'down');
        this._enable(C.hostDefBtn, !this._busy && k !== 'down');

        const canToggle = k === 'connected' || k === 'stopped';
        this._set(
            C.toggleConnBtn,
            'Text',
            k === 'connected' ? 'Tạm ngắt kết nối (Giữ đăng nhập)' : 'Kết nối lại Tailnet',
            'Text'
        );
        this._show(C.toggleConnBtn, canToggle);
        this._enable(C.toggleConnBtn, !this._busy && canToggle);

        const canLogout = k === 'connected' || k === 'stopped' || !!(this._ts && this._ts.HaveNodeKey);
        this._show(C.openLogoutBtn, canLogout);
        this._enable(C.openLogoutBtn, !this._busy && canLogout);

        this._text(
            C.logoutInfo,
            'Xác nhận đăng xuất xe "' + this._tailnetName() + '" khỏi mạng Tailnet? Sau khi đăng xuất, ứng dụng sẽ tự động tạo mã QR mới để đăng nhập lại.'
        );
    }

    _onShutdown(reason) {
        if (this._shutdownPromise) return this._shutdownPromise;
        this._log('shutting down: ' + util.inspect(reason, { depth: 2 }));
        this._stopWatchers();
        this._shutdownPromise = Promise.resolve()
            .then(() => {
                if (this._qr.file && this.rhmiApplication) {
                    return this._retireQr(this.rhmiApplication.getResourceBundle(), this._qr.file);
                }
                return undefined;
            })
            .catch(() => {})
            .then(() => this.destroyBundles())
            .catch(() => {})
            .then(() => process.exit(0));
        return this._shutdownPromise;
    }
}

if (require.main === module || !process.env.TSQR_NO_AUTOSTART) {
    const instance = new TailscaleQrApp();
    instance.start().catch((e) => {
        // eslint-disable-next-line no-console
        console.error('[tailscale_qr] start failed:', errText(e));
    });
}

module.exports = { TailscaleQrApp: TailscaleQrApp, S: S, C: C };
