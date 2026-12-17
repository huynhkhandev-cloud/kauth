/**
 * Spec-compliant ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M).
 * Runs 100% offline with zero dependencies and outputs a clean boolean matrix for SVG rendering.
 */

// Version 1–12 capacity & ECC specs for Error Correction Level M:
// [totalCodewords, eccPerBlock, numBlocksGroup1, dataCodewordsGroup1, numBlocksGroup2, dataCodewordsGroup2]
const VERSION_M: readonly [number, number, number, number, number, number][] = [
  [0, 0, 0, 0, 0, 0], // placeholder index 0
  [26, 10, 1, 16, 0, 0],
  [44, 16, 1, 28, 0, 0],
  [70, 26, 1, 44, 0, 0],
  [100, 18, 2, 32, 0, 0],
  [134, 24, 2, 43, 0, 0],
  [172, 16, 4, 27, 0, 0],
  [196, 18, 4, 31, 0, 0],
  [242, 22, 2, 38, 2, 39],
  [292, 22, 3, 36, 2, 37],
  [346, 26, 4, 43, 1, 44],
  [404, 30, 1, 50, 4, 51],
  [466, 22, 6, 36, 2, 37],
]

const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
]

function gfMultiply(a: number, b: number): number {
  let result = 0
  for (let i = 7; i >= 0; i--) {
    result = ((result << 1) ^ ((result >> 7) * 0x11d)) & 0xff
    if (((b >> i) & 1) !== 0) result ^= a
  }
  return result
}

function reedSolomonDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree)
  result[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMultiply(result[j], root)
      if (j + 1 < degree) result[j] ^= result[j + 1]
    }
    root = gfMultiply(root, 0x02)
  }
  return result
}

function reedSolomonRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length)
  for (const byte of data) {
    const factor = byte ^ result[0]
    result.copyWithin(0, 1)
    result[result.length - 1] = 0
    for (let i = 0; i < divisor.length; i++) {
      result[i] ^= gfMultiply(divisor[i], factor)
    }
  }
  return result
}

function selectVersion(byteLength: number): number {
  for (let v = 1; v < VERSION_M.length; v++) {
    const [, , g1, d1, g2, d2] = VERSION_M[v]
    const totalDataBytes = g1 * d1 + g2 * d2
    const headerBits = 4 + (v <= 9 ? 8 : 16)
    const maxBytes = Math.floor((totalDataBytes * 8 - headerBits) / 8)
    if (byteLength <= maxBytes) return v
  }
  throw new Error('Data is too long for QR code encoding.')
}

function buildCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const [, eccLen, g1, d1, g2, d2] = VERSION_M[version]
  const totalDataBytes = g1 * d1 + g2 * d2
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1)
  }

  pushBits(0b0100, 4) // Byte mode indicator
  pushBits(bytes.length, version <= 9 ? 8 : 16)
  for (const b of bytes) pushBits(b, 8)

  const capacityBits = totalDataBytes * 8
  pushBits(0, Math.min(4, capacityBits - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)

  const data = new Uint8Array(totalDataBytes)
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j]
    data[i >> 3] = byte
  }
  for (let i = bits.length >> 3, pad = 0; i < totalDataBytes; i++, pad++) {
    data[i] = pad % 2 === 0 ? 0xec : 0x11
  }

  const divisor = reedSolomonDivisor(eccLen)
  const blocks: Uint8Array[] = []
  const eccBlocks: Uint8Array[] = []
  let offset = 0
  for (let b = 0; b < g1 + g2; b++) {
    const len = b < g1 ? d1 : d2
    const slice = data.subarray(offset, offset + len)
    offset += len
    blocks.push(slice)
    eccBlocks.push(reedSolomonRemainder(slice, divisor))
  }

  const out = new Uint8Array(totalDataBytes + (g1 + g2) * eccLen)
  let k = 0
  const maxBlockLen = Math.max(d1, d2)
  for (let i = 0; i < maxBlockLen; i++) {
    for (const block of blocks) {
      if (i < block.length) out[k++] = block[i]
    }
  }
  for (let i = 0; i < eccLen; i++) {
    for (const ecc of eccBlocks) out[k++] = ecc[i]
  }
  return out
}

