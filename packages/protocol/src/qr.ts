/**
 * Minimal, zero-dependency ISO/IEC 18004 QR Code encoder (UTF-8 Byte mode, ECC Level M, versions 1..14).
 * Browser- and Node-compatible so Electron, Tauri, and Web renderers can generate crisp SVG QR codes
 * without pulling Node built-ins or external runtime packages.
 */

// Table 9 (ISO/IEC 18004) for Error Correction Level M, versions 1..14 (index 0 unused).
const ECC_PER_BLOCK_M = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24] as const;
const NUM_BLOCKS_M    = [0,  1,  1,  1,  2,  2,  4,  4,  4,  5,  5,  5,  8,  9,  9] as const;
const MAX_VERSION = 14;

export interface QrMatrix {
  version: number;
  size: number;
  /** Row-major boolean grid: `modules[y * size + x]` is true for a dark module. */
  modules: boolean[];
}

export interface QrSvgOptions {
  /** Quiet zone width in modules (ISO/IEC 18004 recommends 4; default 4). */
  margin?: number;
  /** Dark module color (default "#0f172a"). */
  dark?: string;
  /** Light background color (default "#ffffff"). */
  light?: string;
  /** Accessible label for screen readers. */
  label?: string;
}

function rawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

function dataCodewordCapacityM(version: number): number {
  const totalCodewords = Math.floor(rawDataModules(version) / 8);
  return totalCodewords - ECC_PER_BLOCK_M[version] * NUM_BLOCKS_M[version];
}

function alignmentPositions(version: number): number[] {
  if (version === 1) return [];
  const numAlign = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (numAlign * 2 - 2)) * 2;
  const result = [6];
  for (let pos = version * 4 + 10; result.length < numAlign; pos -= step) {
    result.splice(1, 0, pos);
  }
  return result;
}

function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function reedSolomonDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMultiply(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function reedSolomonRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (const byte of data) {
    const factor = byte ^ result[0];
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < divisor.length; i++) {
      result[i] ^= gfMultiply(divisor[i], factor);
    }
  }
  return result;
}

function appendBits(out: number[], value: number, bitCount: number): void {
  for (let i = bitCount - 1; i >= 0; i--) {
    out.push((value >>> i) & 1);
  }
}

function encodeDataCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const capacityBytes = dataCodewordCapacityM(version);
  const capacityBits = capacityBytes * 8;
  const countBits = version <= 9 ? 8 : 16;
  const bits: number[] = [];
  // Byte mode indicator: 0100
  appendBits(bits, 0b0100, 4);
  appendBits(bits, bytes.length, countBits);
  for (const byte of bytes) appendBits(bits, byte, 8);
  // Terminator (up to 4 zero bits)
  const terminator = Math.min(4, capacityBits - bits.length);
  appendBits(bits, 0, terminator);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);
  // Pad codewords 0xEC, 0x11 alternating
  let padToggle = 0;
  while (bits.length < capacityBits) {
    appendBits(bits, padToggle === 0 ? 0xec : 0x11, 8);
    padToggle ^= 1;
  }
  const codewords = new Uint8Array(capacityBytes);
  for (let i = 0; i < bits.length; i++) {
    codewords[i >>> 3] = (codewords[i >>> 3] << 1) | bits[i];
  }
  return codewords;
}

function addEccAndInterleave(data: Uint8Array, version: number): Uint8Array {
  const numBlocks = NUM_BLOCKS_M[version];
  const blockEccLen = ECC_PER_BLOCK_M[version];
  const rawCodewords = Math.floor(rawDataModules(version) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const shortDataLen = shortBlockLen - blockEccLen;
  const divisor = reedSolomonDivisor(blockEccLen);

  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < numBlocks; i++) {
    const dataLen = shortDataLen + (i < numShortBlocks ? 0 : 1);
    const block = data.subarray(offset, offset + dataLen);
    offset += dataLen;
    dataBlocks.push(block);
    eccBlocks.push(reedSolomonRemainder(block, divisor));
  }

  const out = new Uint8Array(rawCodewords);
  let k = 0;
  const maxDataLen = shortDataLen + (numShortBlocks < numBlocks ? 1 : 0);
  for (let i = 0; i < maxDataLen; i++) {
    for (let j = 0; j < numBlocks; j++) {
      if (i < dataBlocks[j].length) out[k++] = dataBlocks[j][i];
    }
  }
  for (let i = 0; i < blockEccLen; i++) {
    for (let j = 0; j < numBlocks; j++) {
      out[k++] = eccBlocks[j][i];
    }
  }
  return out;
}

