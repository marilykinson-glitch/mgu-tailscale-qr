'use strict';
/**
 * Generates the 140x140 MGU Store & BMW Apps Menu tile icon (PNG) combining
 * the Tailscale mesh dots motif with a high-contrast QR corner badge.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { crc32 } = require('../src/qr.js');

const SIZE = 140;

function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
}

function makeIconPng() {
    const stride = 1 + SIZE * 4;
    const raw = Buffer.alloc(SIZE * stride, 0);

    const setPx = (x, y, r, g, b, a) => {
        if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
        const p = y * stride + 1 + x * 4;
        raw[p] = r;
        raw[p + 1] = g;
        raw[p + 2] = b;
        raw[p + 3] = a;
    };

    const fillRect = (x0, y0, w, h, r, g, b, a) => {
        for (let y = y0; y < y0 + h; y += 1) {
            for (let x = x0; x < x0 + w; x += 1) {
                setPx(x, y, r, g, b, a);
            }
        }
    };

    const fillCircle = (cx, cy, rad, r, g, b, a) => {
        const r2 = rad * rad;
        for (let y = Math.floor(cy - rad - 1); y <= Math.ceil(cy + rad + 1); y += 1) {
            for (let x = Math.floor(cx - rad - 1); x <= Math.ceil(cx + rad + 1); x += 1) {
                const dx = x + 0.5 - cx;
                const dy = y + 0.5 - cy;
                const d2 = dx * dx + dy * dy;
                if (d2 <= r2) {
                    setPx(x, y, r, g, b, a);
                }
            }
        }
    };

    // Rounded dark automotive card background (#111827 -> #1e293b) with subtle M-blue border
    const radius = 28;
    for (let y = 0; y < SIZE; y += 1) {
        for (let x = 0; x < SIZE; x += 1) {
            const cx = Math.max(radius, Math.min(SIZE - 1 - radius, x));
            const cy = Math.max(radius, Math.min(SIZE - 1 - radius, y));
            const d = Math.hypot(x - cx, y - cy);
            if (d <= radius) {
                const t = y / SIZE;
                const br = Math.round(16 + 12 * (1 - t));
                const bg = Math.round(24 + 18 * (1 - t));
                const bb = Math.round(42 + 28 * (1 - t));
                if (d >= radius - 2.2) {
                    setPx(x, y, 56, 189, 248, 255); // cyan-blue accent rim
                } else {
                    setPx(x, y, br, bg, bb, 255);
                }
            }
        }
    }

    // 3x3 Tailscale mesh dots (upper-left / center area)
    const active = [
        [1, 0, 1],
        [1, 1, 1],
        [0, 1, 0]
    ];
    for (let gr = 0; gr < 3; gr += 1) {
        for (let gc = 0; gc < 3; gc += 1) {
            const cx = 32 + gc * 24;
            const cy = 34 + gr * 24;
            if (active[gr][gc]) {
                fillCircle(cx, cy, 8.2, 248, 250, 252, 255);
            } else {
                fillCircle(cx, cy, 7.2, 71, 85, 105, 255);
            }
        }
    }

    // Crisp white QR badge in bottom-right corner
    const bx = 68, by = 68, bw = 54, bh = 54;
    fillRect(bx - 3, by - 3, bw + 6, bh + 6, 14, 165, 233, 255);
    fillRect(bx, by, bw, bh, 255, 255, 255, 255);

    const finder = (fx, fy) => {
        fillRect(fx, fy, 14, 14, 15, 23, 42, 255);
        fillRect(fx + 2, fy + 2, 10, 10, 255, 255, 255, 255);
        fillRect(fx + 4, fy + 4, 6, 6, 15, 23, 42, 255);
    };
    finder(bx + 4, by + 4);
    finder(bx + bw - 18, by + 4);
    finder(bx + 4, by + bh - 18);

    // Data modules in bottom-right of QR badge
    const mods = [
        [24, 24], [30, 24], [36, 24], [42, 24],
        [24, 30], [36, 30],
        [24, 36], [30, 36], [42, 36],
        [30, 42], [36, 42], [42, 42]
    ];
    mods.forEach(([mx, my]) => fillRect(bx + mx, by + my, 5, 5, 15, 23, 42, 255));

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(SIZE, 0);
    ihdr.writeUInt32BE(SIZE, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    return Buffer.concat([
        sig,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(raw)),
        pngChunk('IEND', Buffer.alloc(0))
    ]);
}

function write() {
    const png = makeIconPng();
    const imgDir = path.join(__dirname, '..', 'package', 'rhmiData', 'variantGroups', 'Common', 'images');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'ts_qr_icon.png'), png);
    fs.writeFileSync(path.join(__dirname, '..', 'icon.png'), png);
}

if (require.main === module) {
    write();
    console.log('Generated 140x140 ts_qr_icon.png and icon.png.');
}

module.exports = { makeIconPng, write };
