import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const { PDFDocument, PDFName, PDFDict, PDFArray } = require('pdf-lib');
const { saveWithEdits, extractPages } = require('../src/core/edit');
const { ensureSigner, signPdf } = require('../src/core/sign');
const signatures = require('../src/main/signatures');
const recent = require('../src/main/recent');
const { ocrPng, setCacheDir } = require('../src/core/ocr');

const root = process.cwd();
const fixture = path.join(root, 'assets', 'fixture.pdf');

let failures = 0;
const check = (label, condition, detail = '') => {
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

if (!fs.existsSync(fixture)) {
  console.error('fixture missing; run `npm run fixture` first');
  process.exit(1);
}
const source = fs.readFileSync(fixture);

const near = (a, b, tolerance = 1e-6) => Math.abs(a - b) <= tolerance;

function readPageContent(doc, page) {
  const contents = page.node.Contents();
  const refs = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
  let content = '';
  for (const ref of refs) {
    const stream = doc.context.lookup(ref);
    const raw = typeof stream.getContents === 'function' ? stream.getContents() : stream.contents;
    let buffer = Buffer.from(raw || []);
    try {
      buffer = zlib.inflateSync(buffer);
    } catch {
      /* stream may be uncompressed */
    }
    content += buffer.toString('latin1');
  }
  return content;
}

function pageFonts(doc, page) {
  const resources = page.node.Resources();
  const fontDict = resources.lookup(PDFName.of('Font'), PDFDict);
  const fonts = [];
  if (!fontDict) return fonts;
  for (const [key, ref] of fontDict.entries()) {
    const font = doc.context.lookup(ref);
    fonts.push({ key: key.asString(), base: String(font.get(PDFName.of('BaseFont')) || '') });
  }
  return fonts;
}

console.log('\n[1] baseline');
{
  const doc = await PDFDocument.load(source);
  check('fixture has 3 pages', doc.getPageCount() === 3, String(doc.getPageCount()));
  check('fixture has applicant.name', Boolean(doc.getForm().getFieldMaybe('applicant.name')));
}

console.log('\n[2] form fill + annotations + rotation');
{
  const { bytes, errors } = await saveWithEdits(source, {
    formValues: { 'applicant.name': 'Ada Lovelace', 'applicant.agree': 'true' },
    annotations: [
      { page: 0, type: 'highlight', color: '#ffd400', opacity: 0.35, rect: { x: 60, y: 655, w: 260, h: 16 } },
      { page: 1, type: 'box', color: '#4d8dff', width: 1.5, rect: { x: 60, y: 300, w: 200, h: 90 } },
      { page: 2, type: 'text', color: '#ffd400', rect: { x: 60, y: 200, w: 260, h: 60 }, text: 'Reviewed and approved', fontSize: 12 },
    ],
    pageOps: { rotations: { 0: 90 }, order: [0, 1, 2] },
  });
  check('no edit errors', errors.length === 0, errors.join('; '));
  check('output is a valid PDF', bytes.subarray(0, 5).toString() === '%PDF-');

  const doc = await PDFDocument.load(bytes);
  check('page count preserved', doc.getPageCount() === 3, String(doc.getPageCount()));
  check('page 0 rotated to 90', doc.getPage(0).getRotation().angle === 90, String(doc.getPage(0).getRotation().angle));
  const field = doc.getForm().getFieldMaybe('applicant.name');
  check('text field value written', field && field.getText() === 'Ada Lovelace', field ? field.getText() : 'missing');
  const box = doc.getForm().getFieldMaybe('applicant.agree');
  check('checkbox checked', Boolean(box && box.isChecked()));
}

console.log('\n[2b] annotation save/reopen (green ink geometry + purple serif text)');
{
  const base = await PDFDocument.create();
  base.addPage([612, 792]);
  const blank = Buffer.from(await base.save());

  const inkPoints = [
    [96, 512],
    [180, 498],
    [284, 470],
    [398, 520],
    [486, 604],
  ];
  const inkWidth = 7;
  const text = 'Violet serif 22';
  const fontSize = 40.865;
  const textRect = { x: 88, y: 260, w: 250.019, h: 56 };
  const { bytes, errors } = await saveWithEdits(blank, {
    annotations: [
      { page: 0, type: 'ink', color: '#10b981', width: inkWidth, points: inkPoints },
      {
        page: 0,
        type: 'text',
        textColor: '#8b5cf6',
        font: 'serif',
        fontSize,
        rect: textRect,
        text,
      },
    ],
    pageOps: { rotations: {} },
  });
  check('no annotation export errors', errors.length === 0, errors.join('; '));

  const reopened = await PDFDocument.load(bytes);
  check('reopened PDF has one page', reopened.getPageCount() === 1, String(reopened.getPageCount()));
  const page = reopened.getPage(0);
  const content = readPageContent(reopened, page);
  const blocks = [...content.matchAll(/\bq\b([\s\S]*?)\bQ\b/g)].map((match) => match[1]);
  const GREEN = [0.06274509803921569, 0.7254901960784313, 0.5058823529411764];
  const PURPLE = [0.5450980392156862, 0.3607843137254902, 0.9647058823529412];
  const greenRg = GREEN.join(' ');
  const inkBlocks = blocks.filter((block) => block.includes(greenRg));
  const segments = inkBlocks.map((block) => {
    const points = [
      ...block.matchAll(/(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(m|l)\b/g),
    ].map((match) => [Number(match[1]), Number(match[2])]);
    return [points[0], points[points.length - 1]];
  });
  const inkWidthRe = new RegExp(`\\b${inkWidth}\\s+w\\b`);
  check(
    'green ink stroke color exported',
    inkBlocks.length === inkPoints.length - 1,
    `blocks=${inkBlocks.length}`
  );
  check(
    `green ink ${inkWidth} pt width exported`,
    inkBlocks.length > 0 && inkBlocks.every((block) => inkWidthRe.test(block))
  );
  check(
    'green ink geometry preserved',
    inkPoints.slice(1).every((end, index) =>
      segments.some(
        ([startPoint, endPoint]) =>
          near(startPoint[0], inkPoints[index][0]) &&
          near(startPoint[1], inkPoints[index][1]) &&
          near(endPoint[0], end[0]) &&
          near(endPoint[1], end[1])
      )
    ),
    JSON.stringify(segments)
  );

  const purpleOps = [
    ...content.matchAll(
      /(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(rg|RG)\b/g
    ),
  ]
    .map((match) => ({
      rgb: [Number(match[1]), Number(match[2]), Number(match[3])],
      op: match[4],
    }))
    .filter(({ rgb }) => rgb.every((value, index) => near(value, PURPLE[index])));
  check('purple text color exported', purpleOps.some((op) => op.op === 'rg'), JSON.stringify(purpleOps));

  const fonts = pageFonts(reopened, page);
  const times = fonts.find((font) => font.base.includes('Times-Roman'));
  check('serif text exports Times-Roman', Boolean(times), JSON.stringify(fonts));
  const tfOps = [
    ...content.matchAll(/\/([^\s/]+)\s+([\d.]+)\s+Tf/g),
  ].map((match) => ({ font: match[1], size: Number(match[2]) }));
  check(
    'resized serif font size preserved',
    Boolean(times) &&
      tfOps.some((op) => `/${op.font}` === times.key && near(op.size, fontSize, 0.001)),
    JSON.stringify(tfOps)
  );

  const decodedStrings = [
    ...[...content.matchAll(/<([0-9A-Fa-f]{2,})>/g)].map((match) =>
      Buffer.from(match[1].length % 2 ? `${match[1]}0` : match[1], 'hex').toString('latin1')
    ),
    ...[...content.matchAll(/\(((?:\\.|[^\\)])*)\)\s*(?:Tj|TJ)/g)].map((match) => match[1]),
  ];
  check(
    'purple serif text content exported',
    decodedStrings.some((value) => value.includes(text)),
    JSON.stringify(decodedStrings)
  );

  const boxH = Math.max(textRect.h, fontSize * 1.35 + 6);
  const expectedX = textRect.x + 4;
  const expectedY = textRect.y + boxH - fontSize - 3;
  const textMatrices = [
    ...content.matchAll(/1 0 0 1 (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) Tm/g),
  ].map((match) => ({ x: Number(match[1]), y: Number(match[2]) }));
  check(
    'purple text position preserved',
    textMatrices.some(({ x, y }) => near(x, expectedX, 0.01) && near(y, expectedY, 0.01)),
    JSON.stringify({ expected: { x: expectedX, y: expectedY }, textMatrices })
  );
}

console.log('\n[3] delete');
{
  const { bytes, errors } = await saveWithEdits(source, { pageOps: { rotations: {}, deletes: [1] } });
  check('no delete errors', errors.length === 0, errors.join('; '));
  const doc = await PDFDocument.load(bytes);
  check('deleted to 2 pages', doc.getPageCount() === 2, String(doc.getPageCount()));
  const first = doc.getPage(0).getSize();
  check(
    'surviving page 0 is the original page 1 (612x792)',
    first.width === 612 && first.height === 792,
    JSON.stringify(first)
  );
  const second = doc.getPage(1).getSize();
  check(
    'surviving page 1 is the original page 3 (500x700)',
    second.width === 500 && second.height === 700,
    JSON.stringify(second)
  );
  const blocked = await saveWithEdits(source, { pageOps: { rotations: {}, deletes: [0, 1, 2] } });
  check('refuses to delete every page', blocked.errors.length > 0);
  check('kept all pages when refusing', (await PDFDocument.load(blocked.bytes)).getPageCount() === 3, 'not 3');
}

console.log('\n[4] extract');
{
  const out = await extractPages(source, [1]);
  const doc = await PDFDocument.load(out);
  check('extract produced 1 page', doc.getPageCount() === 1, String(doc.getPageCount()));
  const size = doc.getPage(0).getSize();
  check('extracted the second page (595x842)', size.width === 595 && size.height === 842, JSON.stringify(size));
}

console.log('\n[5] sign');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnipdf-'));
  const signer = ensureSigner(dir);
  check('signer p12 created', signer.p12.length > 500, String(signer.p12.length));
  const signed = await signPdf(source, {
    pageIndex: 0,
    rect: { x: 330, y: 80, w: 210, h: 64 },
    name: 'Ada Lovelace',
    reason: 'Approved',
    location: 'London',
    signer,
  });
  const raw = signed.toString('latin1');
  check('signature dictionary present', raw.includes('/ByteRange'));
  check('subfilter set', raw.includes('/SubFilter'));
  const doc = await PDFDocument.load(signed);
  check('signed document still loads', doc.getPageCount() === 3, String(doc.getPageCount()));
  const fields = doc.getForm().getFields().map((f) => f.constructor.name);
  check('signature field added', fields.includes('PDFSignature'), fields.join(',') || 'none');

  const signaturePng = fs.readFileSync(path.join(root, 'assets', 'icon-16.png'));
  const signedWithImage = await signPdf(source, {
    pageIndex: 0,
    rect: { x: 330, y: 80, w: 210, h: 64 },
    name: 'Ada Lovelace',
    reason: 'Approved',
    location: 'London',
    signatureImage: signaturePng,
    signer,
  });
  const imageRaw = signedWithImage.toString('latin1');
  check('signature image embedded', imageRaw.includes('/Subtype /Image'));
  const imageDoc = await PDFDocument.load(signedWithImage);
  check('image-signed document still loads', imageDoc.getPageCount() === 3, String(imageDoc.getPageCount()));
  const imageFields = imageDoc.getForm().getFields().map((f) => f.constructor.name);
  check('image signature field added', imageFields.includes('PDFSignature'), imageFields.join(',') || 'none');

  const savedDataUrl = `data:image/png;base64,${signaturePng.toString('base64')}`;
  const stored = signatures.save(dir, { name: 'Test signature', dataUrl: savedDataUrl });
  check('saved signature persisted', signatures.list(dir).some((item) => item.id === stored.id));
  signatures.remove(dir, stored.id);
  check('saved signature removed', !signatures.list(dir).some((item) => item.id === stored.id));
}

console.log('\n[6] OCR');
{
  const sample = path.join(root, 'assets', 'ocr-sample.png');
  if (!fs.existsSync(sample)) {
    console.log('  SKIP  no assets/ocr-sample.png');
  } else {
    setCacheDir(path.join(root, '.tessdata'));
    const result = await ocrPng(fs.readFileSync(sample), 'eng');
    check('OCR returned word boxes', result.words.length > 0, `words=${result.words.length}`);
    check('OCR recognised the caption', /Hello/i.test(result.text), JSON.stringify(result.text.slice(0, 60)));
    const w = result.words[0];
    check(
      'word boxes have geometry',
      Boolean(w && w.bbox && w.bbox.x1 > w.bbox.x0 && w.bbox.y1 > w.bbox.y0),
      JSON.stringify(w && w.bbox)
    );
  }
}

console.log('\n[7] recent files');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnipdf-recent-'));
  const alpha = path.join(dir, 'alpha.pdf');
  const beta = path.join(dir, 'beta.PDF');
  fs.writeFileSync(alpha, source);
  fs.writeFileSync(beta, source);

  recent.add(dir, alpha);
  recent.add(dir, beta);
  recent.add(dir, alpha);
  let entries = recent.list(dir);
  check('most recent file comes first', entries[0] && entries[0].path === alpha, JSON.stringify(entries));
  check('duplicate paths are removed', entries.filter((item) => item.path === alpha).length === 1);
  check('recent entries include names', entries[0] && entries[0].name === 'alpha.pdf', JSON.stringify(entries[0]));

  recent.setPosition(dir, alpha, { page: 2, offset: 0.4 });
  const saved = recent.getPosition(dir, alpha);
  check('reading position saved', saved && saved.page === 2 && saved.offset === 0.4, JSON.stringify(saved));
  recent.add(dir, alpha);
  const kept = recent.getPosition(dir, alpha);
  check('reopening keeps reading position', kept && kept.page === 2, JSON.stringify(kept));
  recent.remove(dir, alpha);
  check('removing an entry drops its reading position', recent.getPosition(dir, alpha) === null);

  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnipdf-legacy-'));
  fs.writeFileSync(path.join(legacyDir, 'recent.json'), JSON.stringify([alpha]));
  const legacy = recent.list(legacyDir);
  check('legacy path-only history still loads', legacy.length === 1 && legacy[0].path === alpha, JSON.stringify(legacy));

  fs.unlinkSync(beta);
  entries = recent.list(dir);
  check('missing files are pruned', entries.every((item) => item.path !== beta), JSON.stringify(entries));
  recent.clear(dir);
  check('recent list can be cleared', recent.list(dir).length === 0);
}

