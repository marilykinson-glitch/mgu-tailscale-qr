'use strict';
/**
 * Generates ID7 and ID8 RHMI XML + uiDescription.json + string bundles in lockstep
 * for `tailscale_qr`, following the proven MGU Store dual-HMI widget conventions.
 */
const fs = require('fs');
const path = require('path');

const PKG = path.join(__dirname, '..', 'package');
const DIR = (hmi) => path.join(PKG, 'rhmiData', 'uiDescriptions', hmi);
const TEXTS = path.join(PKG, 'rhmiData', 'variantGroups', 'Common', 'texts');

const button = (id, name, text) => ({ id, kind: 'button', name, text, focusable: 3 });
const row = (id, name, text) => ({ id, kind: 'row', name, text, focusable: 3 });
const label = (id, name, text) => ({ id, kind: 'label', name, text: text || '', focusable: 0 });
const text = (id, name, t) => ({ id, kind: 'text', name, text: t || '', focusable: 0 });
const picture = (id, name) => ({ id, kind: 'picture', name, focusable: 0 });

const media = (primary, freq) => ({
    PrimaryText: primary,
    FrequencyText: freq || '',
    FrequencyVisible: freq !== null,
    IconVisible: false,
    ProgressVisible: false,
    IsPlaying: false
});

const WIDGETS = {
    ID7: {
        state: 'LT_State_Wide',
        button: (c) => ({ type: 'button', widget: 'LT_Button_1Row', cells: { Text: c.text } }),
        row: (c) => ({ type: 'button', widget: 'LT_Button_1Row_2Col7030_2Text', cells: { Text1stCol: c.text, Text2ndCol: '' } }),
        label: (c) => ({ type: 'label', widget: 'LT_Label_1Row', cells: { Text: c.text } }),
        text: (c) => ({ type: 'label', widget: 'LT_Label_4Row_1TextDyn', cells: { Text: c.text } }),
        picture: () => ({ type: 'label', widget: 'LT_Label_1Graphic_Scalable', cells: {} })
    },
    ID8: {
        state: 'LT_State_Wide_List',
        button: (c) => ({ type: 'button', widget: 'LT_Button_MediaEntry_1Row', cells: media(c.text, null) }),
        row: (c) => ({ type: 'button', widget: 'LT_Button_MediaEntry_1Row', cells: media(c.text, '') }),
        label: (c) => ({ type: 'label', widget: 'LT_ScrollLabel', cells: { Text: c.text } }),
        text: (c) => ({ type: 'label', widget: 'LT_ScrollLabel', cells: { Text: c.text } }),
        picture: () => ({ type: 'label', widget: null, cells: {} })
    }
};

const sid = (words) => 'SID_TSQR_' + words
    .replace(/\?/g, ' Q')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '');

const words = (val, rawSid) => (rawSid
    ? { value: rawSid, type: 'StringId' }
    : (val ? { value: sid(val), type: 'StringId' } : { value: '', type: 'Text' }));

const MAIN = {
    id: 1,
    name: 'ST_OnlineApps_TailscaleQr',
    titleId: 10,
    title: { value: 'SID_TSQR_TITLE', type: 'StringId' },
    titleText: 'Tailscale QR',
    parent: null,
    components: [
        button(20, 'tsActionBtn', 'Activate QR'),
        picture(21, 'tsQrPic'),
        label(22, 'tsUrlLabel'),
        text(23, 'tsStatusText', 'Tailscale QR'),
        button(24, 'tsForceBtn', 'Force new QR'),
        row(25, 'tsManageRow', 'Manage and diagnostics')
    ]
};

const MANAGE = {
    id: 2,
    name: 'ST_OnlineApps_TailscaleQrManage',
    titleId: 11,
    title: words('Manage Tailscale'),
    titleText: 'Manage Tailscale',
    parent: MAIN.id,
    components: [
        text(30, 'tsDiagText', 'Diagnostics'),
        button(31, 'tsHostBmwBtn', 'Set name bmw mgu'),
        button(32, 'tsHostCarBtn', 'Set name mgu car'),
        button(33, 'tsHostDefBtn', 'Reset default name'),
        button(34, 'tsToggleConnBtn', 'Disconnect or connect'),
        button(35, 'tsOpenLogoutBtn', 'Log out'),
        button(36, 'tsBackManageBtn', 'Back')
    ]
};

const LOGOUT = {
    id: 3,
    name: 'ST_OnlineApps_TailscaleQrLogout',
    titleId: 12,
    title: words('Log out?'),
    titleText: 'Log out?',
    parent: MANAGE.id,
    components: [
        text(40, 'tsLogoutInfo', 'Confirm log out'),
        button(41, 'tsLogoutCancelBtn', 'Cancel'),
        button(42, 'tsLogoutConfirmBtn', 'Confirm log out')
    ]
};

const BASE_STATES = [MAIN, MANAGE, LOGOUT];

