'use strict';
// Zero-native-binary pure-JS Vendor PDF text extractor & 11-check verification parser.
// Uses Node's built-in zlib.inflateSync for FlateDecode streams + ToUnicode CMap + BT..ET/Tj/TJ
// extraction so it works identically on macOS and Windows with zero external CLI dependencies.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// The 11 canonical verification checks per run; Liveness is Check #1 (primary readout).
const CANONICAL_CHECKS = [
  {
    id: 'liveness',
    canonical_name: 'Liveness',
    is_primary: true,
    patterns: [
      /\bliveness\b/i,
      /\banti[- ]?spoof/i,
      /\bpresentation\s+attack/i,
      /\bpassive\s+liveness\b/i,
      /\bactive\s+liveness\b/i,
      /\b3d\s+liveness\b/i,
      /\bselfie\s+liveness\b/i,
      /\bbiometric\s+liveness\b/i,
      /\blive\s+person\b/i,
      /\bspoof\s+detection\b/i,
    ],
  },
  {
    id: 'face_match',
    canonical_name: 'Face Match / Comparison',
    is_primary: false,
    patterns: [
      /\bface\s*(?:match|comparison|compare|similarity|verification|check)\b/i,
      /\bfacial\s*(?:match|comparison|similarity|recognition|verification)\b/i,
      /\bselfie\s*(?:match|comparison|similarity)\b/i,
      /\bportrait\s*(?:match|comparison)\b/i,
      /\bbiometric\s*(?:match|comparison|similarity)\b/i,
    ],
  },
  {
    id: 'doc_authenticity',
    canonical_name: 'Document Authenticity / Integrity',
    is_primary: false,
    patterns: [
      /\bdocument\s*(?:authenticity|integrity|verification|security|originality|valid(?:ation)?)\b/i,
      /\bid\s*(?:authenticity|integrity)\b/i,
      /\bauthenticity\b/i,
      /\bsecurity\s*features?\b/i,
      /\bhologram/i,
      /\bmicroprint/i,
      /\bspecimen\b/i,
      /\boriginal\s+document\b/i,
    ],
  },
  {
    id: 'tampering',
    canonical_name: 'Tampering / Forgery',
    is_primary: false,
    patterns: [
      /\btamper(?:ing|ed)?\b/i,
      /\bforgery\b/i,
      /\bforged\b/i,
      /\bimage\s*manipulation\b/i,
      /\bdigital\s*manipulation\b/i,
      /\bscreen\s*replay\b/i,
      /\bphotocopy\b/i,
      /\balteration\b/i,
      /\bcompromised\b/i,
      /\bdeepfake\b/i,
      /\binjection\b/i,
      /\bfraud\s*(?:check|detection|signals?)?\b/i,
    ],
  },
  {
    id: 'expiry',
    canonical_name: 'Expiry / Validity',
    is_primary: false,
    patterns: [
      /\bexpir(?:y|ation|ed)\b/i,
      /\bvalidity\b/i,
      /\bvalid\s*date\b/i,
      /\bnot\s*expired\b/i,
      /\bdocument\s*valid\b/i,
    ],
  },
  {
    id: 'mrz_barcode',
    canonical_name: 'MRZ / Barcode',
    is_primary: false,
    patterns: [
      /\bmrz\b/i,
      /\bmachine\s*readable\b/i,
      /\bbarcode\b/i,
      /\bpdf417\b/i,
      /\bqr\s*code\b/i,
      /\bchecksum\b/i,
      /\bcheck\s*digit/i,
      /\brfid\b/i,
      /\bnfc\s*chip\b/i,
    ],
  },
  {
    id: 'visual_layout',
    canonical_name: 'Visual / Font / Layout',
    is_primary: false,
    patterns: [
      /\bvisual\s*(?:check|inspection|zone|authenticity|layout|integrity|template)?\b/i,
      /\bfont(?:s)?\s*(?:check|consistency|authenticity|layout)?\b/i,
      /\blayout\b/i,
      /\btemplate\s*(?:match|check|validation)?\b/i,
      /\btypography\b/i,
      /\balignment\b/i,
      /\bformat\s*check\b/i,
      /\bstructure\b/i,
    ],
  },
  {
    id: 'quality',
    canonical_name: 'Quality / Blur / Glare',
    is_primary: false,
    patterns: [
      /\b(?:image\s*)?quality\b/i,
      /\bblur(?:riness|ry)?\b/i,
      /\bglare\b/i,
      /\bsharpness\b/i,
      /\blighting\b/i,
      /\billumination\b/i,
      /\bfocus\b/i,
      /\breadability\b/i,
      /\bglare\s*\/\s*blur\b/i,
      /\bocclu(?:sion|ded)\b/i,
    ],
  },
  {
    id: 'data_consistency',
    canonical_name: 'Data Consistency',
    is_primary: false,
    patterns: [
      /\bdata\s*(?:consistency|comparison|integrity|validation|cross[- ]?check)\b/i,
      /\bcross[- ]?check\b/i,
      /\bfield\s*consistency\b/i,
      /\bocr\s*consistency\b/i,
      /\bconsistency\b/i,
    ],
  },
  {
    id: 'age_identity',
    canonical_name: 'Age / Identity Match',
    is_primary: false,
    patterns: [
      /\bage\s*(?:check|verification|match|estimation|threshold|validation)?\b/i,
      /\bidentity\s*(?:match|verification|check|comparison)\b/i,
      /\bdate\s*of\s*birth\b/i,
      /\bdob\s*(?:check|match)?\b/i,
      /\bname\s*match\b/i,
      /\bpersonal\s*data\b/i,
      /\bholder\s*(?:info|match|identity)\b/i,
    ],
  },
  {
    id: 'watchlist',
    canonical_name: 'Watchlist / General',
    is_primary: false,
    patterns: [
      /\bwatchlist\b/i,
      /\baml\b/i,
      /\bpep\b/i,
      /\bsanctions?\b/i,
      /\bblocklist\b/i,
      /\bblacklist\b/i,
      /\bgeneral\s*(?:check|status|verification|review|integrity)?\b/i,
      /\bcompliance\b/i,
      /\bscreening\b/i,
      /\bduplicate\s*(?:check|account|identity)?\b/i,
      /\bvelocity\b/i,
    ],
  },
];

