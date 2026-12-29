// The digit suffixes of BLOCK SEXTANT- and BLOCK OCTANT- in code-point
// order from https://www.unicode.org/Public/18.0.0/ucd/NamesList.txt.
// Each digit names a sub-cell, numbered from one in row-major order.
const sextantNames = `
1 2 12 3 13 23 123 4 14 24 124 34 134 234 1234 5 15 25 125 35 235 1235 45 145
245 1245 345 1345 2345 12345 6 16 26 126 36 136 236 1236 46 146 1246 346 1346
2346 12346 56 156 256 1256 356 1356 2356 12356 456 1456 2456 12456 3456 13456
23456
`
  .trim()
  .split(/\s+/);

const octantNames = `
3 23 123 4 14 124 34 134 234 5 15 25 125 135 235 1235 45 145 245 1245 345 1345
2345 12345 6 16 26 126 36 136 236 1236 146 246 1246 346 1346 2346 12346 56 156
256 1256 356 1356 2356 12356 456 1456 2456 12456 3456 13456 23456 17 27 127 37
137 237 1237 47 147 247 1247 347 1347 2347 12347 157 257 1257 357 2357 12357
457 1457 12457 3457 13457 23457 67 167 267 1267 367 1367 2367 12367 467 1467
2467 12467 3467 13467 23467 123467 567 1567 2567 12567 3567 13567 23567 123567
4567 14567 24567 124567 34567 134567 234567 1234567 18 28 128 38 138 238 1238
48 148 248 1248 348 1348 2348 12348 58 158 258 1258 358 1358 2358 12358 458
1458 2458 12458 3458 13458 23458 123458 168 268 1268 368 2368 12368 468 1468
12468 3468 13468 23468 568 1568 2568 12568 3568 13568 23568 123568 4568 14568
24568 124568 34568 134568 234568 1234568 178 278 1278 378 1378 2378 12378 478
1478 2478 12478 3478 13478 23478 123478 578 1578 2578 12578 3578 13578 23578
123578 4578 14578 24578 124578 34578 134578 234578 1234578 678 1678 2678 12678
3678 13678 23678 123678 4678 14678 24678 124678 34678 134678 234678 1234678
15678 25678 125678 35678 235678 1235678 45678 145678 1245678 1345678 2345678
`
  .trim()
  .split(/\s+/);

// Index each glyph by the two-column coverage the Unicode name describes.
// The remaining masks are space and named blocks in other ranges.
export function glyphsByMask(rows: 3 | 4): string[] {
  const glyphs: string[] = [];
  const first = rows === 3 ? 0x1fb00 : 0x1cd00;
  const names = rows === 3 ? sextantNames : octantNames;
  for (const [offset, digits] of names.entries()) {
    let mask = 0;
    for (const digit of digits) mask |= 1 << (Number(digit) - 1);
    glyphs[mask] = String.fromCodePoint(first + offset);
  }
  if (rows === 3) {
    glyphs[0] = " ";
    glyphs[21] = "▌";
    glyphs[42] = "▐";
    glyphs[63] = "█";
  } else {
    // Each bit in a quadrant glyph covers two vertically adjacent octants.
    for (const [quadrants, glyph] of Array.from(" ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█").entries()) {
      const top = quadrants & 3;
      const bottom = quadrants >> 2;
      glyphs[top | (top << 2) | (bottom << 4) | (bottom << 6)] = glyph;
    }
    glyphs[0b00000001] = "\u{1cea8}";
    glyphs[0b00000010] = "\u{1ceab}";
    glyphs[0b00000011] = "\u{1fb82}";
    glyphs[0b00010100] = "\u{1fbe6}";
    glyphs[0b00101000] = "\u{1fbe7}";
    glyphs[0b00111111] = "\u{1fb85}";
    glyphs[0b01000000] = "\u{1cea3}";
    glyphs[0b10000000] = "\u{1cea0}";
    glyphs[0b11000000] = "▂";
    glyphs[0b11111100] = "▆";
  }
  return glyphs;
}