const VI_TEXTS = {
    SID_TSQR_TITLE: 'Tailscale QR',
    [sid('Activate QR')]: 'Kích hoạt ngay để hiện mã QR',
    [sid('Tailscale QR')]: 'Đang đọc trạng thái Tailscale trên xe...',
    [sid('Force new QR')]: 'Ép cấp mã QR mới (Force Re-auth)',
    [sid('Manage and diagnostics')]: 'Quản lý tên xe & Chẩn đoán',
    [sid('Manage Tailscale')]: 'Quản lý & Chẩn đoán Tailscale',
    [sid('Diagnostics')]: 'Đang đọc thông số chẩn đoán...',
    [sid('Set name bmw mgu')]: 'Đặt tên xe trên Tailnet: bmw-mgu',
    [sid('Set name mgu car')]: 'Đặt tên xe trên Tailnet: mgu-car',
    [sid('Reset default name')]: 'Về tên mặc định (mgu)',
    [sid('Disconnect or connect')]: 'Tạm ngắt / Kết nối lại',
    [sid('Log out')]: 'Đăng xuất khỏi Tailnet...',
    [sid('Back')]: 'Quay lại màn hình QR',
    [sid('Log out?')]: 'Đăng xuất khỏi Tailnet?',
    [sid('Confirm log out')]: 'Xác nhận đăng xuất',
    [sid('Cancel')]: 'Huỷ'
};

function statesFor(hmi) {
    let list = BASE_STATES.map((s) => Object.assign({}, s, { components: s.components.slice() }));
    if (hmi === 'ID8') {
        list = list.map((s) => Object.assign({}, s, { parent: null }));
        list[0].components.push(Object.assign(label(70, 'tsHmiID8', ''), { visible: 0 }));
    }
    return list;
}

function widgetOf(hmi, c) {
    return WIDGETS[hmi][c.kind](c);
}

function xml(hmi) {
    const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<application>'];
    statesFor(hmi).forEach((s) => {
        lines.push(`    <container id="${s.id}" type="state" widget="${WIDGETS[hmi].state}">`);
        if (s.parent) {
            lines.push(`        <property id="9" value="${s.parent}"/>`);
        }
        lines.push(
            `        <layoutGroup id="${100 + 2 * s.id}" name="Titlebar">`,
            `            <component id="${s.titleId}" type="title">`,
            '                <property id="2" value="1"/>',
            '            </component>',
            '        </layoutGroup>',
            `        <layoutGroup id="${101 + 2 * s.id}" name="List">`,
            '            <property id="3" value="1"/>'
        );
        s.components.forEach((c) => {
            const w = widgetOf(hmi, c);
            lines.push(
                `            <component id="${c.id}" type="${w.type}"${w.widget ? ` widget="${w.widget}"` : ''}>`,
                `                <property id="2" value="${c.visible === 0 ? 0 : 1}"/>`,
                `                <property id="3" value="${c.focusable}"/>`,
                '            </component>'
            );
        });
        lines.push('        </layoutGroup>', '    </container>');
    });
    lines.push('</application>', '');
    return lines.join('\n');
}

function uiDescription(hmi) {
    const containers = {};
    statesFor(hmi).forEach((s) => {
        const components = {
            [s.titleId]: {
                type: 'title',
                name: `${s.name}_Title`,
                properties: { Visible: { value: 1, type: 'UInt' } },
                rows: [{ Text: s.title }]
            }
        };
        s.components.forEach((c) => {
            const w = widgetOf(hmi, c);
            const cells = {};
            Object.keys(w.cells).forEach((k) => {
                const v = w.cells[k];
                cells[k] = typeof v === 'boolean' ? { value: v, type: 'Bool' } : words(v);
            });
            components[c.id] = {
                type: w.type,
                name: c.name,
                properties: {
                    Visible: { value: c.visible === 0 ? 0 : 1, type: 'UInt' },
                    Focusable: { value: c.focusable, type: 'UInt' }
                },
                rows: [cells]
            };
        });
        containers[s.id] = Object.assign(
            { type: 'state', name: s.name },
            s.parent ? { properties: { ParentState: { value: s.parent, type: 'UInt' } } } : {},
            { components }
        );
    });
    return { schemaVersion: '1.3.0', containers };
}

function write() {
    ['ID7', 'ID8'].forEach((hmi) => {
        fs.mkdirSync(DIR(hmi), { recursive: true });
        fs.writeFileSync(path.join(DIR(hmi), 'application.xml'), xml(hmi));
        fs.writeFileSync(path.join(DIR(hmi), 'uiDescription.json'), JSON.stringify(uiDescription(hmi), null, 2) + '\n');
    });
    fs.mkdirSync(TEXTS, { recursive: true });
    const strings = Object.assign({ SID_TEMP_EMPTY: '' }, VI_TEXTS);
    ['en_GB.json', 'en_US.json'].forEach((n) => {
        fs.writeFileSync(path.join(TEXTS, n), JSON.stringify(strings, null, 2) + '\n');
    });
}

if (require.main === module) {
    write();
    console.log('Generated ID7 & ID8 RHMI descriptions and string bundles.');
}

module.exports = { write, statesFor, uiDescription, xml };