// WinAnsi high-byte mappings for common punctuation in PDF literal strings
const WINANSI_MAP = {
  0x80: '\u20AC', 0x82: '\u201A', 0x85: '...', 0x91: "'", 0x92: "'",
  0x93: '"', 0x94: '"', 0x95: '*', 0x96: '-', 0x97: '-', 0xA0: ' ',
};

function decodeWinAnsiByte(b) {
  if (WINANSI_MAP[b]) return WINANSI_MAP[b];
  return String.fromCharCode(b);
}

function decodePdfLiteralString(src, startIdx) {
  // startIdx points to '('
  let i = startIdx + 1;
  let depth = 1;
  let out = '';
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '\\') {
      i++;
      if (i >= src.length) break;
      const esc = src[i];
      if (esc === 'n') { out += '\n'; i++; }
      else if (esc === 'r') { out += '\r'; i++; }
      else if (esc === 't') { out += '\t'; i++; }
      else if (esc === 'b') { out += '\b'; i++; }
      else if (esc === 'f') { out += '\f'; i++; }
      else if (esc === '(' || esc === ')' || esc === '\\') { out += esc; i++; }
      else if (esc === '\r') {
        i++;
        if (src[i] === '\n') i++;
      } else if (esc === '\n') {
        i++;
      } else if (esc >= '0' && esc <= '7') {
        let oct = esc;
        i++;
        for (let k = 0; k < 2 && i < src.length && src[i] >= '0' && src[i] <= '7'; k++, i++) {
          oct += src[i];
        }
        out += decodeWinAnsiByte(parseInt(oct, 8) & 0xff);
      } else {
        out += esc;
        i++;
      }
      continue;
    }
    if (ch === '(') {
      depth++;
      out += ch;
      i++;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth > 0) out += ch;
      i++;
      continue;
    }
    out += decodeWinAnsiByte(src.charCodeAt(i) & 0xff);
    i++;
  }
  return { text: out, nextIdx: i };
}

function hexToUnicode(hex) {
  const clean = hex.replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? clean + '0' : clean;
  if (padded.length === 4 || padded.length % 4 === 0) {
    let out = '';
    for (let i = 0; i < padded.length; i += 4) {
      const code = parseInt(padded.slice(i, i + 4), 16);
      if (!Number.isNaN(code) && code > 0) out += String.fromCharCode(code);
    }
    return out;
  }
  let out = '';
  for (let i = 0; i < padded.length; i += 2) {
    const code = parseInt(padded.slice(i, i + 2), 16);
    if (!Number.isNaN(code)) out += decodeWinAnsiByte(code);
  }
  return out;
}

function parseToUnicodeCMap(cmapText, map2, map1) {
  // Parse beginbfchar ... endbfchar
  const bfcharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m;
  while ((m = bfcharRe.exec(cmapText)) !== null) {
    const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let pm;
    while ((pm = pairRe.exec(m[1])) !== null) {
      const src = pm[1].toUpperCase();
      const dst = hexToUnicode(pm[2]);
      if (src.length === 4) map2.set(src, dst);
      else if (src.length === 2) map1.set(src, dst);
    }
  }
  // Parse beginbfrange ... endbfrange
  const bfrangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfrangeRe.exec(cmapText)) !== null) {
    const lineRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([\s\S]*?)\])/g;
    let lm;
    while ((lm = lineRe.exec(m[1])) !== null) {
      const lo = parseInt(lm[1], 16);
      const hi = parseInt(lm[2], 16);
      const width = lm[1].length;
      if (hi - lo > 4096 || hi < lo) continue;
      if (lm[3]) {
        const base = parseInt(lm[3], 16);
        for (let c = lo; c <= hi; c++) {
          const key = c.toString(16).toUpperCase().padStart(width, '0');
          const val = String.fromCharCode(base + (c - lo));
          if (width === 4) map2.set(key, val);
          else if (width === 2) map1.set(key, val);
        }
      } else if (lm[4]) {
        const vals = [...lm[4].matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => hexToUnicode(x[1]));
        for (let idx = 0; idx < vals.length && lo + idx <= hi; idx++) {
          const key = (lo + idx).toString(16).toUpperCase().padStart(width, '0');
          if (width === 4) map2.set(key, vals[idx]);
          else if (width === 2) map1.set(key, vals[idx]);
        }
      }
    }
  }
}

