'use strict';
const fs = require('fs');

try {
    fs.unlinkSync('/run/iteriodev-tailscale/qr-url.txt');
} catch (e) {
    /* already absent */
}
console.log(JSON.stringify({ status: 'cleaned cached QR URL' }));
