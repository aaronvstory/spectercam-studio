'use strict';
// Unit tests for pure-JS Vendor PDF 11-check parser (src/pdf_parser.js).
// Builds real spec-valid FlateDecode-compressed synthetic PDFs (10/11 PASS + Liveness FAIL,
// full 11/11 PASS, two-line table layout, and ToUnicode CMap hex encoding) and verifies zero-binary extraction.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const pdfParser = require('../src/pdf_parser');

function pdfEscape(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

// Construct a genuine, spec-valid FlateDecode-compressed PDF 1.4 document with proper xref table.
function buildSyntheticFlatePdf(contentOps, { cmapStream = null } = {}) {
  const compressed = zlib.deflateSync(Buffer.from(contentOps, 'latin1'));
  const objects = [];
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n');
  objects.push('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n');
  if (cmapStream) {
    objects.push('4 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /SyntheticFont /ToUnicode 6 0 R >>\nendobj\n');
  } else {
    objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
  }
  const obj5Head = Buffer.from(`5 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1');
  const obj5Tail = Buffer.from('\nendstream\nendobj\n', 'latin1');
  const obj5 = Buffer.concat([obj5Head, compressed, obj5Tail]);

  const parts = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  const offsets = [0];
  let curLen = parts[0].length;
  const pushObj = (buf) => {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'latin1');
    offsets.push(curLen);
    parts.push(b);
    curLen += b.length;
  };

  for (const s of objects) pushObj(s);
  pushObj(obj5);

  if (cmapStream) {
    const cmapComp = zlib.deflateSync(Buffer.from(cmapStream, 'latin1'));
    const obj6 = Buffer.concat([
      Buffer.from(`6 0 obj\n<< /Length ${cmapComp.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      cmapComp,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
    pushObj(obj6);
  }

  const xrefOffset = curLen;
  const nObj = offsets.length;
  let xref = `xref\n0 ${nObj}\n0000000000 65535 f \n`;
  for (let i = 1; i < nObj; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${nObj} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

function linesToPdfStream(lines) {
  const ops = ['BT', '/F1 11 Tf', '1 0 0 1 48 740 Tm'];
  lines.forEach((line, idx) => {
    if (idx > 0) ops.push('0 -18 Td');
    if (idx % 3 === 1 && line.includes(':')) {
      // Exercise TJ kerning array syntax on every 3rd line
      const [lhs, rhs] = line.split(':');
      ops.push(`[(${pdfEscape(lhs)}:) -220 (${pdfEscape(rhs.trim())})] TJ`);
    } else {
      ops.push(`(${pdfEscape(line)}) Tj`);
    }
  });
  ops.push('ET');
  return ops.join('\n');
}

function runPdfParserTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spcam-pdf-test-'));
  try {
    // 1. Realistic FlateDecode synthetic PDF with 11 checks: 10 PASS, Liveness FAIL
    const runLines = [
      'Identity Verification Report',
      'Session ID: synthetic-test-001',
      '1. Liveness Detection: FAIL (Presentation attack suspected)',
      '2. Face Comparison: PASS (Similarity 98.4%)',
      '3. Document Authenticity: PASS',
      '4. Tampering & Forgery Check: PASS',
      '5. Document Expiry & Validity: PASS',
      '6. MRZ / Barcode Verification: PASS',
      '7. Visual / Font / Layout Inspection: PASS',
      '8. Image Quality / Blur / Glare: PASS',
      '9. Data Consistency Cross-Check: PASS',
      '10. Age / Identity Match: PASS',
      '11. Watchlist / General Screening: PASS',
    ];
    const pdfBuf = buildSyntheticFlatePdf(linesToPdfStream(runLines));
    const pdfPath = path.join(tmpDir, 'vendor_report.pdf');
    fs.writeFileSync(pdfPath, pdfBuf);

    const parsed = pdfParser.parseVendorPdf(pdfPath);
    assert.strictEqual(parsed.file, 'vendor_report.pdf');
    assert.strictEqual(parsed.page_count, 1);
    assert.strictEqual(parsed.checks.length, 11, 'must always report 11 canonical checks');
    assert.strictEqual(parsed.checks[0].id, 'liveness', 'Liveness must be Check #1');
    assert.strictEqual(parsed.checks[0].is_primary, true, 'Liveness must be marked primary');
    assert.strictEqual(parsed.liveness.status, 'FAIL', 'Liveness hero readout must be FAIL');
    assert.strictEqual(parsed.liveness.raw_name, 'Liveness Detection');
    assert.ok(parsed.liveness.detail.includes('Presentation attack'), `expected detail, got: ${parsed.liveness.detail}`);
    assert.strictEqual(parsed.summary.total_checks, 11);
    assert.strictEqual(parsed.summary.matched_checks, 11);
    assert.strictEqual(parsed.summary.passed, 10);
    assert.strictEqual(parsed.summary.failed, 1);
    assert.strictEqual(parsed.summary.score_text, '10 / 11');
    assert.strictEqual(parsed.summary.overall_verdict, 'FAIL');
    for (let i = 1; i < 11; i++) {
      assert.strictEqual(parsed.checks[i].status, 'PASS', `check #${i + 1} (${parsed.checks[i].canonical_name}) expected PASS`);
    }
    console.log('PASS pdf_parser (FlateDecode 11-check PDF: Liveness FAIL primary + 10/11 PASS)');

    // 2. Two-line table layout + alternate vendor wording (all 11 PASS)
    const twoLineRows = [
      'Verification Summary',
      'Passive Liveness Anti-Spoofing',
      'VERIFIED',
      'Facial Similarity',
      'CLEAR',
      'Document Security Features',
      'APPROVED',
      'Digital Manipulation / Deepfake',
      'CLEAR',
      'Expiration Date Check',
      'VALID',
      'PDF417 Barcode Checksum',
      'PASSED',
      'Template & Typography',
      'OK',
      'Sharpness & Lighting',
      'PASS',
      'OCR Field Consistency',
      'VERIFIED',
      'Date of Birth Match',
      'PASS',
      'AML / Sanctions Watchlist',
      'CLEAR',
    ];
    const passPdfBuf = buildSyntheticFlatePdf(linesToPdfStream(twoLineRows));
    const passRes = pdfParser.parseVendorPdfBuffer(passPdfBuf, { file: 'pass_report.pdf' });
    assert.strictEqual(passRes.liveness.status, 'PASS');
    assert.strictEqual(passRes.summary.passed, 11);
    assert.strictEqual(passRes.summary.failed, 0);
    assert.strictEqual(passRes.summary.score_text, '11 / 11');
    assert.strictEqual(passRes.summary.overall_verdict, 'PASS');
    assert.strictEqual(passRes.checks[0].raw_name, 'Passive Liveness Anti-Spoofing');
    assert.strictEqual(passRes.checks[0].raw_status, 'VERIFIED');
    console.log('PASS pdf_parser (two-line table layout + vendor wording aliases: 11/11 PASS)');

    // 3. ToUnicode CMap hex-encoded font PDF (Chrome / Puppeteer / ReportLab subset font simulation)
    const cmap = [
      '/CIDInit /ProcSet findresource begin',
      '1 beginbfchar',
      '<0001> <004C>', // L
      'endbfchar',
      '2 beginbfrange',
      '<0002> <0002> <0069>', // i
      '<0010> <0029> <0041>', // A..Z
      'endbfrange',
      'end',
    ].join('\n');
    // Encode "Li" + ": PASS" using hex + literal mix
    const cmapOps = [
      'BT',
      '/F1 12 Tf',
      '1 0 0 1 40 720 Tm',
      '[<00010002> (veness Check: ) <001500100018001B>] TJ', // "Liveness Check: FAIL" (F=0x15, A=0x10, I=0x18, L=0x1B)
      'ET',
    ].join('\n');
    const cmapPdf = buildSyntheticFlatePdf(cmapOps, { cmapStream: cmap });
    const cmapRes = pdfParser.parseVendorPdfBuffer(cmapPdf, { file: 'cmap_report.pdf' });
    assert.strictEqual(cmapRes.liveness.status, 'FAIL', `expected FAIL from ToUnicode CMap PDF, got ${cmapRes.liveness.status}`);
    console.log('PASS pdf_parser (ToUnicode CMap bfchar/bfrange hex glyph decoding)');

    // 4. Reject non-PDF input cleanly
    let threw = false;
    try { pdfParser.parseVendorPdfBuffer(Buffer.from('not a pdf file at all')); } catch (_) { threw = true; }
    assert.strictEqual(threw, true, 'must reject non-PDF buffers');
    console.log('PASS pdf_parser (invalid file guard)');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runPdfParserTests();