function decodePdfHexString(hexRaw, cmap2, cmap1) {
  const clean = hexRaw.replace(/\s+/g, '').toUpperCase();
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? clean + '0' : clean;

  // UTF-16BE BOM
  if (padded.startsWith('FEFF') && padded.length >= 8) {
    return hexToUnicode(padded.slice(4));
  }
  // Try 2-byte ToUnicode CMap if populated and even 4-hex chunks match
  if (cmap2 && cmap2.size > 0 && padded.length % 4 === 0) {
    let hits = 0;
    const n = padded.length / 4;
    let out = '';
    for (let i = 0; i < padded.length; i += 4) {
      const k = padded.slice(i, i + 4);
      if (cmap2.has(k)) {
        out += cmap2.get(k);
        hits++;
      } else {
        const code = parseInt(k, 16);
        if (code >= 32 && code < 127) out += String.fromCharCode(code);
      }
    }
    if (hits > 0 && hits >= Math.ceil(n * 0.4)) return out;
  }
  // Try 1-byte ToUnicode CMap
  if (cmap1 && cmap1.size > 0) {
    let hits = 0;
    const n = padded.length / 2;
    let out = '';
    for (let i = 0; i < padded.length; i += 2) {
      const k = padded.slice(i, i + 2);
      if (cmap1.has(k)) {
        out += cmap1.get(k);
        hits++;
      } else {
        out += decodeWinAnsiByte(parseInt(k, 16));
      }
    }
    if (hits > 0 && hits >= Math.ceil(n * 0.4)) return out;
  }
  // Standard ASCII / Latin-1 hex string
  let out = '';
  for (let i = 0; i < padded.length; i += 2) {
    out += decodeWinAnsiByte(parseInt(padded.slice(i, i + 2), 16));
  }
  return out;
}

function extractTextFromContentStream(contentStr, cmap2, cmap1) {
  const lines = [];
  let curLine = '';
  const flushLine = () => {
    const clean = curLine.replace(/\s+/g, ' ').trim();
    if (clean) lines.push(clean);
    curLine = '';
  };

  // Scan BT ... ET text blocks
  let pos = 0;
  while (pos < contentStr.length) {
    const btMatch = /\bBT\b/.exec(contentStr.slice(pos));
    if (!btMatch) break;
    const blockStart = pos + btMatch.index + 2;
    const etMatch = /\bET\b/.exec(contentStr.slice(blockStart));
    const blockEnd = etMatch ? blockStart + etMatch.index : contentStr.length;
    const block = contentStr.slice(blockStart, blockEnd);
    pos = etMatch ? blockEnd + 2 : contentStr.length;

    let i = 0;
    let lastY = null;
    const numStack = [];
    let lastStr = null;

    while (i < block.length) {
      const ch = block[i];
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === '%') {
        // PDF comment to end of line
        while (i < block.length && block[i] !== '\n' && block[i] !== '\r') i++;
        continue;
      }
      if (ch === '(') {
        const { text, nextIdx } = decodePdfLiteralString(block, i);
        lastStr = text;
        i = nextIdx;
        continue;
      }
      if (ch === '<' && block[i + 1] !== '<') {
        const end = block.indexOf('>', i + 1);
        if (end === -1) break;
        lastStr = decodePdfHexString(block.slice(i + 1, end), cmap2, cmap1);
        i = end + 1;
        continue;
      }
      if (ch === '[') {
        // Parse TJ array until matching ']'
        i++;
        let arrText = '';
        while (i < block.length && block[i] !== ']') {
          const c = block[i];
          if (/\s/.test(c)) { i++; continue; }
          if (c === '(') {
            const { text, nextIdx } = decodePdfLiteralString(block, i);
            arrText += text;
            i = nextIdx;
          } else if (c === '<' && block[i + 1] !== '<') {
            const end = block.indexOf('>', i + 1);
            if (end === -1) break;
            arrText += decodePdfHexString(block.slice(i + 1, end), cmap2, cmap1);
            i = end + 1;
          } else {
            // Kerning number inside TJ array (negative >= 140 thousandths of em = space)
            let j = i;
            while (j < block.length && !/[\s()<>\[\]]/.test(block[j])) j++;
            const kern = Number(block.slice(i, j));
            if (!Number.isNaN(kern) && kern <= -140 && arrText && !arrText.endsWith(' ')) {
              arrText += ' ';
            }
            i = j;
          }
        }
        if (block[i] === ']') i++;
        lastStr = arrText;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        flushLine();
        if (lastStr) curLine += lastStr;
        lastStr = null;
        numStack.length = 0;
        i++;
        continue;
      }
      // Read token (number or operator)
      let j = i;
      while (j < block.length && !/[\s()<>\[\]\/%]/.test(block[j])) j++;
      if (j === i) { i++; continue; }
      const tok = block.slice(i, j);
      i = j;

      if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok)) {
        numStack.push(Number(tok));
        if (numStack.length > 8) numStack.shift();
        continue;
      }

      if (tok === 'Tj' || tok === 'TJ') {
        if (lastStr) {
          if (curLine && !curLine.endsWith(' ') && !lastStr.startsWith(' ')) {
            // Keep tight adjacent fragments together unless separated by explicit positioning
            curLine += lastStr;
          } else {
            curLine += lastStr;
          }
        }
        lastStr = null;
        numStack.length = 0;
      } else if (tok === 'T*') {
        flushLine();
        numStack.length = 0;
      } else if (tok === 'Td' || tok === 'TD') {
        const ty = numStack.length >= 1 ? numStack[numStack.length - 1] : 0;
        const tx = numStack.length >= 2 ? numStack[numStack.length - 2] : 0;
        if (Math.abs(ty) >= 2.0) {
          flushLine();
        } else if (Math.abs(tx) >= 8.0 && curLine && !curLine.endsWith(' ')) {
          curLine += '  ';
        }
        numStack.length = 0;
      } else if (tok === 'Tm') {
        const y = numStack.length >= 1 ? numStack[numStack.length - 1] : null;
        if (y !== null && lastY !== null && Math.abs(y - lastY) >= 2.5) {
          flushLine();
        } else if (curLine && !curLine.endsWith(' ')) {
          curLine += '  ';
        }
        if (y !== null) lastY = y;
        numStack.length = 0;
      } else {
        numStack.length = 0;
      }
    }
    flushLine();
  }

  return lines.join('\n');
}