function drawFunctionPatterns(size: number, version: number): {
  modules: boolean[][]
  isFunction: boolean[][]
} {
  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))

  const setFn = (x: number, y: number, dark: boolean) => {
    modules[y][x] = dark
    isFunction[y][x] = true
  }

  // Timing patterns
  for (let i = 0; i < size; i++) {
    setFn(6, i, i % 2 === 0)
    setFn(i, 6, i % 2 === 0)
  }

  // Finder patterns + separators
  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx
        const y = cy + dy
        if (x < 0 || x >= size || y < 0 || y >= size) continue
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        setFn(x, y, dist !== 2 && dist !== 4)
      }
    }
  }
  drawFinder(3, 3)
  drawFinder(size - 4, 3)
  drawFinder(3, size - 4)

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version]
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) {
        continue
      }
      const cx = centers[i]
      const cy = centers[j]
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy))
          setFn(cx + dx, cy + dy, dist !== 1)
        }
      }
    }
  }

  // Reserve format info areas
  for (let i = 0; i <= 5; i++) setFn(8, i, false)
  setFn(8, 7, false)
  setFn(8, 8, false)
  setFn(7, 8, false)
  for (let i = 9; i < 15; i++) setFn(14 - i, 8, false)
  for (let i = 0; i < 8; i++) setFn(size - 1 - i, 8, false)
  for (let i = 8; i < 15; i++) setFn(8, size - 15 + i, false)
  setFn(8, size - 8, true) // dark module

  // Version info for version >= 7
  if (version >= 7) {
    let rem = version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25)
    const bits = (version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFn(a, b, dark)
      setFn(b, a, dark)
    }
  }

  return { modules, isFunction }
}

function drawFormatBits(modules: boolean[][], mask: number): void {
  const size = modules.length
  const data = (0b00 << 3) | mask // ECC Level M = 00
  let rem = data
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537)
  const bits = ((data << 10) | rem) ^ 0x5412

  for (let i = 0; i <= 5; i++) modules[i][8] = ((bits >> i) & 1) !== 0
  modules[7][8] = ((bits >> 6) & 1) !== 0
  modules[8][8] = ((bits >> 7) & 1) !== 0
  modules[8][7] = ((bits >> 8) & 1) !== 0
  for (let i = 9; i < 15; i++) modules[8][14 - i] = ((bits >> i) & 1) !== 0
  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = ((bits >> i) & 1) !== 0
  for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = ((bits >> i) & 1) !== 0
  modules[size - 8][8] = true
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0
    case 1: return y % 2 === 0
    case 2: return x % 3 === 0
    case 3: return (x + y) % 3 === 0
    case 4: return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
    default: return false
  }
}

function applyMask(modules: boolean[][], isFunction: boolean[][], mask: number): void {
  const size = modules.length
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!isFunction[y][x] && maskBit(mask, x, y)) {
        modules[y][x] = !modules[y][x]
      }
    }
  }
}

function penaltyScore(modules: boolean[][]): number {
  const size = modules.length
  let score = 0
  // Adjacent same-color runs in rows and columns
  for (let y = 0; y < size; y++) {
    let runRow = 1
    let runCol = 1
    for (let x = 1; x < size; x++) {
      if (modules[y][x] === modules[y][x - 1]) {
        runRow++
        if (runRow === 5) score += 3
        else if (runRow > 5) score += 1
      } else runRow = 1

      if (modules[x][y] === modules[x - 1][y]) {
        runCol++
        if (runCol === 5) score += 3
        else if (runCol > 5) score += 1
      } else runCol = 1
    }
  }
  // 2x2 blocks
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = modules[y][x]
      if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {
        score += 3
      }
    }
  }
  return score
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  const version = selectVersion(bytes.length)
  const size = version * 4 + 17
  const codewords = buildCodewords(bytes, version)
  const { modules, isFunction } = drawFunctionPatterns(size, version)

  let bitIndex = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (!isFunction[y][x] && bitIndex < totalBits) {
          modules[y][x] = ((codewords[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1) !== 0
          bitIndex++
        }
      }
    }
  }

  let bestMask = 0
  let lowestPenalty = Number.POSITIVE_INFINITY
  for (let mask = 0; mask < 8; mask++) {
    applyMask(modules, isFunction, mask)
    drawFormatBits(modules, mask)
    const penalty = penaltyScore(modules)
    if (penalty < lowestPenalty) {
      lowestPenalty = penalty
      bestMask = mask
    }
    applyMask(modules, isFunction, mask)
  }

  applyMask(modules, isFunction, bestMask)
  drawFormatBits(modules, bestMask)
  return modules
}
