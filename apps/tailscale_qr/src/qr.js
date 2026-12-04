'use strict';
/**
 * Generates a sharp, high-contrast RGBA PNG QR code buffer (Node 8 compatible,
 * zero external dependencies) for BMW RHMI ResourceBundle Graphic widgets on
 * both iDrive 7 (10.25" / 12.3") and iDrive 8 (14.9").
 */
const zlib = require('zlib');
const qrcode = require('./qrcode.js');

const QUIET = 4;
const DEFAULT_MAX_PX = 360;

const CRC_TABLE = (function () {
    const t = [];
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        t.push(c >>> 0);
    }
    return t;
}());

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
        c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
}

function qrMatrix(text) {
    const qr = qrcode(0, 'M');
    qr.addData(String(text));
    qr.make();
    const n = qr.getModuleCount();
    const rows = [];
    for (let r = 0; r < n; r += 1) {
        const row = [];
        for (let c = 0; c < n; c += 1) {
            row.push(qr.isDark(r, c));
        }
        rows.push(row);
    }
    return rows;
}

/**
 * Encodes text into a crisp black-on-white PNG QR image with a 4-module quiet zone.
 * Returns { png: Buffer, width: number, height: number, modules: number, scale: number }.
 */
function qrPng(text, opts) {
    const o = opts || {};
    const maxPx = o.maxPx || DEFAULT_MAX_PX;
    const matrix = qrMatrix(text);
    const modules = matrix.length;
    const total = modules + 2 * QUIET;
    const scale = Math.max(2, Math.floor(maxPx / total));
    const size = total * scale;

    const stride = 1 + size * 4;
    const raw = Buffer.alloc(size * stride, 0xff);

    for (let y = 0; y < size; y += 1) {
        raw[y * stride] = 0; // PNG filter type 0 (None)
    }

    for (let r = 0; r < modules; r += 1) {
        for (let c = 0; c < modules; c += 1) {
            if (!matrix[r][c]) continue;
            const y0 = (r + QUIET) * scale;
            const x0 = (c + QUIET) * scale;
            for (let dy = 0; dy < scale; dy += 1) {
                const rowBase = (y0 + dy) * stride + 1;
                for (let dx = 0; dx < scale; dx += 1) {
                    const p = rowBase + (x0 + dx) * 4;
                    raw[p] = 0x00;
                    raw[p + 1] = 0x00;
                    raw[p + 2] = 0x00;
                    raw[p + 3] = 0xff;
                }
            }
        }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8;  // 8 bits per channel
    ihdr[9] = 6;  // RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const idat = zlib.deflateSync(raw);
    const png = Buffer.concat([
        sig,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0))
    ]);

    return { png: png, width: size, height: size, modules: modules, scale: scale };
}

module.exports = { qrPng: qrPng, qrMatrix: qrMatrix, crc32: crc32, QUIET: QUIET };