function tryInflateStream(buf) {
  // Trim trailing whitespace/newlines before inflating
  let end = buf.length;
  while (end > 0 && (buf[end - 1] === 0x0a || buf[end - 1] === 0x0d)) end--;
  const slice = buf.subarray(0, end);
  try {
    return zlib.inflateSync(slice);
  } catch (_) {
    try {
      return zlib.inflateRawSync(slice);
    } catch (__) {
      return null;
    }
  }
}

function extractPdfTextFromBuffer(pdfBuf) {
  if (!Buffer.isBuffer(pdfBuf) || pdfBuf.length < 16) {
    throw new Error('Invalid or empty PDF buffer.');
  }
  const headerSlice = pdfBuf.subarray(0, Math.min(1024, pdfBuf.length)).toString('latin1');
  if (!headerSlice.includes('%PDF-')) {
    throw new Error('File does not appear to be a valid PDF (%PDF- header missing).');
  }

  const latin = pdfBuf.toString('latin1');
  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = pageMatches ? pageMatches.length : 1;

  const streamMarker = Buffer.from('stream');
  const endMarker = Buffer.from('endstream');
  const decodedStreams = [];
  const cmap2 = new Map();
  const cmap1 = new Map();

  let cursor = 0;
  while (cursor < pdfBuf.length) {
    const sIdx = pdfBuf.indexOf(streamMarker, cursor);
    if (sIdx === -1) break;
    // Must not match 'endstream'
    if (sIdx >= 3 && pdfBuf.subarray(sIdx - 3, sIdx).toString('latin1') === 'end') {
      cursor = sIdx + 6;
      continue;
    }
    // Verify immediately followed by \r\n or \n
    let dataStart = sIdx + 6;
    if (pdfBuf[dataStart] === 0x0d && pdfBuf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (pdfBuf[dataStart] === 0x0a) dataStart += 1;
    else if (pdfBuf[dataStart] === 0x0d) dataStart += 1;
    else {
      cursor = sIdx + 6;
      continue;
    }

    const eIdx = pdfBuf.indexOf(endMarker, dataStart);
    if (eIdx === -1) break;
    cursor = eIdx + 9;

    // Inspect preceding object dictionary
    const dictWindowStart = Math.max(0, sIdx - 1024);
    const dictStr = pdfBuf.subarray(dictWindowStart, sIdx).toString('latin1');
    const lastDictStart = dictStr.lastIndexOf('<<');
    const dict = lastDictStart >= 0 ? dictStr.slice(lastDictStart) : dictStr;

    // Skip embedded raster images and font binaries
    if (/\/Subtype\s*\/Image\b/.test(dict) || /\/DCTDecode\b|\/JPXDecode\b|\/CCITTFaxDecode\b/.test(dict)) {
      continue;
    }

    const rawStream = pdfBuf.subarray(dataStart, eIdx);
    const isFlate = /\/Filter\s*(?:\[\s*)?\/Fl(?:ateDecode)?\b/.test(dict);
    let dataBuf = rawStream;
    if (isFlate) {
      const inflated = tryInflateStream(rawStream);
      if (!inflated) continue;
      dataBuf = inflated;
    }

    const text = dataBuf.toString('latin1');
    if (text.includes('beginbfchar') || text.includes('beginbfrange')) {
      parseToUnicodeCMap(text, cmap2, cmap1);
      continue;
    }
    if (text.includes('BT') && (text.includes('Tj') || text.includes('TJ') || text.includes("'"))) {
      decodedStreams.push(text);
    }
  }

  const pageTexts = [];
  for (const streamStr of decodedStreams) {
    const t = extractTextFromContentStream(streamStr, cmap2, cmap1);
    if (t) pageTexts.push(t);
  }

  return {
    pageCount,
    text: pageTexts.join('\n'),
    streamCount: decodedStreams.length,
  };
}

function normalizeStatusToken(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const u = s.toUpperCase();
  if (/^(?:NOT\s+VERIFIED|NOT\s+PASSED|UNVERIFIED|FAIL(?:ED)?|REJECT(?:ED)?|DECLIN(?:ED|E)|SUSPECTED|FRAUD|INVALID|EXPIRED|FALSE|ERROR|NO|✗|✘|×)$/.test(u)) {
    return 'FAIL';
  }
  if (/^(?:PASS(?:ED)?|CLEAR(?:ED)?|VERIFIED|APPROVED|OK|SUCCESS(?:FUL)?|VALID|TRUE|YES|✓|✔|100%)$/.test(u)) {
    return 'PASS';
  }
  if (/^(?:WARN(?:ING)?|CAUTION|CONSIDER|REVIEW|MANUAL\s*REVIEW|INCONCLUSIVE|ATTENTION|SUSPECT|BORDERLINE)$/.test(u)) {
    return 'WARN';
  }
  if (/^(?:N\/A|NA|SKIPPED|NOT\s+APPLICABLE|NOT\s+PERFORMED|PENDING|UNKNOWN|-)$/.test(u)) {
    return 'NA';
  }
  return null;
}

const STATUS_TOKEN_RE = /\b(NOT\s+VERIFIED|NOT\s+PASSED|MANUAL\s+REVIEW|NOT\s+APPLICABLE|NOT\s+PERFORMED|UNVERIFIED|PASSED|PASS|FAILED|FAIL|REJECTED|REJECT|DECLINED|SUSPECTED|SUSPECT|VERIFIED|APPROVED|CLEAR|CLEARED|WARNING|WARN|CAUTION|CONSIDER|REVIEW|INCONCLUSIVE|INVALID|EXPIRED|FRAUD|OK|VALID|SKIPPED|N\/A|NA)\b/i;

function matchCanonicalCheck(labelText) {
  for (const spec of CANONICAL_CHECKS) {
    if (spec.patterns.some((re) => re.test(labelText))) {
      return spec;
    }
  }
  return null;
}

function parseLineStatus(line) {
  // Check if entire line is a standalone status badge
  const standalone = normalizeStatusToken(line);
  if (standalone) {
    return { standalone: true, status: standalone, rawStatus: line.trim(), label: '', detail: '' };
  }

  // Try structured "Label : STATUS (detail)" or "Label - STATUS" or "Label   STATUS"
  const splitters = [
    /^(.+?)\s*[:|]\s*([A-Za-z/ ]+?)(?:\s*[-–—(]\s*(.+?)\)?)?$/,
    /^(.+?)\s+[-–—]\s+([A-Za-z/ ]+?)(?:\s*\((.+?)\))?$/,
    /^(.+?)\s{2,}([A-Za-z/ ]+?)(?:\s{2,}(.+))?$/,
  ];
  for (const re of splitters) {
    const m = re.exec(line);
    if (m) {
      const st = normalizeStatusToken(m[2]);
      if (st) {
        return {
          standalone: false,
          status: st,
          rawStatus: m[2].trim(),
          label: m[1].replace(/^\d+[.)]\s*/, '').trim(),
          detail: (m[3] || '').trim(),
        };
      }
    }
  }

  // Fallback: look for status keyword near end of line (or anywhere after check label)
  const matches = [...line.matchAll(new RegExp(STATUS_TOKEN_RE.source, 'gi'))];
  if (matches.length) {
    // Prefer the rightmost status token on the line (typical table layout: Check Name ... Status)
    const last = matches[matches.length - 1];
    const st = normalizeStatusToken(last[1]);
    if (st) {
      const before = line.slice(0, last.index).replace(/[:|\-–—\s]+$/, '').replace(/^\d+[.)]\s*/, '').trim();
      const after = line.slice(last.index + last[0].length).replace(/^[:|\-–—\s()]+/, '').replace(/\)+$/, '').trim();
      if (before.length >= 2) {
        return {
          standalone: false,
          status: st,
          rawStatus: last[1].trim(),
          label: before,
          detail: after,
        };
      }
    }
  }

  return null;
}

