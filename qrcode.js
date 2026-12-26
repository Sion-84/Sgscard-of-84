/* Minimal ISO/IEC 18004 QR Code SVG generator (Byte mode, ECC Level M, Versions 1-6)
 * Zero external dependencies — works 100% offline on local LAN / mobile hotspot.
 */
(function (global) {
  'use strict';

  // GF(256) with primitive polynomial 0x11d
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  }

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsCompute(data, ecCount) {
    const gen = rsGeneratorPoly(ecCount);
    const res = new Uint8Array(ecCount);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ res[0];
      for (let j = 0; j < ecCount - 1; j++) res[j] = res[j + 1];
      res[ecCount - 1] = 0;
      for (let j = 0; j < ecCount; j++) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return res;
  }

  // Version specs for ECC Level M: [totalCodewords, ecPerBlock, blocks, alignPositions]
  const VERSIONS_M = {
    1: { size: 21, dataBytes: 16, ecPerBlock: 10, blocks: 1, align: [] },
    2: { size: 25, dataBytes: 28, ecPerBlock: 16, blocks: 1, align: [6, 18] },
    3: { size: 29, dataBytes: 44, ecPerBlock: 26, blocks: 1, align: [6, 22] },
    4: { size: 33, dataBytes: 64, ecPerBlock: 18, blocks: 2, align: [6, 26] },
    5: { size: 37, dataBytes: 86, ecPerBlock: 24, blocks: 2, align: [6, 30] },
    6: { size: 41, dataBytes: 108, ecPerBlock: 16, blocks: 4, align: [6, 34] },
  };

  function encodeUtf8(str) {
    if (typeof TextEncoder !== 'undefined') {
      return Array.from(new TextEncoder().encode(str));
    }
    const out = [];
    for (let i = 0; i < str.length; i++) {
      out.push(str.charCodeAt(i) & 0xff);
    }
    return out;
  }

  function chooseVersion(byteLen) {
    // Byte mode overhead: 4 bits mode + 8 bits length + 4 bits terminator = 2 bytes
    for (let v = 1; v <= 6; v++) {
      if (byteLen + 2 <= VERSIONS_M[v].dataBytes) return v;
    }
    return 6;
  }

  function buildCodewords(bytes, spec) {
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, 8);
    for (const b of bytes) pushBits(b, 8);

    const maxBits = spec.dataBytes * 8;
    const term = Math.min(4, maxBits - bits.length);
    pushBits(0, term);
    while (bits.length % 8 !== 0) bits.push(0);

    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let v = 0;
      for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
      data.push(v);
    }
    const pads = [0xec, 0x11];
    let p = 0;
    while (data.length < spec.dataBytes) {
      data.push(pads[p++ % 2]);
    }

    // Split into blocks (all versions 1..6 level M have equal-sized blocks!)
    const blockSize = spec.dataBytes / spec.blocks;
    const dataBlocks = [];
    const ecBlocks = [];
    for (let b = 0; b < spec.blocks; b++) {
      const slice = data.slice(b * blockSize, (b + 1) * blockSize);
      dataBlocks.push(slice);
      ecBlocks.push(Array.from(rsCompute(slice, spec.ecPerBlock)));
    }

    const result = [];
    for (let i = 0; i < blockSize; i++) {
      for (let b = 0; b < spec.blocks; b++) result.push(dataBlocks[b][i]);
    }
    for (let i = 0; i < spec.ecPerBlock; i++) {
      for (let b = 0; b < spec.blocks; b++) result.push(ecBlocks[b][i]);
    }
    return result;
  }

  function createMatrix(size) {
    const m = Array.from({ length: size }, () => new Int8Array(size)); // 0 empty, 1 dark, -1 light
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
    return { m, isFunc, size };
  }

  function setFunc(grid, r, c, dark) {
    if (r < 0 || c < 0 || r >= grid.size || c >= grid.size) return;
    grid.m[r][c] = dark ? 1 : -1;
    grid.isFunc[r][c] = 1;
  }

  function drawFinder(grid, row, col) {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = row + r;
        const cc = col + c;
        if (rr < 0 || cc < 0 || rr >= grid.size || cc >= grid.size) continue;
        const dist = Math.max(Math.abs(r - 3), Math.abs(c - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(grid, rr, cc, dark);
      }
    }
  }

  function drawAlignment(grid, row, col) {
    for (let r = -2; r <= 2; r++) {
      for (let c = -2; c <= 2; c++) {
        const dist = Math.max(Math.abs(r), Math.abs(c));
        setFunc(grid, row + r, col + c, dist !== 1);
      }
    }
  }

  function formatBits(ecLevelBits, maskPattern) {
    const data = (ecLevelBits << 3) | maskPattern;
    let rem = data;
    for (let i = 0; i < 10; i++) {
      rem = (rem << 1) ^ ((rem >> 9) * 0x537);
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function drawFormat(grid, maskPattern) {
    // Level M = 0b00
    const bits = formatBits(0b00, maskPattern);
    const n = grid.size;
    for (let i = 0; i <= 5; i++) setFunc(grid, 8, i, ((bits >> (14 - i)) & 1) === 1);
    setFunc(grid, 8, 7, ((bits >> 8) & 1) === 1);
    setFunc(grid, 8, 8, ((bits >> 7) & 1) === 1);
    setFunc(grid, 7, 8, ((bits >> 6) & 1) === 1);
    for (let i = 9; i < 15; i++) setFunc(grid, 14 - i, 8, ((bits >> (14 - i)) & 1) === 1);

    for (let i = 0; i < 8; i++) setFunc(grid, n - 1 - i, 8, ((bits >> (14 - i)) & 1) === 1);
    for (let i = 8; i < 15; i++) setFunc(grid, 8, n - 15 + i, ((bits >> (14 - i)) & 1) === 1);
    setFunc(grid, n - 8, 8, true); // Dark module
  }

  function maskCondition(pattern, r, c) {
    switch (pattern) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function penaltyScore(m, size) {
    let score = 0;
    // Rule 1: adjacent modules
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (m[r][c] === m[r][c - 1]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else run = 1;
      }
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (m[r][c] === m[r - 1][c]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else run = 1;
      }
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = m[r][c];
        if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) {
          score += 3;
        }
      }
    }
    return score;
  }

  function generateMatrix(text) {
    const bytes = encodeUtf8(String(text));
    const version = chooseVersion(bytes.length);
    const spec = VERSIONS_M[version];
    const codewords = buildCodewords(bytes, spec);

    const grid = createMatrix(spec.size);
    drawFinder(grid, 0, 0);
    drawFinder(grid, 0, spec.size - 7);
    drawFinder(grid, spec.size - 7, 0);

    for (let i = 8; i < spec.size - 8; i++) {
      setFunc(grid, 6, i, i % 2 === 0);
      setFunc(grid, i, 6, i % 2 === 0);
    }

    const align = spec.align;
    for (let i = 0; i < align.length; i++) {
      for (let j = 0; j < align.length; j++) {
        const r = align[i];
        const c = align[j];
        if (grid.isFunc[r][c]) continue;
        drawAlignment(grid, r, c);
      }
    }

    // Reserve format area
    drawFormat(grid, 0);

    // Place data bits
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;
    for (let right = spec.size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < spec.size; step++) {
        const r = upward ? spec.size - 1 - step : step;
        for (let dx = 0; dx < 2; dx++) {
          const c = right - dx;
          if (grid.isFunc[r][c]) continue;
          let dark = false;
          if (bitIdx < totalBits) {
            const cw = codewords[bitIdx >> 3];
            dark = ((cw >> (7 - (bitIdx & 7))) & 1) === 1;
          }
          grid.m[r][c] = dark ? 1 : -1;
          bitIdx++;
        }
      }
      upward = !upward;
    }

    // Choose best mask
    let bestMask = 0;
    let bestScore = Infinity;
    let bestMatrix = null;

    for (let mask = 0; mask < 8; mask++) {
      const candidate = createMatrix(spec.size);
      for (let r = 0; r < spec.size; r++) {
        for (let c = 0; c < spec.size; c++) {
          candidate.isFunc[r][c] = grid.isFunc[r][c];
          let val = grid.m[r][c];
          if (!grid.isFunc[r][c] && maskCondition(mask, r, c)) {
            val = -val;
          }
          candidate.m[r][c] = val;
        }
      }
      drawFormat(candidate, mask);
      const sc = penaltyScore(candidate.m, spec.size);
      if (sc < bestScore) {
        bestScore = sc;
        bestMask = mask;
        bestMatrix = candidate.m;
      }
    }

    return { size: spec.size, matrix: bestMatrix, mask: bestMask };
  }

  function toSvg(text, options) {
    const opts = options || {};
    const margin = opts.margin != null ? opts.margin : 3;
    const darkColor = opts.darkColor || '#1b1410';
    const lightColor = opts.lightColor || '#f9f3e6';
    const { size, matrix } = generateMatrix(text);
    const total = size + margin * 2;
    let pathD = '';
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (matrix[r][c] === 1) {
          pathD += `M${c + margin},${r + margin}h1v1h-1z`;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="局域网联机二维码"><rect width="${total}" height="${total}" fill="${lightColor}" rx="1.2"/><path d="${pathD}" fill="${darkColor}"/></svg>`;
  }

  global.OfflineQR = { toSvg, generateMatrix };
})(window);