console.log('\n[8] thumbnail fit');
{
  const thumbFit = await import('../renderer/thumb-fit.js');
  const { readPageBoxes } = require('../src/core/pageinfo');
  const {
    THUMB_BOX_WIDTH,
    THUMB_MAX_HEIGHT,
    THUMB_MIN_HEIGHT,
    thumbPixelRatio,
    rotatedBoxDimensions,
    planThumbFit,
    containRect,
  } = thumbFit;

  check(
    'display scale is clamped to 1x..2x',
    thumbPixelRatio(1) === 1 &&
      thumbPixelRatio(1.25) === 1.25 &&
      thumbPixelRatio(1.5) === 1.5 &&
      thumbPixelRatio(2) === 2 &&
      thumbPixelRatio(3) === 2 &&
      thumbPixelRatio(0.75) === 1 &&
      thumbPixelRatio(NaN) === 1
  );

  // Wide grid: tiny, huge, very tall, very wide, ultra-wide, ultra-tall and
  // odd shapes at every /Rotate and every supported display scale. Every
  // thumbnail must fit: bitmap within limits, page viewport inside the
  // bitmap, box height clamped, contain rect inside, page ratio kept.
  const shapes = [
    [1, 1],
    [36, 36],
    [144, 72],
    [612, 792],
    [595, 842],
    [1500, 1500],
    [3000, 4000],
    [300, 2400],
    [2400, 300],
    [1200, 60],
    [60, 1200],
    [500, 50000],
    [50000, 500],
    [10000, 1],
    [1, 10000],
  ];
  const fitProblems = [];
  let cells = 0;
  for (const [pw, ph] of shapes) {
    for (const rot of [0, 90, 180, 270]) {
      for (const dpr of [1, 1.25, 1.5, 2]) {
        cells += 1;
        const dims = rotatedBoxDimensions([0, 0, pw, ph], rot, 1);
        const plan = planThumbFit(dims.width, dims.height, dpr);
        const issues = [];
        const maxW = Math.floor(THUMB_BOX_WIDTH * dpr);
        const maxH = Math.floor(THUMB_MAX_HEIGHT * dpr);
        if (
          !(
            plan.bitmapWidth >= 1 &&
            plan.bitmapHeight >= 1 &&
            plan.bitmapWidth <= maxW &&
            plan.bitmapHeight <= maxH
          )
        ) {
          issues.push('bitmap limits');
        }
        if (
          !(
            plan.viewportWidth > 0 &&
            plan.viewportHeight > 0 &&
            plan.viewportWidth <= plan.bitmapWidth + 1e-6 &&
            plan.viewportHeight <= plan.bitmapHeight + 1e-6
          )
        ) {
          issues.push(
            `clipped vp ${plan.viewportWidth.toFixed(2)}x${plan.viewportHeight.toFixed(2)} > ${plan.bitmapWidth}x${plan.bitmapHeight}`
          );
        }
        if (!(Math.abs(plan.viewportWidth / plan.viewportHeight - plan.aspect) <= plan.aspect * 1e-6)) {
          issues.push('viewport ratio');
        }
        if (!(plan.boxHeight >= THUMB_MIN_HEIGHT - 1e-6 && plan.boxHeight <= THUMB_MAX_HEIGHT + 1e-6)) {
          issues.push('box clamp');
        }
        const rect = containRect(plan.bitmapWidth, plan.bitmapHeight, plan.boxWidth, plan.boxHeight);
        if (!(rect.fits && rect.width > 0 && rect.height > 0)) issues.push('contain rect');
        // The whole-page bitmap keeps the page ratio up to whole-pixel
        // rounding, for shapes whose short side is tall enough to resolve it.
        const shortSide = Math.min(plan.bitmapWidth, plan.bitmapHeight);
        const longSide = Math.max(plan.bitmapWidth, plan.bitmapHeight);
        const aspect = plan.aspect;
        const tol = aspect * (0.6 / shortSide + 0.6 / longSide) + 0.002;
        if (
          aspect >= 1 / 60 &&
          aspect <= 60 &&
          !(Math.abs(plan.bitmapWidth / plan.bitmapHeight - aspect) <= tol)
        ) {
          issues.push('bitmap ratio');
        }
        if (issues.length) fitProblems.push(`${pw}x${ph} r${rot} @${dpr}x: ${issues.join(', ')}`);
      }
    }
  }
  check(
    `thumbnail fit holds for ${cells} size/rotation/scale combinations`,
    fitProblems.length === 0,
    fitProblems.slice(0, 3).join(' | ')
  );

  const letter = planThumbFit(612, 792, 1);
  const letter2x = planThumbFit(612, 792, 2);
  const ultraWide = planThumbFit(1200, 60, 1);
  const ultraTall = planThumbFit(60, 1200, 1.5);
  check(
    'letter thumbnail keeps the page ratio',
    Math.abs(letter.bitmapWidth / letter.bitmapHeight - 612 / 792) < 0.01 &&
      Math.abs(letter.boxHeight - 189) < 1 &&
      letter.viewportHeight <= letter.bitmapHeight
  );
  check(
    '2x display scale enlarges the bitmap within limits',
    letter2x.bitmapWidth > letter.bitmapWidth &&
      letter2x.bitmapWidth <= 292 &&
      letter2x.bitmapHeight <= 400 &&
      letter2x.viewportHeight <= letter2x.bitmapHeight
  );
  check(
    'ultra-wide page gets the minimum box height and fits',
    ultraWide.boxHeight === THUMB_MIN_HEIGHT &&
      ultraWide.bitmapWidth <= THUMB_BOX_WIDTH &&
      ultraWide.viewportWidth <= ultraWide.bitmapWidth + 1e-6
  );
  check(
    'ultra-tall page is capped at the maximum box height and fits',
    ultraTall.boxHeight === THUMB_MAX_HEIGHT &&
      ultraTall.bitmapHeight <= Math.floor(THUMB_MAX_HEIGHT * 1.5) &&
      ultraTall.viewportHeight <= ultraTall.bitmapHeight + 1e-6
  );
  check(
    'rotation swaps the display axes and applies UserUnit',
    rotatedBoxDimensions([0, 0, 612, 792], 90, 1).width === 792 &&
      rotatedBoxDimensions([0, 0, 612, 792], 270, 1).height === 612 &&
      rotatedBoxDimensions([0, 0, 612, 792], 180, 1).width === 612 &&
      rotatedBoxDimensions([0, 0, 300, 400], 90, 2).width === 800
  );
  check(
    'reversed box corners are normalized',
    rotatedBoxDimensions([612, 792, 0, 0], 0, 1).width === 612 &&
      rotatedBoxDimensions([612, 792, 0, 0], 0, 1).height === 792
  );
  const broken = planThumbFit(0, -5, 1);
  const brokenNaN = planThumbFit(NaN, Infinity, 1);
  check(
    'invalid page sizes fall back instead of clipping',
    broken.viewportWidth <= broken.bitmapWidth &&
      broken.viewportHeight <= broken.bitmapHeight &&
      broken.bitmapWidth >= 1 &&
      brokenNaN.viewportWidth <= brokenNaN.bitmapWidth &&
      brokenNaN.bitmapHeight >= 1
  );

  // object-fit: contain geometry: a bitmap with a rounded ratio stays fully
  // visible and centered inside a box of another shape.
  const contain = containRect(219, 11, 146, 28);
  const contained = containRect(7, 200, 146, 200);
  check(
    'contain rect keeps the whole bitmap inside the box',
    contain.fits &&
      contained.fits &&
      contain.width <= 146 &&
      contain.height <= 28 &&
      Math.abs(contain.width / contain.height - 219 / 11) < 1e-6 &&
      Math.abs(contain.x * 2 + contain.width - 146) < 1e-6 &&
      Math.abs(contain.y * 2 + contain.height - 28) < 1e-6
  );

  // Main-process page box reader: full MediaBox even with a CropBox, shifted
  // boxes, inherited boxes and unusual sizes.
  const boxesDoc = await PDFDocument.create();
  const boxesShapes = [
    [0, 0, 612, 792, [150, 150, 462, 642]],
    [0, 0, 36, 36, null],
    [0, 0, 300, 2400, null],
    [0, 0, 2400, 300, null],
    [50, 80, 662, 872, null],
  ];
  for (const [x0, y0, x1, y1, crop] of boxesShapes) {
    const page = boxesDoc.addPage([x1 - x0, y1 - y0]);
    if (x0 || y0) page.setMediaBox(x0, y0, x1 - x0, y1 - y0);
    if (crop) page.setCropBox(crop[0], crop[1], crop[2] - crop[0], crop[3] - crop[1]);
  }
  const inheritedPage = boxesDoc.addPage([500, 700]);
  inheritedPage.node.delete(PDFName.of('MediaBox'));
  boxesDoc.catalog.Pages().set(PDFName.of('MediaBox'), boxesDoc.context.obj([0, 0, 500, 700]));
  const boxesBytes = await boxesDoc.save();
  const boxes = await readPageBoxes(boxesBytes);
  const boxEq = (a, b) =>
    Array.isArray(a) && Array.isArray(b) && a.length === 4 && a.every((v, i) => Math.abs(v - b[i]) < 0.01);
  check('page box reader returns one box per page', boxes.length === 6, String(boxes.length));
  check(
    'CropBox page reports the full MediaBox',
    boxEq(boxes[0].mediaBox, [0, 0, 612, 792]) && boxEq(boxes[0].cropBox, [150, 150, 462, 642]),
    JSON.stringify(boxes[0])
  );
  check(
    'tiny and extreme page boxes are read exactly',
    boxEq(boxes[1].mediaBox, [0, 0, 36, 36]) &&
      boxEq(boxes[2].mediaBox, [0, 0, 300, 2400]) &&
      boxEq(boxes[3].mediaBox, [0, 0, 2400, 300])
  );
  check(
    'shifted MediaBox keeps its origin',
    boxEq(boxes[4].mediaBox, [50, 80, 662, 872]),
    JSON.stringify(boxes[4])
  );
  check(
    'inherited MediaBox is resolved',
    boxEq(boxes[5].mediaBox, [0, 0, 500, 700]),
    JSON.stringify(boxes[5])
  );
  let badBoxes = null;
  try {
    await readPageBoxes(Buffer.from('%PDF-1.4 not a real pdf'));
  } catch (error) {
    badBoxes = error;
  }
  check('unreadable PDF rejects so the viewer can fall back', Boolean(badBoxes));
}

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
