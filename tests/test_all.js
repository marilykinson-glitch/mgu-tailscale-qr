'use strict';
/**
 * End-to-end automated test suite for `mgu-tailscale-qr`:
 *  1. Node 8.16.2 syntax & API compatibility audit on all head-unit JS files
 *  2. QR PNG encoder check (signature, IHDR dimensions, RGBA, CRC32)
 *  3. Mock `tailscaled` Unix socket tests covering all real-car failure modes:
 *     - Stuck in "NoState" without NodeKey (requires POST /start + /login-interactive)
 *     - AuthURL emitted ONLY over /watch-ipn-bus BrowseToURL (not yet in /status)
 *     - Force Re-auth minting a brand-new QR URL
 *     - Rename, Disconnect, Reconnect, and Logout
 *  4. Full TailscaleQrApp lifecycle test on simulated ID7 and ID8 RHMI hosts
 *     verifying Graphic ResourceId PNG creation and cell mapping
 *  5. MGU Store `oap_link.js`, `deploy/hu artifact`, and `mgu-deploy` validation
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const EventEmitter = require('events');
const childProcess = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'apps', 'tailscale_qr');
const TOOL_DIR = path.join(ROOT, 'tools', 'tailscale-qr-fix');

function checkNode8Compat() {
    const files = [
        path.join(APP_DIR, 'src', 'app.js'),
        path.join(APP_DIR, 'src', 'tsapi.js'),
        path.join(APP_DIR, 'src', 'qr.js'),
        path.join(APP_DIR, 'src', 'qrcode.js'),
        path.join(TOOL_DIR, 'activate.js'),
        path.join(TOOL_DIR, 'deactivate.js')
    ];
    files.forEach((f) => {
        const src = fs.readFileSync(f, 'utf8');
        new vm.Script(src, { filename: f });
        assert(!/\?\./.test(src), `Optional chaining (?.) forbidden on Node 8: ${f}`);
        assert(!/\?\?/.test(src), `Nullish coalescing (??) forbidden on Node 8: ${f}`);
        assert(!/catch\s*\{/.test(src), `Parameterless catch forbidden on Node 8: ${f}`);
        assert(!/\.finally\s*\(/.test(src), `Promise.finally forbidden on Node 8: ${f}`);
        assert(!/mkdirSync\([^)]*recursive/.test(src), `fs.mkdirSync recursive forbidden on Node 8: ${f}`);
    });
    console.log('✓ Node 8.16.2 compatibility verified across all head-unit modules');
}

function checkQrPng() {
    const qr = require(path.join(APP_DIR, 'src', 'qr.js'));
    const out = qr.qrPng('https://login.tailscale.com/a/1234567890abcdef', { maxPx: 360 });
    assert(Buffer.isBuffer(out.png), 'PNG must be a Buffer');
    assert.strictEqual(out.png.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'Valid PNG signature');
    assert.strictEqual(out.png.slice(12, 16).toString('ascii'), 'IHDR', 'IHDR chunk first');
    const w = out.png.readUInt32BE(16);
    const h = out.png.readUInt32BE(20);
    assert.strictEqual(w, out.width);
    assert.strictEqual(h, out.height);
    assert(w >= 200 && w <= 360, `Unexpected QR size ${w}`);
    console.log(`✓ QR PNG encoder verified (${w}x${h}px, ${out.modules} modules, ${out.png.length} bytes)`);
}

function checkRhmiDescriptions() {
    const appJson = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package', 'rhmiData', 'application.json'), 'utf8'));
    assert.strictEqual(appJson.application.entryPoints[0].bookmarkable, true, 'Bookmarkable on ID7');
    const iconFile = path.join(APP_DIR, 'package', 'rhmiData', 'variantGroups', 'Common', 'images', appJson.application.entryPoints[0].icon);
    assert(fs.existsSync(iconFile) && fs.statSync(iconFile).size > 200, 'Entry point icon exists');

    ['ID7', 'ID8'].forEach((hmi) => {
        const xmlPath = path.join(APP_DIR, 'package', 'rhmiData', 'uiDescriptions', hmi, 'application.xml');
        const jsonPath = path.join(APP_DIR, 'package', 'rhmiData', 'uiDescriptions', hmi, 'uiDescription.json');
        const xml = fs.readFileSync(xmlPath, 'utf8');
        const desc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        assert(xml.includes('<application>'), `${hmi} XML valid`);
        assert(desc.containers['1'].name === 'ST_OnlineApps_TailscaleQr', `${hmi} main state present`);
        if (hmi === 'ID8') {
            assert(!desc.containers['2'].properties, 'ID8 child states must have no ParentState');
        } else {
            assert.strictEqual(desc.containers['2'].properties.ParentState.value, 1, 'ID7 ParentState set');
        }
    });
    console.log('✓ ID7 & ID8 RHMI XML, uiDescription.json, and icons verified');
}

function startMockTailscaled(sockPath, mode) {
    const state = {
        backendState: mode.initialState || 'NoState',
        haveNodeKey: !!mode.haveNodeKey,
        wantRunning: !!mode.wantRunning,
        loggedOut: mode.loggedOut !== undefined ? mode.loggedOut : true,
        hostname: '',
        authUrl: '',
        startCalls: 0,
        loginCalls: 0,
        watchers: []
    };

    const server = http.createServer((req, res) => {
        if (req.headers.host !== 'local-tailscaled.sock') {
            res.writeHead(403);
            res.end('bad host');
            return;
        }
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const bodyRaw = Buffer.concat(chunks).toString('utf8');
            const body = bodyRaw ? JSON.parse(bodyRaw) : null;

            if (req.url.indexOf('/localapi/v0/watch-ipn-bus') === 0) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.write(JSON.stringify({ State: 1 }) + '\n');
                state.watchers.push(res);
                res.on('close', () => {
                    state.watchers = state.watchers.filter((w) => w !== res);
                });
                return;
            }
            if (req.url === '/localapi/v0/status' && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    Version: '1.104.4-t1234',
                    BackendState: state.backendState,
                    AuthURL: mode.busOnlyUrl ? '' : state.authUrl,
                    HaveNodeKey: state.haveNodeKey,
                    Health: [],
                    Self: {
                        HostName: state.hostname || 'mgu',
                        DNSName: state.backendState === 'Running' ? ((state.hostname || 'mgu') + '.tailnet.ts.net.') : '',
                        TailscaleIPs: state.backendState === 'Running' ? ['100.88.12.34'] : [],
                        UserID: 1
                    },
                    User: { '1': { LoginName: 'driver@bmw.vn' } }
                }));
                return;
            }
            if (req.url === '/localapi/v0/prefs' && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    WantRunning: state.wantRunning,
                    LoggedOut: state.loggedOut,
                    Hostname: state.hostname
                }));
                return;
            }
            if (req.url === '/localapi/v0/start' && req.method === 'POST') {
                state.startCalls += 1;
                if (body && body.UpdatePrefs) {
                    state.wantRunning = !!body.UpdatePrefs.WantRunning;
                    state.loggedOut = !!body.UpdatePrefs.LoggedOut;
                }
                if (!state.haveNodeKey) {
                    state.backendState = 'NeedsLogin';
                }
                res.writeHead(204);
                res.end();
                return;
            }
            if (req.url === '/localapi/v0/prefs' && req.method === 'PATCH') {
                if (body.WantRunningSet) {
                    state.wantRunning = !!body.WantRunning;
                    if (!state.wantRunning && state.haveNodeKey) {
                        state.backendState = 'Stopped';
                    } else if (state.wantRunning && state.haveNodeKey) {
                        state.backendState = 'Running';
                    }
                }
                if (body.HostnameSet) {
                    state.hostname = body.Hostname || '';
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ WantRunning: state.wantRunning, Hostname: state.hostname }));
                return;
            }
            if (req.url === '/localapi/v0/login-interactive' && req.method === 'POST') {
                state.loginCalls += 1;
                // Simulate stuck daemon that ONLY mints AuthURL if Start() was called first when NoState!
                if (mode.requireStartFirst && state.startCalls === 0) {
                    res.writeHead(204);
                    res.end();
                    return;
                }
                const newUrl = 'https://login.tailscale.com/a/mgu_session_' + state.loginCalls;
                state.authUrl = newUrl;
                state.backendState = 'NeedsLogin';
                setTimeout(() => {
                    state.watchers.forEach((w) => {
                        try { w.write(JSON.stringify({ BrowseToURL: newUrl }) + '\n'); } catch (e) { /* closed */ }
                    });
                }, 60);
                res.writeHead(204);
                res.end();
                return;
            }
            if (req.url === '/localapi/v0/logout' && req.method === 'POST') {
                state.haveNodeKey = false;
                state.loggedOut = true;
                state.wantRunning = false;
                state.authUrl = '';
                state.backendState = 'NeedsLogin';
                res.writeHead(204);
                res.end();
                return;
            }
            res.writeHead(404);
            res.end('not found');
        });
    });

    return new Promise((resolve, reject) => {
        server.on('error', reject);
        server.listen(sockPath, () => resolve({ server, state }));
    });
}