const OTHER_ATTEMPTS_HEADING_RE = /^(?:other\s+attempts|previous\s+attempts|earlier\s+attempts|prior\s+attempts|attempt\s+history|past\s+attempts)\b/i;
const TX_ID_LABELED_RE = /\b(?:transaction|session|verification|attempt|reference|envelope)\s*(?:id|#)\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9._-]{6,120})/i;
const ID_TOKEN_RE = /\b(?:[0-9a-f]{8}--[0-9a-z-]{8,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;
const DOC_EXPIRED_RE = /\b(?:document\s+expired|expired\s+document|id\s+expired|document\s+has\s+expired)\b/i;
const ATTEMPT_HEADER_RE = /^(?:attempt\s*#?\s*\d+|verification\s*#?\s*\d+)\b/i;

const TIMESTAMP_PATTERNS = [
  /\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}|\s*(?:UTC|GMT))?)\b/i,
  /\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+\d{4}(?:[,\s]+(?:at\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?(?:\s*(?:UTC|GMT|[A-Z]{2,4}))?)\b/i,
  /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}(?:[,\s]+(?:at\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?(?:\s*(?:UTC|GMT|[A-Z]{2,4}))?)\b/i,
  /\b(\d{1,2}[/-]\d{1,2}[/-]\d{4}(?:[,\s]+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?)\b/,
];

function extractTimestampFromLine(line) {
  for (const re of TIMESTAMP_PATTERNS) {
    const m = re.exec(line);
    if (m) {
      const raw = m[1].trim();
      let norm = raw.replace(/\s+at\s+/i, ' ');
      // Normalize "YYYY-MM-DD HH:MM(:SS) UTC/GMT" into unambiguous ISO-8601 Z so Date.parse ignores local TZ
      const isoUtc = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)\s*(?:UTC|GMT)$/i.exec(norm);
      if (isoUtc) norm = `${isoUtc[1]}T${isoUtc[2]}Z`;
      const parsed = Date.parse(norm);
      return { raw, ms: Number.isNaN(parsed) ? null : parsed };
    }
  }
  return null;
}

function extractTransactionIdFromLine(line) {
  const m = TX_ID_LABELED_RE.exec(line);
  if (m) return m[1].trim();
  const tok = ID_TOKEN_RE.exec(line);
  if (tok) return tok[0].trim();
  return null;
}

function parseAttemptLines(lines, { attemptIndex = 0, isCurrent = false } = {}) {
  let timestamp = null;
  let timestampMs = null;
  let transactionId = null;
  let explicitOverall = null;
  let mentionsDocExpired = false;

  const foundRows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (!transactionId) {
      const tx = extractTransactionIdFromLine(line);
      if (tx) transactionId = tx;
    }
    if (!timestamp) {
      const ts = extractTimestampFromLine(line);
      if (ts) {
        timestamp = ts.raw;
        timestampMs = ts.ms;
      }
    }

    // Skip pure metadata lines so Transaction ID / Timestamp lines don't pollute check rows
    if (/^(?:transaction|session|verification|attempt|reference|envelope)\s*(?:id|#)\s*[:#-]/i.test(line)) {
      continue;
    }
    if (/^(?:date|time|timestamp|created|submitted|completed|attempted)\s*[:#-]/i.test(line) && extractTimestampFromLine(line)) {
      continue;
    }

    const parsed = parseLineStatus(line);

    // Explicit "Document Expired" line maps straight to the Expiry check unless the line carries an explicit PASS/WARN/NA status
    if (DOC_EXPIRED_RE.test(line) && !/\bliveness\b/i.test(line) && line.length <= 120) {
      if (parsed && !parsed.standalone && parsed.status && parsed.status !== 'FAIL') {
        foundRows.push({
          ...parsed,
          label: 'Document Expired',
        });
        continue;
      }
      mentionsDocExpired = true;
      foundRows.push({
        standalone: false,
        status: 'FAIL',
        rawStatus: 'Expired',
        label: 'Document Expired',
        detail: line,
      });
      continue;
    }

    if (parsed && !parsed.standalone && parsed.label) {
      if (/^(?:overall\s*(?:verdict|result|status)|summary|report\s*status|final\s*decision|result|outcome|status|attempt\s*#?\d*)$/i.test(parsed.label)) {
        if (!explicitOverall) explicitOverall = { status: parsed.status, raw: parsed.rawStatus };
        continue;
      }
      foundRows.push(parsed);
      continue;
    }
    if (parsed && parsed.standalone) {
      if (!explicitOverall) explicitOverall = { status: parsed.status, raw: parsed.rawStatus };
      continue;
    }

    // Two-line pattern: line i is a check label (no status), line i+1 is a standalone status token
    if (!parsed && i + 1 < lines.length) {
      const nextParsed = parseLineStatus(lines[i + 1]);
      if (nextParsed && nextParsed.standalone) {
        const cleanLabel = line.replace(/^\d+[.)]\s*/, '').replace(/[:|\-–—\s]+$/, '').trim();
        if (
          cleanLabel.length >= 3 &&
          !/^(?:overall\s*(?:verdict|result|status)|summary|status|check|result|attempt\s*#?\d*)$/i.test(cleanLabel) &&
          !ATTEMPT_HEADER_RE.test(cleanLabel) &&
          !extractTimestampFromLine(cleanLabel) &&
          !extractTransactionIdFromLine(cleanLabel)
        ) {
          let detail = '';
          if (i + 2 < lines.length && !parseLineStatus(lines[i + 2]) && !matchCanonicalCheck(lines[i + 2]) && !extractTransactionIdFromLine(lines[i + 2])) {
            const candidateDetail = lines[i + 2];
            if (candidateDetail.length <= 120) detail = candidateDetail;
          }
          foundRows.push({
            standalone: false,
            status: nextParsed.status,
            rawStatus: nextParsed.rawStatus,
            label: cleanLabel,
            detail,
          });
          i++;
        }
      }
    }
  }

  // Handle compact "Other attempts" lines such as "2026-11-29 19:40  Document Expired" or "Attempt 2: Clear"
  if (foundRows.length === 0 && mentionsDocExpired) {
    foundRows.push({
      standalone: false,
      status: 'FAIL',
      rawStatus: 'Expired',
      label: 'Document Expired',
      detail: 'Document Expired',
    });
  }

  const assigned = new Map();
  const extraChecks = [];
  const dupBucketChecks = [];
  for (const row of foundRows) {
    const spec = matchCanonicalCheck(row.label);
    if (spec && !assigned.has(spec.id)) {
      assigned.set(spec.id, row);
    } else if (spec && assigned.has(spec.id)) {
      dupBucketChecks.push({
        raw_name: row.label,
        status: row.status,
        raw_status: row.rawStatus,
        detail: row.detail || '',
      });
    } else {
      extraChecks.push({
        raw_name: row.label,
        status: row.status,
        raw_status: row.rawStatus,
        detail: row.detail || '',
      });
    }
  }

  const remainingSlots = CANONICAL_CHECKS.filter((c) => !c.is_primary && !assigned.has(c.id));
  const leftoverExtras = [...dupBucketChecks];
  for (const ex of extraChecks) {
    if (remainingSlots.length > 0 && foundRows.length <= CANONICAL_CHECKS.length) {
      const slot = remainingSlots.shift();
      assigned.set(slot.id, {
        label: ex.raw_name,
        status: ex.status,
        rawStatus: ex.raw_status,
        detail: ex.detail,
      });
    } else {
      leftoverExtras.push(ex);
    }
  }

  const checks = CANONICAL_CHECKS.map((spec, idx) => {
    const hit = assigned.get(spec.id);
    return {
      index: idx + 1,
      id: spec.id,
      canonical_name: spec.canonical_name,
      raw_name: hit ? hit.label : spec.canonical_name,
      status: hit ? hit.status : 'UNKNOWN',
      raw_status: hit ? hit.rawStatus : '—',
      is_primary: spec.is_primary,
      detail: hit ? (hit.detail || '') : '',
    };
  });

  const livenessCheck = checks[0];
  const expiryCheck = checks.find((c) => c.id === 'expiry');
  const matched = checks.filter((c) => c.status !== 'UNKNOWN').length;
  const passed = checks.filter((c) => c.status === 'PASS').length;
  const failed = checks.filter((c) => c.status === 'FAIL').length;
  const warned = checks.filter((c) => c.status === 'WARN').length;
  const na = checks.filter((c) => c.status === 'NA').length;
  const unknown = checks.filter((c) => c.status === 'UNKNOWN').length;

  // Compact summary line with no individual check rows -> propagate Clear (PASS) or Suspected/Failed (FAIL)
  if (matched === 0 && explicitOverall && !mentionsDocExpired) {
    if (explicitOverall.status === 'PASS') {
      livenessCheck.status = 'PASS';
      livenessCheck.raw_status = explicitOverall.raw;
    } else if (explicitOverall.status === 'FAIL') {
      livenessCheck.status = 'FAIL';
      livenessCheck.raw_status = explicitOverall.raw;
    }
  }

  let overallVerdict = 'UNKNOWN';
  if (livenessCheck.status === 'FAIL' || failed > 0) overallVerdict = 'FAIL';
  else if (warned > 0) overallVerdict = 'WARN';
  else if (passed > 0 && failed === 0) overallVerdict = 'PASS';
  else if (explicitOverall) overallVerdict = explicitOverall.status;

  // Exclude Document Expired failures from capture statistics (not a capture/liveness failure).
  const nonExpiryFailed = checks.filter((c) => c.id !== 'expiry' && c.status === 'FAIL').length;
  const expiryPassed = Boolean(expiryCheck && expiryCheck.status === 'PASS');
  const isDocExpired = Boolean(
    livenessCheck.status !== 'FAIL' &&
    nonExpiryFailed === 0 &&
    !expiryPassed &&
    overallVerdict !== 'PASS' &&
    ((expiryCheck && expiryCheck.status === 'FAIL') || mentionsDocExpired)
  );

  return {
    attempt_index: attemptIndex,
    is_current: isCurrent,
    timestamp,
    timestamp_ms: timestampMs,
    transaction_id: transactionId,
    overall_verdict: overallVerdict,
    is_document_expired: isDocExpired,
    excluded_from_capture_stats: isDocExpired,
    exclusion_reason: isDocExpired ? 'document_expired' : null,
    matches_session: false,
    match_reason: null,
    liveness: {
      status: livenessCheck.status,
      raw_name: livenessCheck.raw_name,
      raw_status: livenessCheck.raw_status,
      detail: livenessCheck.detail,
    },
    summary: {
      total_checks: CANONICAL_CHECKS.length,
      matched_checks: checks.filter((c) => c.status !== 'UNKNOWN').length,
      passed: checks.filter((c) => c.status === 'PASS').length,
      failed: checks.filter((c) => c.status === 'FAIL').length,
      warned: checks.filter((c) => c.status === 'WARN').length,
      na: checks.filter((c) => c.status === 'NA').length,
      unknown: checks.filter((c) => c.status === 'UNKNOWN').length,
      score_text: `${checks.filter((c) => c.status === 'PASS').length} / ${CANONICAL_CHECKS.length}`,
      overall_verdict: overallVerdict,
    },
    checks,
    extra_checks: leftoverExtras,
  };
}

function splitOtherAttemptBlocks(lines) {
  if (!lines.length) return [];
  const blocks = [];
  let cur = [];
  let curHasTx = false;
  let curHasTs = false;
  let curHasCheck = false;

  const flush = () => {
    if (cur.length) blocks.push(cur);
    cur = [];
    curHasTx = false;
    curHasTs = false;
    curHasCheck = false;
  };

  for (const line of lines) {
    const isHdr = ATTEMPT_HEADER_RE.test(line);
    const hasTx = Boolean(extractTransactionIdFromLine(line));
    const hasTs = Boolean(extractTimestampFromLine(line));
    const parsed = parseLineStatus(line);
    const isCheck = Boolean((parsed && !parsed.standalone && parsed.label) || DOC_EXPIRED_RE.test(line));

    // Start a new attempt block on an explicit Attempt header, or a new TX/timestamp after content was collected
    if (cur.length > 0 && (
      isHdr ||
      (hasTx && (curHasTx || curHasCheck)) ||
      (hasTs && (curHasTs || curHasCheck)) ||
      (isCheck && curHasCheck && DOC_EXPIRED_RE.test(line) && !curHasTx && !curHasTs)
    )) {
      flush();
    }
    cur.push(line);
    if (hasTx) curHasTx = true;
    if (hasTs) curHasTs = true;
    if (isCheck) curHasCheck = true;
  }
  flush();
  return blocks;
}

function computeCaptureStats(attempts) {
  const list = Array.isArray(attempts) ? attempts : [];
  const excludedDocExpired = list.filter((a) => a.excluded_from_capture_stats).length;
  const eligible = list.filter((a) => !a.excluded_from_capture_stats);
  const livenessClear = eligible.filter((a) => a.liveness && a.liveness.status === 'PASS').length;
  const livenessSuspected = eligible.filter((a) => a.liveness && a.liveness.status === 'FAIL').length;
  const livenessOther = eligible.length - livenessClear - livenessSuspected;
  return {
    total_attempts: list.length,
    excluded_doc_expired: excludedDocExpired,
    eligible_attempts: eligible.length,
    liveness_clear: livenessClear,
    liveness_suspected: livenessSuspected,
    liveness_other: livenessOther,
    capture_pass_rate: eligible.length > 0 ? Number((livenessClear / eligible.length).toFixed(4)) : null,
  };
}

function linkAttemptsToHar(pdfData, harData) {
  if (!pdfData || !Array.isArray(pdfData.attempts) || !pdfData.attempts.length) return pdfData;
  const attempts = pdfData.attempts;
  for (const a of attempts) {
    a.matches_session = false;
    a.match_reason = null;
  }

  const harIds = new Set(
    ((harData && Array.isArray(harData.session_ids)) ? harData.session_ids : [])
      .map((s) => String(s).trim().toLowerCase())
      .filter((s) => s.length >= 6)
  );
  const harStartMs = harData && harData.started_at ? Date.parse(harData.started_at) : NaN;
  const harEndMs = harData && harData.ended_at ? Date.parse(harData.ended_at) : harStartMs;
  const harMidMs = (!Number.isNaN(harStartMs) && !Number.isNaN(harEndMs)) ? 0.5 * (harStartMs + harEndMs) : harStartMs;

  let matchedIdx = -1;
  let confidence = 'current_default';

  // 1. Exact (or >=12 char substring) match on transaction / session ID
  if (harIds.size > 0) {
    for (let i = 0; i < attempts.length; i++) {
      const tx = attempts[i].transaction_id ? String(attempts[i].transaction_id).trim().toLowerCase() : '';
      if (!tx) continue;
      for (const hid of harIds) {
        const longEnough = tx.length >= 12 && hid.length >= 12;
        if (hid === tx || (longEnough && (hid.includes(tx) || tx.includes(hid)))) {
          matchedIdx = i;
          confidence = 'transaction_id';
          attempts[i].matches_session = true;
          attempts[i].match_reason = 'transaction_id';
          break;
        }
      }
      if (matchedIdx >= 0) break;
    }
  }

  // 2. Fallback: closest timestamp within +/- 15 minutes of the HAR capture window
  if (matchedIdx < 0 && !Number.isNaN(harMidMs)) {
    let bestDiff = 15 * 60 * 1000;
    for (let i = 0; i < attempts.length; i++) {
      const ms = attempts[i].timestamp_ms;
      if (typeof ms === 'number' && !Number.isNaN(ms)) {
        const diff = Math.abs(ms - harMidMs);
        if (diff <= bestDiff) {
          bestDiff = diff;
          matchedIdx = i;
        }
      }
    }
    if (matchedIdx >= 0) {
      confidence = 'timestamp';
      attempts[matchedIdx].matches_session = true;
      attempts[matchedIdx].match_reason = 'timestamp';
    }
  }

  if (matchedIdx < 0) {
    matchedIdx = 0;
    confidence = 'current_default';
    attempts[0].match_reason = 'current_default';
  }

  const chosen = attempts[matchedIdx];
  pdfData.matched_attempt_index = matchedIdx;
  pdfData.match_confidence = confidence;
  pdfData.liveness = { ...chosen.liveness };
  pdfData.summary = { ...chosen.summary };
  pdfData.checks = chosen.checks;
  pdfData.extra_checks = chosen.extra_checks;
  pdfData.is_document_expired = chosen.is_document_expired;
  pdfData.excluded_from_capture_stats = chosen.excluded_from_capture_stats;
  pdfData.capture_stats = computeCaptureStats(attempts);
  return pdfData;
}

function parseVendorReportText(rawText, { file = 'vendor_report.pdf', sourcePath = null, pageCount = 1, harData = null } = {}) {
  const rawLines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  let otherIdx = -1;
  for (let i = 0; i < rawLines.length; i++) {
    if (OTHER_ATTEMPTS_HEADING_RE.test(rawLines[i])) {
      otherIdx = i;
      break;
    }
  }

  const currentLines = otherIdx >= 0 ? rawLines.slice(0, otherIdx) : rawLines;
  const otherLines = otherIdx >= 0 ? rawLines.slice(otherIdx + 1) : [];

  const attempts = [];
  attempts.push(parseAttemptLines(currentLines, { attemptIndex: 0, isCurrent: true }));

  const otherBlocks = splitOtherAttemptBlocks(otherLines);
  for (let i = 0; i < otherBlocks.length; i++) {
    const parsed = parseAttemptLines(otherBlocks[i], { attemptIndex: attempts.length, isCurrent: false });
    // Keep any block that carries a transaction id, timestamp, doc-expired flag, or at least one check/verdict
    if (parsed.transaction_id || parsed.timestamp || parsed.is_document_expired || parsed.summary.matched_checks > 0 || parsed.overall_verdict !== 'UNKNOWN') {
      attempts.push(parsed);
    }
  }

  const primary = attempts[0];
  const result = {
    file,
    parsed_at: new Date().toISOString(),
    page_count: pageCount,
    raw_text_length: String(rawText || '').length,
    matched_attempt_index: 0,
    match_confidence: 'current_default',
    is_document_expired: primary.is_document_expired,
    excluded_from_capture_stats: primary.excluded_from_capture_stats,
    liveness: { ...primary.liveness },
    summary: { ...primary.summary },
    checks: primary.checks,
    extra_checks: primary.extra_checks,
    attempts,
    capture_stats: computeCaptureStats(attempts),
    text_preview: String(rawText || '').slice(0, 1200),
  };

  if (harData) linkAttemptsToHar(result, harData);
  return result;
}

function parseVendorPdfBuffer(pdfBuf, opts = {}) {
  const extracted = extractPdfTextFromBuffer(pdfBuf);
  return parseVendorReportText(extracted.text, {
    file: opts.file || 'vendor_report.pdf',
    sourcePath: opts.sourcePath || null,
    pageCount: extracted.pageCount,
    harData: opts.harData || null,
  });
}

function parseVendorPdf(pdfPath, opts = {}) {
  const buf = fs.readFileSync(pdfPath);
  return parseVendorPdfBuffer(buf, {
    file: path.basename(pdfPath),
    sourcePath: pdfPath,
    harData: opts.harData || null,
  });
}

module.exports = {
  CANONICAL_CHECKS,
  extractPdfTextFromBuffer,
  parseVendorReportText,
  parseVendorPdfBuffer,
  parseVendorPdf,
  linkAttemptsToHar,
  computeCaptureStats,
  normalizeStatusToken,
};
