// Generates the tray and app icons (a little notepad) as PNGs. No dependencies.
//   node scripts/make-icons.js
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function png(w, h, rgba) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Signed distance to a rounded rectangle centred at (cx, cy).
const rrect = (x, y, cx, cy, hw, hh, r) => {
  const qx = Math.abs(x - cx) - hw + r, qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
};

// Shapes in a 0..1 unit square. `fill` paints the page, `ink` the outline + text lines.
function render(size, { bg, page, ink, outline }) {
  const S = 4, buf = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    let acc = [0, 0, 0, 0];
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const x = (px + (sx + 0.5) / S) / size, y = (py + (sy + 0.5) / S) / size;
      let c = [0, 0, 0, 0];
      const over = (col) => { const a = col[3] / 255; c = [col[0] * a + c[0] * (1 - a), col[1] * a + c[1] * (1 - a), col[2] * a + c[2] * (1 - a), 255 * (a + c[3] / 255 * (1 - a))]; };
      if (bg && rrect(x, y, 0.5, 0.5, 0.46, 0.46, 0.2) < 0) over(bg);
      const d = rrect(x, y, 0.5, 0.52, 0.3, 0.37, 0.07);
      if (page && d < 0) over(page);
      if (outline && Math.abs(d) < outline) over(ink);
      for (const ly of [0.34, 0.48, 0.62]) {
        const len = ly === 0.62 ? 0.24 : 0.34;
        if (Math.abs(y - ly) < 0.035 && x > 0.33 && x < 0.33 + len) over(ink);
      }
      acc = acc.map((v, i) => v + c[i]);
    }
    const o = (py * size + px) * 4;
    const a = acc[3] / (S * S);
    for (let i = 0; i < 3; i++) buf[o + i] = a ? Math.round(acc[i] / (S * S) / (a / 255)) : 0;
    buf[o + 3] = Math.round(a);
  }
  return png(size, size, buf);
}

const write = (rel, data) => { fs.mkdirSync(path.dirname(path.join(ROOT, rel)), { recursive: true }); fs.writeFileSync(path.join(ROOT, rel), data); console.log('wrote', rel); };
const black = [0, 0, 0, 255];
// macOS menu bar: black-on-transparent template image (the OS recolours it for light/dark).
write('electron/assets/trayTemplate.png', render(16, { ink: black, outline: 0.06 }));
write('electron/assets/trayTemplate@2x.png', render(32, { ink: black, outline: 0.05 }));
// Windows tray: coloured so it reads on light and dark taskbars.
const blue = [47, 111, 222, 255], white = [255, 255, 255, 255];
write('electron/assets/tray.png', render(32, { bg: blue, page: white, ink: blue }));
// App icon (electron-builder makes .icns / .ico from this).
write('build/icon.png', render(1024, { bg: blue, page: white, ink: blue }));