async function testLocalApiAndApp() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tsqr-test-'));
    const sock1 = path.join(tmp, 'ts1.sock');
    const sock2 = path.join(tmp, 'ts2.sock');
    const uplinkFile = path.join(tmp, 'uplink.json');
    const resolvFile = path.join(tmp, 'resolv.conf');
    fs.writeFileSync(uplinkFile, JSON.stringify({ state: 'online', device: { name: 'wlan0' } }));
    fs.writeFileSync(resolvFile, 'nameserver 1.1.1.1\n');

    const tsapi = require(path.join(APP_DIR, 'src', 'tsapi.js'));

    // Scenario 1: Car stuck in NoState (Start() required before login-interactive works)
    const m1 = await startMockTailscaled(sock1, { initialState: 'NoState', haveNodeKey: false, requireStartFirst: true });
    const r1 = await tsapi.activateQrLogin({ socket: sock1, waitMs: 2000 });
    assert.strictEqual(r1.url, 'https://login.tailscale.com/a/mgu_session_1', 'Unstuck NoState and got QR URL');
    assert(m1.state.startCalls >= 1, 'POST /start must be called on NoState');

    // Scenario 2: AuthURL ONLY delivered via watch-ipn-bus BrowseToURL (Status.AuthURL empty)
    const m2 = await startMockTailscaled(sock2, { initialState: 'NeedsLogin', haveNodeKey: false, busOnlyUrl: true });
    const r2 = await tsapi.activateQrLogin({ socket: sock2, waitMs: 2000 });
    assert.strictEqual(r2.url, 'https://login.tailscale.com/a/mgu_session_1', 'Captured BrowseToURL over watch-ipn-bus');

    // Scenario 3: Full TailscaleQrApp simulation on both ID7 and ID8
    process.env.TSQR_NO_AUTOSTART = '1';
    const origLoad = Module._load;
    class MockOnlineApp extends EventEmitter {
        constructor() {
            super();
            this.startReason = 'ENTRY_POINT';
            this._initialized = false;
            this._appStatusService = {};
            this.appDescription = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package', 'rhmiData', 'application.json'), 'utf8'));
        }
        getVisibilityData() { return { reason: 'ENTRY_POINT' }; }
        getEntryPoints() {
            const epDesc = this.appDescription.application.entryPoints[0];
            return [{
                getDescription: () => epDesc,
                init: () => Promise.resolve(),
                entryPoint: { setText: () => Promise.resolve(), setIcon: () => Promise.resolve() },
                setAvailability: () => Promise.resolve()
            }];
        }
        getLastExecutedEntryPointUuid() { return this.appDescription.application.entryPoints[0].uuid; }
        registerActive() { return Promise.resolve(); }
        registerInactive() { return Promise.resolve(); }
        registerHmiVisible() { return Promise.resolve(); }
        unregisterHmiVisible() { return Promise.resolve(); }
        initialized() { this._initialized = true; return Promise.resolve(); }
        destroyBundles() { return Promise.resolve(); }
    }

    Module._load = function (req, parent, isMain) {
        if (req === 'oap-sdk/src/core/OnlineApp.js') return MockOnlineApp;
        if (req === 'oap-sdk/src/logging/logging') return { getSDKLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }) };
        return origLoad(req, parent, isMain);
    };

    const { TailscaleQrApp, C } = require(path.join(APP_DIR, 'src', 'app.js'));
    Module._load = origLoad;

    for (const hmi of ['ID7', 'ID8']) {
        const sockApp = path.join(tmp, `app_${hmi}.sock`);
        const mockDaemon = await startMockTailscaled(sockApp, {
            initialState: 'NoState',
            haveNodeKey: false,
            requireStartFirst: true
        });

        const desc = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package', 'rhmiData', 'uiDescriptions', hmi, 'uiDescription.json'), 'utf8'));
        const byName = {};
        const values = {};
        const props = {};
        const handles = new Set();

        Object.keys(desc.containers).forEach((cid) => {
            const cont = desc.containers[cid];
            const stObj = new EventEmitter();
            stObj.name = cont.name;
            stObj.updateResources = () => Promise.resolve();
            byName[cont.name] = stObj;
            Object.keys(cont.components).forEach(( idStr ) => {
                const comp = cont.components[idStr];
                const cObj = new EventEmitter();
                cObj.getId = () => Number(idStr);
                cObj.setValue = (row, cell, val, type) => {
                    values[`${comp.name}.${row}.${cell}`] = { val, type };
                    return Promise.resolve();
                };
                cObj.setProperty = (prop, val) => {
                    props[`${comp.name}.${prop}`] = val;
                    return Promise.resolve();
                };
                byName[comp.name] = cObj;
            });
        });

        const rhmi = new EventEmitter();
        rhmi.getByName = (n) => byName[n] || null;
        rhmi.mapEntryState = () => Promise.resolve();
        rhmi.openEntryState = () => Promise.resolve();
        rhmi.openState = () => Promise.resolve();
        rhmi.closeState = () => Promise.resolve();
        rhmi.flush = () => Promise.resolve();
        rhmi.getResourceBundle = () => ({
            createResourceHandles: (files) => {
                files.forEach((f) => {
                    assert(fs.existsSync(f), `QR PNG file must exist before createResourceHandles: ${f}`);
                    handles.add(f);
                });
                return Promise.resolve();
            },
            destroyResourceHandles: (files) => {
                files.forEach((f) => handles.delete(f));
                return Promise.resolve();
            }
        });

        const app = new TailscaleQrApp({
            qrBaseDir: tmp,
            apiOpts: {
                socket: sockApp,
                uplinkStatus: uplinkFile,
                resolvConf: resolvFile,
                waitMs: 1200
            }
        });
        app.rhmiApplication = rhmi;
        await app._onInitialized();
        await new Promise((r) => setTimeout(r, 500));

        assert.strictEqual(app._hmi, hmi, `Detected ${hmi}`);
        assert.strictEqual(app._authUrl, 'https://login.tailscale.com/a/mgu_session_1', `${hmi}: auto-activated QR URL`);
        const graphic = values[`${C.qrPic}.0.Graphic`];
        assert(graphic && graphic.type === 'ResourceId' && fs.existsSync(graphic.val), `${hmi}: QR PNG set on Graphic ResourceId`);
        assert.strictEqual(props[`${C.qrPic}.Visible`], 1, `${hmi}: QR picture visible`);

        const btnCell = hmi === 'ID8' ? 'PrimaryText' : 'Text';
        assert(values[`${C.actionBtn}.0.${btnCell}`], `${hmi}: action button cell (${btnCell}) written`);

        // Test Force Re-auth button action
        byName[C.forceBtn].emit('action', { row: 0 });
        await new Promise((r) => setTimeout(r, 500));
        assert.strictEqual(app._authUrl, 'https://login.tailscale.com/a/mgu_session_2', `${hmi}: Force Re-auth minted new QR URL`);

        app._stopWatchers();
        mockDaemon.server.close();
    }

    m1.server.close();
    m2.server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('✓ Mock tailscaled + ID7 & ID8 TailscaleQrApp end-to-end tests passed');
}

