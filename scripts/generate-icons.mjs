import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const root = process.cwd();
const buildDir = path.join(root, 'build');
const publicDir = path.join(root, 'public');
fs.mkdirSync(buildDir, { recursive: true });
fs.mkdirSync(publicDir, { recursive: true });

// Kawaii Brutalist Palette (GEMINI.md)
const INDIGO = [0x2e, 0x1a, 0x47, 0xff]; // #2E1A47
const LAVENDER = [0xe6, 0xe6, 0xfa, 0xff]; // #E6E6FA
const SLATE = [0x1e, 0x1e, 0x2e, 0xff]; // #1E1E2E
const AMBER = [0xff, 0xfb, 0xeb, 0xff]; // #FFFBEB
const GOLD = [0xf5, 0x9e, 0x0b, 0xff]; // #F59E0B
const BLACK = [0x00, 0x00, 0x00, 0xff]; // #000000
const PINK = [0xf4, 0x72, 0xb6, 0xff]; // #F472B6 (neko ear accent)

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(size, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4, 0);
  const setPx = (x, y, col) => {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    if (ix < 0 || iy < 0 || ix >= size || iy >= size) return;
    const i = (iy * size + ix) * 4;
    rgba[i] = col[0];
    rgba[i + 1] = col[1];
    rgba[i + 2] = col[2];
    rgba[i + 3] = col[3];
  };
  const fillRect = (x0, y0, w, h, col) => {
    const sx = Math.round(x0 * size);
    const sy = Math.round(y0 * size);
    const ex = Math.round((x0 + w) * size);
    const ey = Math.round((y0 + h) * size);
    for (let y = sy; y < ey; y++) {
      for (let x = sx; x < ex; x++) setPx(x, y, col);
    }
  };
  const fillTri = (ax, ay, bx, by, cx, cy, col) => {
    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx) * size));
    const maxX = Math.min(size - 1, Math.ceil(Math.max(ax, bx, cx) * size));
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cy) * size));
    const maxY = Math.min(size - 1, Math.ceil(Math.max(ay, by, cy) * size));
    const area = (x1, y1, x2, y2, x3, y3) => (x1 - x3) * (y2 - y3) - (x2 - x3) * (y1 - y3);
    for (let y = minY; y <= maxY; y++) {
      const py = (y + 0.5) / size;
      for (let x = minX; x <= maxX; x++) {
        const px = (x + 0.5) / size;
        const d1 = area(px, py, ax, ay, bx, by);
        const d2 = area(px, py, bx, by, cx, cy);
        const d3 = area(px, py, cx, cy, ax, ay);
        const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
        const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
        if (!(hasNeg && hasPos)) setPx(x, y, col);
      }
    }
  };

  // Hard offset shadow block
  fillRect(0.11, 0.21, 0.82, 0.74, BLACK);

  // Cat ears (outer black border + indigo ear + pink inner)
  fillTri(0.12, 0.25, 0.16, 0.03, 0.37, 0.20, BLACK);
  fillTri(0.15, 0.23, 0.18, 0.08, 0.33, 0.21, INDIGO);
  fillTri(0.19, 0.22, 0.20, 0.13, 0.29, 0.21, PINK);

  fillTri(0.84, 0.25, 0.80, 0.03, 0.59, 0.20, BLACK);
  fillTri(0.81, 0.23, 0.78, 0.08, 0.63, 0.21, INDIGO);
  fillTri(0.77, 0.22, 0.76, 0.13, 0.67, 0.21, PINK);

  // Outer brutalist book frame
  fillRect(0.06, 0.16, 0.82, 0.74, BLACK);
  fillRect(0.10, 0.20, 0.74, 0.66, INDIGO);

  // Book spine strip
  fillRect(0.10, 0.20, 0.12, 0.66, SLATE);
  fillRect(0.22, 0.20, 0.03, 0.66, BLACK);

  // Lavender cover pages block
  fillRect(0.29, 0.27, 0.48, 0.52, BLACK);
  fillRect(0.32, 0.30, 0.42, 0.46, LAVENDER);

  // Minimalist pixel neko face on the book page
  fillRect(0.40, 0.44, 0.06, 0.06, BLACK);
  fillRect(0.60, 0.44, 0.06, 0.06, BLACK);
  fillRect(0.48, 0.54, 0.10, 0.04, BLACK);
  fillRect(0.51, 0.58, 0.04, 0.03, PINK);

  // Amber bookmark ribbon hanging top-right
  fillRect(0.60, 0.16, 0.16, 0.31, BLACK);
  fillRect(0.63, 0.16, 0.10, 0.26, AMBER);
  fillRect(0.63, 0.36, 0.10, 0.06, GOLD);

  // Whiskers / brutalist accent ticks
  fillRect(0.35, 0.67, 0.36, 0.04, INDIGO);
  return encodePng(size, rgba);
}