function buildMatrix(version: number, codewords: Uint8Array): boolean[] {
  const size = version * 4 + 17;
  const modules = new Array<boolean>(size * size).fill(false);
  const isFunc = new Array<boolean>(size * size).fill(false);

  const setFunc = (x: number, y: number, dark: boolean) => {
    modules[y * size + x] = dark;
    isFunc[y * size + x] = true;
  };

  // Timing patterns
  for (let i = 0; i < size; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Finder patterns + separators
  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunc(x, y, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Alignment patterns
  const align = alignmentPositions(version);
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) {
        continue;
      }
      const cx = align[i];
      const cy = align[j];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunc(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  // Reserve format info modules (written per mask below)
  const drawFormat = (mask: number) => {
    // ECC level M format indicator is 0b00
    const data = (0b00 << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;

    for (let i = 0; i <= 5; i++) setFunc(8, i, ((bits >>> i) & 1) !== 0);
    setFunc(8, 7, ((bits >>> 6) & 1) !== 0);
    setFunc(8, 8, ((bits >>> 7) & 1) !== 0);
    setFunc(7, 8, ((bits >>> 8) & 1) !== 0);
    for (let i = 9; i < 15; i++) setFunc(14 - i, 8, ((bits >>> i) & 1) !== 0);

    for (let i = 0; i < 8; i++) setFunc(size - 1 - i, 8, ((bits >>> i) & 1) !== 0);
    for (let i = 8; i < 15; i++) setFunc(8, size - 15 + i, ((bits >>> i) & 1) !== 0);
    setFunc(8, size - 8, true); // Dark module
  };
  drawFormat(0);

  // Version information for version >= 7
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  // Place interleaved codewords in two-column zig-zag
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunc[y * size + x] && bitIndex < totalBits) {
          modules[y * size + x] = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) !== 0;
          bitIndex++;
        }
      }
    }
  }

  const applyMask = (mask: number) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (isFunc[y * size + x]) continue;
        let invert = false;
        switch (mask) {
          case 0: invert = (x + y) % 2 === 0; break;
          case 1: invert = y % 2 === 0; break;
          case 2: invert = x % 3 === 0; break;
          case 3: invert = (x + y) % 3 === 0; break;
          case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
          case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
          case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
          case 7: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        }
        if (invert) modules[y * size + x] = !modules[y * size + x];
      }
    }
  };

  // Pick lowest-penalty mask (0..7)
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask);
    drawFormat(mask);
    const penalty = penaltyScore(modules, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
    }
    applyMask(mask); // Undo mask
  }
  applyMask(bestMask);
  drawFormat(bestMask);
  return modules;
}

function penaltyScore(modules: boolean[], size: number): number {
  let result = 0;
  const at = (x: number, y: number) => modules[y * size + x];

  // Rule 1: adjacent runs of >= 5 same-color modules
  for (let y = 0; y < size; y++) {
    let runColor = false;
    let runLen = 0;
    for (let x = 0; x < size; x++) {
      const c = at(x, y);
      if (c === runColor) {
        runLen++;
        if (runLen === 5) result += 3;
        else if (runLen > 5) result += 1;
      } else {
        runColor = c;
        runLen = 1;
      }
    }
  }
  for (let x = 0; x < size; x++) {
    let runColor = false;
    let runLen = 0;
    for (let y = 0; y < size; y++) {
      const c = at(x, y);
      if (c === runColor) {
        runLen++;
        if (runLen === 5) result += 3;
        else if (runLen > 5) result += 1;
      } else {
        runColor = c;
        runLen = 1;
      }
    }
  }

  // Rule 2: 2x2 blocks of same color
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = at(x, y);
      if (c === at(x + 1, y) && c === at(x, y + 1) && c === at(x + 1, y + 1)) result += 3;
    }
  }

  // Rule 3: finder-like patterns 1:1:3:1:1 with 4 light modules on either side
  const hasFinderLike = (line: boolean[]) => {
    let count = 0;
    for (let i = 0; i <= line.length - 11; i++) {
      const a = line[i] && !line[i + 1] && line[i + 2] && line[i + 3] && line[i + 4] && !line[i + 5] && line[i + 6]
        && !line[i + 7] && !line[i + 8] && !line[i + 9] && !line[i + 10];
      const b = !line[i] && !line[i + 1] && !line[i + 2] && !line[i + 3]
        && line[i + 4] && !line[i + 5] && line[i + 6] && line[i + 7] && line[i + 8] && !line[i + 9] && line[i + 10];
      if (a || b) count += 40;
    }
    return count;
  };
  for (let y = 0; y < size; y++) {
    const row = new Array<boolean>(size);
    for (let x = 0; x < size; x++) row[x] = at(x, y);
    result += hasFinderLike(row);
  }
  for (let x = 0; x < size; x++) {
    const col = new Array<boolean>(size);
    for (let y = 0; y < size; y++) col[y] = at(x, y);
    result += hasFinderLike(col);
  }

  // Rule 4: balance of dark and light modules
  let dark = 0;
  for (const m of modules) if (m) dark++;
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  result += Math.max(0, k) * 10;
  return result;
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  let version = 0;
  for (let v = 1; v <= MAX_VERSION; v++) {
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    if (headerBits + bytes.length * 8 <= dataCodewordCapacityM(v) * 8) {
      version = v;
      break;
    }
  }
  if (!version) {
    throw new RangeError(`QR payload too long (${bytes.length} UTF-8 bytes; max supported is ~362 bytes)`);
  }
  const data = encodeDataCodewords(bytes, version);
  const interleaved = addEccAndInterleave(data, version);
  const modules = buildMatrix(version, interleaved);
  return { version, size: version * 4 + 17, modules };
}

function escapeAttr(value: string): string {
  return value.replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

export function qrSvg(text: string, options: QrSvgOptions = {}): string {
  const { size, modules } = encodeQrMatrix(text);
  const margin = Math.max(0, Math.floor(options.margin ?? 4));
  const total = size + margin * 2;
  const dark = escapeAttr(options.dark ?? "#0f172a");
  const light = escapeAttr(options.light ?? "#ffffff");
  const label = options.label ? ` role="img" aria-label="${escapeAttr(options.label)}"` : ' aria-hidden="true"';

  const parts: string[] = [];
  for (let y = 0; y < size; y++) {
    let x = 0;
    while (x < size) {
      if (!modules[y * size + x]) {
        x++;
        continue;
      }
      const start = x;
      while (x < size && modules[y * size + x]) x++;
      parts.push(`M${start + margin},${y + margin}h${x - start}v1h-${x - start}z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"${label}><rect width="${total}" height="${total}" fill="${light}"/><path d="${parts.join("")}" fill="${dark}"/></svg>`;
}