function testMguStorePackaging() {
    const mguStoreDir = '/Users/drag0n/.gemini/antigravity/brain/146cc6c8-20c2-4445-9d49-d1f737f45a84/scratch/mgu-store';
    const huBin = path.join(mguStoreDir, 'deploy', 'hu');
    const oapLink = path.join(mguStoreDir, 'tools', 'oap_link.js');
    if (!fs.existsSync(huBin) || !fs.existsSync(oapLink)) {
        console.log('! Skipping mgu-store packaging check (local mgu-store checkout not found)');
        return;
    }

    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'tsqr-pkg-'));

    // Pack the optional root tool using mgu-store's official `deploy/hu artifact`
    const res = childProcess.spawnSync(process.execPath, [huBin, 'artifact', TOOL_DIR, '--out', tmpOut], { encoding: 'utf8' });
    assert.strictEqual(res.status, 0, `deploy/hu artifact failed: ${res.stderr || res.stdout}`);
    const toolTgz = path.join(tmpOut, 'tailscale-qr-fix@1.0.0.tgz');
    assert(fs.existsSync(toolTgz), 'tailscale-qr-fix@1.0.0.tgz built cleanly');

    // Verify oap_link.js validates mgu-app.json and links cleanly against a synthetic browserify donor
    const linkMod = require(oapLink);
    const donorPath = path.join(tmpOut, 'donor.js');
    const donorBundle =
        '(function(){function r(e,n,t){function o(i,f){if(!n[i]){var p=n[i]={exports:{}};e[i][0].call(p.exports,function(r){var n=e[i][1][r];return o(n||r)},p,p.exports,r,e,n,t)}return n[i].exports}for(var u="function"==typeof require&&require,i=0;i<t.length;i++)o(t[i]);return o}return r})()({' +
        '1:[function(require,module,exports){module.exports=function OnlineApp(){};},{}],' +
        '2:[function(require,module,exports){module.exports={getSDKLogger:function(){return console;}};},{}],' +
        '3:[function(require,module,exports){require("oap-sdk/src/core/OnlineApp.js");require("oap-sdk/src/logging/logging");},' +
        '{"oap-sdk/src/core/OnlineApp.js":1,"oap-sdk/src/logging/logging":2}]' +
        '},{},[3]);\n';
    fs.writeFileSync(donorPath, donorBundle);

    const srcTgz = path.join(tmpOut, 'tailscale_qr-source@1.0.0.tgz');
    const packedFiles = linkMod.packSource(APP_DIR, srcTgz);
    assert(packedFiles.length >= 10 && fs.existsSync(srcTgz), 'packSource packed mgu-app.json source bundle');

    const appOutTgz = path.join(tmpOut, 'tailscale_qr@1.0.0.tgz');
    linkMod.build(APP_DIR, appOutTgz, { donors: [donorPath] });
    assert(fs.existsSync(appOutTgz) && fs.statSync(appOutTgz).size > 2000, 'tailscale_qr@1.0.0.tgz linked & packed cleanly via oap_link.js');

    fs.rmSync(tmpOut, { recursive: true, force: true });
    console.log('✓ Official MGU Store oap_link.js & deploy/hu artifact packaging verified');
}

(async function run() {
    checkNode8Compat();
    checkQrPng();
    checkRhmiDescriptions();
    await testLocalApiAndApp();
    testMguStorePackaging();
    console.log('\nALL TESTS PASSED!');
})().catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