function buildIco(pngEntries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(pngEntries.length, 4);

  const dirs = [];
  let offset = 6 + pngEntries.length * 16;
  for (const { size, data } of pngEntries) {
    const dir = Buffer.alloc(16);
    dir[0] = size >= 256 ? 0 : size;
    dir[1] = size >= 256 ? 0 : size;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4); // planes
    dir.writeUInt16LE(32, 6); // bpp
    dir.writeUInt32LE(data.length, 8);
    dir.writeUInt32LE(offset, 12);
    offset += data.length;
    dirs.push(dir);
  }
  return Buffer.concat([header, ...dirs, ...pngEntries.map((e) => e.data)]);
}

const sizes = [16, 32, 64, 256];
const entries = sizes.map((size) => ({ size, data: renderIcon(size) }));
const png256 = entries[entries.length - 1].data;
fs.writeFileSync(path.join(buildDir, 'icon.png'), png256);
fs.writeFileSync(path.join(buildDir, 'icon.ico'), buildIco(entries));

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" shape-rendering="crispEdges">
  <rect x="28" y="54" width="210" height="190" fill="#000000"/>
  <polygon points="30,64 41,8 95,52" fill="#000000"/>
  <polygon points="38,59 46,20 84,54" fill="#2E1A47"/>
  <polygon points="49,56 51,33 74,54" fill="#F472B6"/>
  <polygon points="215,64 205,8 151,52" fill="#000000"/>
  <polygon points="207,59 200,20 161,54" fill="#2E1A47"/>
  <polygon points="197,56 194,33 172,54" fill="#F472B6"/>
  <rect x="15" y="41" width="210" height="190" fill="#000000"/>
  <rect x="26" y="51" width="189" height="169" fill="#2E1A47"/>
  <rect x="26" y="51" width="31" height="169" fill="#1E1E2E"/>
  <rect x="57" y="51" width="8" height="169" fill="#000000"/>
  <rect x="74" y="69" width="123" height="133" fill="#000000"/>
  <rect x="82" y="77" width="107" height="118" fill="#E6E6FA"/>
  <rect x="102" y="113" width="15" height="15" fill="#000000"/>
  <rect x="154" y="113" width="15" height="15" fill="#000000"/>
  <rect x="123" y="138" width="26" height="10" fill="#000000"/>
  <rect x="131" y="148" width="10" height="8" fill="#F472B6"/>
  <rect x="154" y="41" width="41" height="79" fill="#000000"/>
  <rect x="161" y="41" width="26" height="67" fill="#FFFBEB"/>
  <rect x="161" y="92" width="26" height="15" fill="#F59E0B"/>
  <rect x="90" y="172" width="92" height="10" fill="#2E1A47"/>
</svg>
`;
fs.writeFileSync(path.join(publicDir, 'icon.svg'), svg, 'utf8');
console.log('Generated Kawaii Brutalist icons: build/icon.png, build/icon.ico, public/icon.svg');
