import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont } from 'pdf-lib';
import { createWorker } from 'tesseract.js';
import type {
  NormalizedRect,
  OcrWordToken,
  PairMatchStatus,
  PdfDocumentMeta,
  TextReplaceReport,
  TextReplacementPair,
} from '../types/pdf';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface LoadedPdfContext {
  originalBytes: Uint8Array;
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  meta: PdfDocumentMeta;
  page1Viewport1: pdfjsLib.PageViewport;
}

function createId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}_${Date.now().toString(36)}`;
}

let measureCanvas: HTMLCanvasElement | null = null;
function measureTextWidth(text: string, fontSizePx: number): number {
  if (!measureCanvas) {
    measureCanvas = document.createElement('canvas');
  }
  const ctx = measureCanvas.getContext('2d');
  if (!ctx) return text.length * fontSizePx * 0.55;
  ctx.font = `${Math.max(fontSizePx, 6)}px sans-serif`;
  return ctx.measureText(text).width;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Sanitizes characters outside WinAnsiEncoding so pdf-lib StandardFonts never throw.
 */
function sanitizeForStandardFont(input: string): string {
  return input
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}

export async function loadPdfFromBytes(
  rawBytes: Uint8Array,
  fileName: string,
  fileSize: number,
): Promise<LoadedPdfContext> {
  const safeBytes = new Uint8Array(rawBytes);
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(safeBytes) });
  const pdfDoc = await loadingTask.promise;

  const page1 = await pdfDoc.getPage(1);
  const viewport1 = page1.getViewport({ scale: 1 });
  const textContent = await page1.getTextContent();
  const nonEmptyItems = textContent.items.filter(
    (item) => 'str' in item && item.str.trim().length > 0,
  );

  const meta: PdfDocumentMeta = {
    fileName,
    fileSize,
    numPages: pdfDoc.numPages,
    page1WidthPt: Math.round(viewport1.width),
    page1HeightPt: Math.round(viewport1.height),
    orientation: viewport1.width > viewport1.height ? 'Landscape' : 'Portrait',
    hasTextLayerOnPage1: nonEmptyItems.length > 0,
  };

  return {
    originalBytes: safeBytes,
    pdfDoc,
    meta,
    page1Viewport1: viewport1,
  };
}

export async function renderPageToCanvas(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale: number,
): Promise<pdfjsLib.PageViewport> {
  const page = await pdfDoc.getPage(pageNumber);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const viewport = page.getViewport({ scale });
  const renderViewport = page.getViewport({ scale: scale * dpr });

  canvas.width = Math.floor(renderViewport.width);
  canvas.height = Math.floor(renderViewport.height);
  canvas.style.width = `${Math.floor(viewport.width)}px`;
  canvas.style.height = `${Math.floor(viewport.height)}px`;

  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Gagal menginisialisasi kanvas rendering PDF.');

  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.restore();

  await page.render({
    canvasContext: ctx,
    canvas,
    viewport: renderViewport,
  }).promise;

  return viewport;
}

interface PositionedSegment {
  str: string;
  vx1: number;
  vy1: number;
  vx2: number;
  vy2: number;
  fontHeight: number;
  fontName: string;
  fontFamily: string;
  lineGroup: number;
}

async function searchVectorTextSinglePair(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  pair: TextReplacementPair,
): Promise<NormalizedRect[]> {
  const cleanQuery = pair.oldText.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!cleanQuery) return [];

  const page = await pdfDoc.getPage(1);
  const viewport1 = page.getViewport({ scale: 1 });
  const textContent = await page.getTextContent();
  const styles = textContent.styles ?? {};

  const rawSegments: Omit<PositionedSegment, 'lineGroup'>[] = [];

  for (const item of textContent.items) {
    if (!('str' in item) || !item.str) continue;
    const str = item.str;
    if (str.length === 0) continue;

    const pdfAngle = Math.atan2(item.transform[1], item.transform[0]);
    const endPdfX = item.transform[4] + item.width * Math.cos(pdfAngle);
    const endPdfY = item.transform[5] + item.width * Math.sin(pdfAngle);

    const [vx1, vy1] = viewport1.convertToViewportPoint(item.transform[4], item.transform[5]);
    const [vx2, vy2] = viewport1.convertToViewportPoint(endPdfX, endPdfY);

    const vt = pdfjsLib.Util.transform(viewport1.transform, item.transform);
    const fontHeight = Math.hypot(vt[2], vt[3]) || item.height || 10;
    const styleObj = styles[item.fontName];
    const fontFamily = styleObj?.fontFamily ?? 'sans-serif';

    rawSegments.push({
      str,
      vx1,
      vy1,
      vx2,
      vy2,
      fontHeight,
      fontName: item.fontName ?? '',
      fontFamily,
    });
  }

  if (rawSegments.length === 0) return [];

  const sorted = [...rawSegments].sort((a, b) => {
    const yDiff = a.vy1 - b.vy1;
    const tol = Math.max(a.fontHeight, b.fontHeight) * 0.45;
    if (Math.abs(yDiff) > tol) return yDiff;
    return Math.min(a.vx1, a.vx2) - Math.min(b.vx1, b.vx2);
  });

  const segments: PositionedSegment[] = [];
  let currentLineGroup = 0;
  let lineAnchorY = sorted[0].vy1;
  let lineAnchorH = sorted[0].fontHeight;

  for (const seg of sorted) {
    const tol = Math.max(lineAnchorH, seg.fontHeight) * 0.5;
    if (Math.abs(seg.vy1 - lineAnchorY) > tol) {
      currentLineGroup += 1;
      lineAnchorY = seg.vy1;
      lineAnchorH = seg.fontHeight;
    }
    segments.push({ ...seg, lineGroup: currentLineGroup });
  }

  const linesMap = new Map<number, PositionedSegment[]>();
  for (const seg of segments) {
    const arr = linesMap.get(seg.lineGroup);
    if (arr) arr.push(seg);
    else linesMap.set(seg.lineGroup, [seg]);
  }

  const results: NormalizedRect[] = [];

  for (const [, lineSegs] of linesMap) {
    lineSegs.sort((a, b) => Math.min(a.vx1, a.vx2) - Math.min(b.vx1, b.vx2));

    let lineText = '';
    const charRefs: Array<{ segIndex: number; localIndex: number } | null> = [];

    for (let sIdx = 0; sIdx < lineSegs.length; sIdx++) {
      const seg = lineSegs[sIdx];
      if (sIdx > 0) {
        const prev = lineSegs[sIdx - 1];
        const prevEnd = Math.max(prev.vx1, prev.vx2);
        const curStart = Math.min(seg.vx1, seg.vx2);
        const gap = curStart - prevEnd;
        const needsSpace =
          gap > Math.min(prev.fontHeight, seg.fontHeight) * 0.16 &&
          !lineText.endsWith(' ') &&
          !seg.str.startsWith(' ');
        if (needsSpace) {
          lineText += ' ';
          charRefs.push(null);
        }
      }

      for (let cIdx = 0; cIdx < seg.str.length; cIdx++) {
        lineText += seg.str[cIdx];
        charRefs.push({ segIndex: sIdx, localIndex: cIdx });
      }
    }

    let normLine = '';
    const normToRawIdx: number[] = [];
    let prevWasSpace = false;
    for (let i = 0; i < lineText.length; i++) {
      const ch = lineText[i];
      const isSpace = /\s/.test(ch);
      if (isSpace) {
        if (!prevWasSpace && normLine.length > 0) {
          normLine += ' ';
          normToRawIdx.push(i);
          prevWasSpace = true;
        }
      } else {
        normLine += ch.toLowerCase();
        normToRawIdx.push(i);
        prevWasSpace = false;
      }
    }

    let searchFrom = 0;
    while (searchFrom <= normLine.length - cleanQuery.length) {
      const foundIdx = normLine.indexOf(cleanQuery, searchFrom);
      if (foundIdx === -1) break;

      const rawStart = normToRawIdx[foundIdx];
      const rawEnd = normToRawIdx[foundIdx + cleanQuery.length - 1];

      const segRanges = new Map<number, { minLocal: number; maxLocal: number }>();
      for (let r = rawStart; r <= rawEnd; r++) {
        const ref = charRefs[r];
        if (!ref) continue;
        const existing = segRanges.get(ref.segIndex);
        if (!existing) {
          segRanges.set(ref.segIndex, { minLocal: ref.localIndex, maxLocal: ref.localIndex });
        } else {
          existing.minLocal = Math.min(existing.minLocal, ref.localIndex);
          existing.maxLocal = Math.max(existing.maxLocal, ref.localIndex);
        }
      }

      let boxMinX = Infinity;
      let boxMinY = Infinity;
      let boxMaxX = -Infinity;
      let boxMaxY = -Infinity;
      let baselineY = 0;
      let fontSizeSum = 0;
      let fontSizeCount = 0;
      let detectedSerif = false;
      let detectedBold = false;
      let detectedItalic = false;
      let lastMatchedSegIdx = 0;
      let matchedSegEndsAtEndOfSeg = true;

      for (const [segIdx, range] of segRanges) {
        lastMatchedSegIdx = Math.max(lastMatchedSegIdx, segIdx);
        const seg = lineSegs[segIdx];
        const fullStr = seg.str;
        if (range.maxLocal < fullStr.trimEnd().length - 1) {
          matchedSegEndsAtEndOfSeg = false;
        }

        const totalMeasure = measureTextWidth(fullStr, seg.fontHeight);

        let startRatio = range.minLocal / Math.max(fullStr.length, 1);
        let endRatio = (range.maxLocal + 1) / Math.max(fullStr.length, 1);

        if (totalMeasure > 0) {
          const prefixMeasure = measureTextWidth(fullStr.slice(0, range.minLocal), seg.fontHeight);
          const untilEndMeasure = measureTextWidth(
            fullStr.slice(0, range.maxLocal + 1),
            seg.fontHeight,
          );
          startRatio = Math.min(Math.max(prefixMeasure / totalMeasure, 0), 1);
          endRatio = Math.min(Math.max(untilEndMeasure / totalMeasure, startRatio), 1);
        }

        const subX1 = seg.vx1 + (seg.vx2 - seg.vx1) * startRatio;
        const subY1 = seg.vy1 + (seg.vy2 - seg.vy1) * startRatio;
        const subX2 = seg.vx1 + (seg.vx2 - seg.vx1) * endRatio;
        const subY2 = seg.vy1 + (seg.vy2 - seg.vy1) * endRatio;

        const ascent = seg.fontHeight * 0.92;
        const descent = seg.fontHeight * 0.26;
        const padX = Math.max(1.2, seg.fontHeight * 0.08);

        const left = Math.min(subX1, subX2) - padX;
        const right = Math.max(subX1, subX2) + padX;
        const top = Math.min(subY1, subY2) - ascent;
        const bottom = Math.max(subY1, subY2) + descent;

        boxMinX = Math.min(boxMinX, left);
        boxMinY = Math.min(boxMinY, top);
        boxMaxX = Math.max(boxMaxX, right);
        boxMaxY = Math.max(boxMaxY, bottom);

        baselineY = (subY1 + subY2) * 0.5;
        fontSizeSum += seg.fontHeight;
        fontSizeCount++;

        const fn = `${seg.fontName} ${seg.fontFamily}`.toLowerCase();
        if (fn.includes('serif') && !fn.includes('sans-serif')) detectedSerif = true;
        if (fn.includes('bold') || fn.includes('black') || fn.includes('heavy')) detectedBold = true;
        if (fn.includes('italic') || fn.includes('oblique')) detectedItalic = true;
      }

      if (Number.isFinite(boxMinX) && boxMaxX > boxMinX && boxMaxY > boxMinY) {
        const cleanX = Math.max(0, boxMinX);
        const cleanWidth = boxMaxX - cleanX;

        // Compute how much horizontal space exists to the right before next text item on this line
        let maxAvailableWidthPt = cleanWidth;
        if (matchedSegEndsAtEndOfSeg) {
          const nextSeg = lineSegs
            .slice(lastMatchedSegIdx + 1)
            .find((s) => s.str.trim().length > 0);
          if (nextSeg) {
            const nextStart = Math.min(nextSeg.vx1, nextSeg.vx2);
            maxAvailableWidthPt = Math.max(cleanWidth, nextStart - cleanX - 3);
          } else {
            maxAvailableWidthPt = Math.max(cleanWidth, viewport1.width - 36 - cleanX);
          }
        }

        results.push({
          id: createId('txt'),
          x: cleanX,
          y: Math.max(0, boxMinY),
          width: cleanWidth,
          height: boxMaxY - Math.max(0, boxMinY),
          label: pair.oldText,
          replacementText: pair.newText,
          kind: 'text',
          source: 'pdf-text',
          confidence: 0.99,
          status: 'confident',
          fontSizePt: fontSizeCount > 0 ? fontSizeSum / fontSizeCount : 11,
          baselineY,
          maxAvailableWidthPt,
          isSerif: detectedSerif,
          isBold: detectedBold,
          isItalic: detectedItalic,
        });
      }

      searchFrom = foundIdx + cleanQuery.length;
    }
  }

  return results;
}

export async function runOcrOnPage1(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  onProgress?: (progressPct: number, statusText: string) => void,
): Promise<OcrWordToken[]> {
  const ocrScale = 2.5;
  const page = await pdfDoc.getPage(1);
  const viewport = page.getViewport({ scale: ocrScale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);

  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Gagal membuat kanvas OCR.');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  onProgress?.(10, 'Merender halaman pertama untuk pemindaian OCR...');
  await page.render({ canvasContext: ctx, canvas, viewport }).promise;

  onProgress?.(22, 'Memuat mesin pengenalan teks OCR...');

  const logger = (m: { status: string; progress: number }) => {
    if (m.status === 'recognizing text') {
      const pct = Math.round(25 + m.progress * 70);
      onProgress?.(pct, 'Mengenali tulisan pada halaman pertama...');
    }
  };

  let worker;
  try {
    worker = await createWorker(['ind', 'eng'], undefined, { logger });
  } catch {
    worker = await createWorker('eng', undefined, { logger });
  }

  try {
    const result = await worker.recognize(canvas, undefined, { blocks: true });
    const tokens: OcrWordToken[] = [];

    const blocks = result.data.blocks ?? [];
    blocks.forEach((block, bIdx) => {
      block.paragraphs.forEach((para, pIdx) => {
        para.lines.forEach((line, lIdx) => {
          const lineKey = `${bIdx}_${pIdx}_${lIdx}`;
          const lineBaseY = line.baseline
            ? (line.baseline.y0 + line.baseline.y1) * 0.5 / ocrScale
            : (line.bbox.y0 + (line.bbox.y1 - line.bbox.y0) * 0.78) / ocrScale;

          line.words.forEach((word) => {
            const clean = word.text.trim();
            if (!clean) return;
            const pad = 1.5;
            const x = Math.max(0, word.bbox.x0 / ocrScale - pad);
            const y = Math.max(0, word.bbox.y0 / ocrScale - pad);
            const x2 = word.bbox.x1 / ocrScale + pad;
            const y2 = word.bbox.y1 / ocrScale + pad;

            tokens.push({
              text: clean,
              x,
              y,
              width: Math.max(1, x2 - x),
              height: Math.max(1, y2 - y),
              baselineY: lineBaseY,
              lineKey,
              confidence: word.confidence,
            });
          });
        });
      });
    });

    onProgress?.(100, 'Pemindaian OCR selesai.');
    return tokens;
  } finally {
    await worker.terminate();
  }
}

function normalizeForOcrMatch(input: string): string {
  return input.toLowerCase().replace(/\s+/g, ' ').trim();
}

function stripSoftPunctuation(input: string): string {
  return input
    .toLowerCase()
    .replace(/[.,:;'"`~!?()[\]{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function searchOcrTokensSinglePair(
  tokens: OcrWordToken[],
  pair: TextReplacementPair,
  pageWidthPt: number,
): NormalizedRect[] {
  if (tokens.length === 0) return [];
  const exactQ = normalizeForOcrMatch(pair.oldText);
  const relaxedQ = stripSoftPunctuation(pair.oldText);
  if (!exactQ) return [];

  const buildStream = (stripPunct: boolean) => {
    let text = '';
    const charToTokenIdx: number[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const raw = stripPunct
        ? stripSoftPunctuation(tokens[i].text)
        : normalizeForOcrMatch(tokens[i].text);
      if (!raw) continue;

      if (text.length > 0) {
        text += ' ';
        charToTokenIdx.push(-1);
      }

      for (let c = 0; c < raw.length; c++) {
        text += raw[c];
        charToTokenIdx.push(i);
      }
    }
    return { text, charToTokenIdx };
  };

  const collect = (
    stream: { text: string; charToTokenIdx: number[] },
    targetQuery: string,
    isRelaxed: boolean,
  ): NormalizedRect[] => {
    const foundRects: NormalizedRect[] = [];
    if (!targetQuery) return foundRects;

    let startAt = 0;
    while (startAt <= stream.text.length - targetQuery.length) {
      const idx = stream.text.indexOf(targetQuery, startAt);
      if (idx === -1) break;

      const tokenIndices = new Set<number>();
      for (let k = idx; k < idx + targetQuery.length; k++) {
        const tIdx = stream.charToTokenIdx[k];
        if (tIdx >= 0) tokenIndices.add(tIdx);
      }

      if (tokenIndices.size > 0) {
        const byLine = new Map<string, OcrWordToken[]>();
        for (const tIdx of Array.from(tokenIndices).sort((a, b) => a - b)) {
          const tok = tokens[tIdx];
          const list = byLine.get(tok.lineKey);
          if (list) list.push(tok);
          else byLine.set(tok.lineKey, [tok]);
        }

        for (const [lineKey, lineTokens] of byLine) {
          const minX = Math.min(...lineTokens.map((t) => t.x));
          const minY = Math.min(...lineTokens.map((t) => t.y));
          const maxX = Math.max(...lineTokens.map((t) => t.x + t.width));
          const maxY = Math.max(...lineTokens.map((t) => t.y + t.height));
          const width = maxX - minX;
          const height = maxY - minY;

          const avgBaseline =
            lineTokens.reduce((acc, t) => acc + t.baselineY, 0) / lineTokens.length;
          const avgConf =
            lineTokens.reduce((acc, t) => acc + t.confidence, 0) /
            Math.max(1, lineTokens.length) /
            100;

          // Check right-side room on the same OCR line
          const rightNeighbor = tokens
            .filter((t) => t.lineKey === lineKey && t.x > maxX + 1)
            .sort((a, b) => a.x - b.x)[0];
          const maxAvailableWidthPt = rightNeighbor
            ? Math.max(width, rightNeighbor.x - minX - 3)
            : Math.max(width, pageWidthPt - 36 - minX);

          const effectiveConf = isRelaxed ? avgConf * 0.9 : avgConf;
          const isConfident = effectiveConf >= 0.55;

          foundRects.push({
            id: createId('ocr'),
            x: minX,
            y: minY,
            width,
            height,
            label: pair.oldText,
            replacementText: pair.newText,
            kind: 'text',
            source: 'ocr-text',
            confidence: effectiveConf,
            status: isConfident ? 'confident' : 'uncertain',
            fontSizePt: Math.max(7, height * 0.72),
            baselineY: avgBaseline,
            maxAvailableWidthPt,
          });
        }
      }

      startAt = idx + targetQuery.length;
    }

    return foundRects;
  };

  const exactMatches = collect(buildStream(false), exactQ, false);
  if (exactMatches.length > 0) return exactMatches;

  if (relaxedQ && relaxedQ !== exactQ) {
    return collect(buildStream(true), relaxedQ, true);
  }
  return [];
}

/**
 * Searches Page 1 for every replacement pair (oldText -> newText).
 */
export async function findAllTextPairsOnPage1(
  context: LoadedPdfContext,
  pairs: TextReplacementPair[],
  cachedOcrTokens: OcrWordToken[] | null,
  onOcrTokensReady: (tokens: OcrWordToken[]) => void,
  onOcrProgress?: (progressPct: number, statusText: string) => void,
): Promise<TextReplaceReport> {
  const cleanPairs = pairs
    .map((p) => ({ ...p, oldText: p.oldText.trim(), newText: p.newText.trim() }))
    .filter((p) => p.oldText.length > 0);

  if (cleanPairs.length === 0) {
    return { matches: [], perPair: [], usedOcr: false };
  }

  const allMatches: NormalizedRect[] = [];
  const perPair: PairMatchStatus[] = [];
  const missingForOcr: TextReplacementPair[] = [];

  for (const p of cleanPairs) {
    if (context.meta.hasTextLayerOnPage1) {
      const vecMatches = await searchVectorTextSinglePair(context.pdfDoc, p);
      if (vecMatches.length > 0) {
        allMatches.push(...vecMatches);
        perPair.push({
          id: p.id,
          oldText: p.oldText,
          newText: p.newText,
          found: true,
          matchCount: vecMatches.length,
          uncertainCount: 0,
          source: 'pdf-text',
        });
        continue;
      }
    }
    missingForOcr.push(p);
  }

  let usedOcr = false;
  if (missingForOcr.length > 0) {
    usedOcr = true;
    let tokens = cachedOcrTokens;
    if (!tokens) {
      tokens = await runOcrOnPage1(context.pdfDoc, onOcrProgress);
      onOcrTokensReady(tokens);
    }

    for (const p of missingForOcr) {
      const ocrMatches = searchOcrTokensSinglePair(
        tokens,
        p,
        context.page1Viewport1.width,
      );
      if (ocrMatches.length > 0) {
        allMatches.push(...ocrMatches);
        perPair.push({
          id: p.id,
          oldText: p.oldText,
          newText: p.newText,
          found: true,
          matchCount: ocrMatches.filter((m) => m.status === 'confident').length,
          uncertainCount: ocrMatches.filter((m) => m.status === 'uncertain').length,
          source: 'ocr-text',
        });
      } else {
        perPair.push({
          id: p.id,
          oldText: p.oldText,
          newText: p.newText,
          found: false,
          matchCount: 0,
          uncertainCount: 0,
          source: 'none',
        });
      }
    }
  }

  return {
    matches: allMatches,
    perPair,
    usedOcr,
  };
}

/**
 * Samples both local background fill color AND original ink color + bold density
 * from the rendered Page 1 canvas so replacement text blends authentically.
 */
export async function enrichVisualStyles(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  rects: NormalizedRect[],
): Promise<NormalizedRect[]> {
  if (rects.length === 0) return rects;

  const page = await pdfDoc.getPage(1);
  const scale = 2.0;
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return rects;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;

  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const { data, width, height } = imgData;

  return rects.map((rect) => {
    const x0 = Math.max(0, Math.floor(rect.x * scale));
    const y0 = Math.max(0, Math.floor(rect.y * scale));
    const x1 = Math.min(width - 1, Math.ceil((rect.x + rect.width) * scale));
    const y1 = Math.min(height - 1, Math.ceil((rect.y + rect.height) * scale));

    // 1. Sample outer border background pixels
    let bgR = 0;
    let bgG = 0;
    let bgB = 0;
    let bgCount = 0;

    const sampleBg = (px: number, py: number) => {
      if (px < 0 || px >= width || py < 0 || py >= height) return;
      const idx = (py * width + px) * 4;
      const rv = data[idx];
      const gv = data[idx + 1];
      const bv = data[idx + 2];
      if (rv > 205 && gv > 205 && bv > 205) {
        bgR += rv;
        bgG += gv;
        bgB += bv;
        bgCount++;
      }
    };

    const margin = 3;
    for (let x = x0; x <= x1; x += 2) {
      sampleBg(x, y0 - margin);
      sampleBg(x, y1 + margin);
    }
    for (let y = y0; y <= y1; y += 2) {
      sampleBg(x0 - margin, y);
      sampleBg(x1 + margin, y);
    }

    let fillRgb: [number, number, number] = [1, 1, 1];
    if (bgCount >= 4) {
      const rAvg = bgR / bgCount / 255;
      const gAvg = bgG / bgCount / 255;
      const bAvg = bgB / bgCount / 255;
      fillRgb =
        rAvg > 0.96 && gAvg > 0.96 && bAvg > 0.96 ? [1, 1, 1] : [rAvg, gAvg, bAvg];
    }

    if (rect.kind !== 'text') {
      return { ...rect, fillRgb };
    }

    // 2. Sample darkest foreground ink pixels inside text box for authentic color & bold detection
    const inkPixels: Array<{ lum: number; r: number; g: number; b: number }> = [];
    let totalBoxSamples = 0;
    let darkPixelCount = 0;

    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const idx = (y * width + x) * 4;
        const rv = data[idx];
        const gv = data[idx + 1];
        const bv = data[idx + 2];
        const lum = 0.299 * rv + 0.587 * gv + 0.114 * bv;
        totalBoxSamples++;
        if (lum < 185) {
          darkPixelCount++;
          inkPixels.push({ lum, r: rv, g: gv, b: bv });
        }
      }
    }

    let textColorRgb: [number, number, number] = [0.08, 0.1, 0.14];
    if (inkPixels.length > 0) {
      inkPixels.sort((a, b) => a.lum - b.lum);
      // Take average of darkest 30% core glyph pixels (avoids anti-aliased gray edges)
      const coreCount = Math.max(1, Math.floor(inkPixels.length * 0.3));
      let tr = 0;
      let tg = 0;
      let tb = 0;
      for (let i = 0; i < coreCount; i++) {
        tr += inkPixels[i].r;
        tg += inkPixels[i].g;
        tb += inkPixels[i].b;
      }
      textColorRgb = [tr / coreCount / 255, tg / coreCount / 255, tb / coreCount / 255];
    }

    const inkDensity = darkPixelCount / Math.max(1, totalBoxSamples);
    const inferredBold = rect.isBold || inkDensity >= 0.22;

    return {
      ...rect,
      fillRgb,
      textColorRgb,
      isBold: inferredBold,
    };
  });
}

/**
 * Applies logo removal AND text replacement ONLY on Page 1 via pdf-lib.
 * Pages 2..N are preserved identical to the original PDF.
 */
export async function buildModifiedPdfBytes(
  originalBytes: Uint8Array,
  page1Viewport1: pdfjsLib.PageViewport,
  itemsToApply: NormalizedRect[],
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(originalBytes, {
    ignoreEncryption: true,
  });

  const pages = pdfDoc.getPages();
  if (pages.length === 0) {
    throw new Error('Dokumen PDF tidak memiliki halaman.');
  }

  const firstPage = pages[0];
  const fontCache = new Map<string, PDFFont>();

  const getFont = async (isSerif?: boolean, isBold?: boolean, isItalic?: boolean) => {
    const key = `${isSerif ? 'S' : 'H'}_${isBold ? 'B' : 'R'}_${isItalic ? 'I' : 'N'}`;
    const cached = fontCache.get(key);
    if (cached) return cached;

    let stdFont = StandardFonts.Helvetica;
    if (isSerif) {
      if (isBold && isItalic) stdFont = StandardFonts.TimesRomanBoldItalic;
      else if (isBold) stdFont = StandardFonts.TimesRomanBold;
      else if (isItalic) stdFont = StandardFonts.TimesRomanItalic;
      else stdFont = StandardFonts.TimesRoman;
    } else {
      if (isBold && isItalic) stdFont = StandardFonts.HelveticaBoldOblique;
      else if (isBold) stdFont = StandardFonts.HelveticaBold;
      else if (isItalic) stdFont = StandardFonts.HelveticaOblique;
      else stdFont = StandardFonts.Helvetica;
    }

    const embedded = await pdfDoc.embedFont(stdFont);
    fontCache.set(key, embedded);
    return embedded;
  };

  for (const rect of itemsToApply) {
    if (rect.width <= 0 || rect.height <= 0) continue;

    // 1. Cover old area (logo or old text) cleanly with local background color
    const [pdfX1, pdfY1] = page1Viewport1.convertToPdfPoint(rect.x, rect.y);
    const [pdfX2, pdfY2] = page1Viewport1.convertToPdfPoint(
      rect.x + rect.width,
      rect.y + rect.height,
    );

    const eraseX = Math.min(pdfX1, pdfX2);
    const eraseY = Math.min(pdfY1, pdfY2);
    const eraseW = Math.abs(pdfX2 - pdfX1);
    const eraseH = Math.abs(pdfY2 - pdfY1);
    const [br, bg, bb] = rect.fillRgb ?? [1, 1, 1];

    firstPage.drawRectangle({
      x: eraseX,
      y: eraseY,
      width: eraseW,
      height: eraseH,
      color: rgb(br, bg, bb),
      opacity: 1,
      borderWidth: 0,
    });

    // 2. If this is a text replacement with non-empty replacementText, draw new text cleanly
    if (rect.kind === 'text' && rect.replacementText && rect.replacementText.trim().length > 0) {
      const cleanNewText = sanitizeForStandardFont(rect.replacementText);
      const font = await getFont(rect.isSerif, rect.isBold, rect.isItalic);

      const baseSize = Math.max(6, rect.fontSizePt ?? rect.height * 0.72);
      const maxWidth = Math.max(rect.width, rect.maxAvailableWidthPt ?? rect.width);

      let finalSize = baseSize;
      const measuredW = font.widthOfTextAtSize(cleanNewText, baseSize);
      if (measuredW > maxWidth && measuredW > 0) {
        finalSize = Math.max(5.5, baseSize * (maxWidth / measuredW));
      }

      const baselineY = rect.baselineY ?? rect.y + rect.height * 0.78;
      // Add slight left inset matching padX applied when creating the erase box
      const textStartX = rect.x + Math.max(1, baseSize * 0.06);
      const [tx, ty] = page1Viewport1.convertToPdfPoint(textStartX, baselineY);
      const [rx, ry] = page1Viewport1.convertToPdfPoint(textStartX + 100, baselineY);
      const angleDeg = (Math.atan2(ry - ty, rx - tx) * 180) / Math.PI;

      const [tr, tg, tb] = rect.textColorRgb ?? [0.08, 0.1, 0.14];

      firstPage.drawText(cleanNewText, {
        x: tx,
        y: ty,
        size: finalSize,
        font,
        color: rgb(tr, tg, tb),
        rotate: degrees(angleDeg),
      });
    }
  }

  return pdfDoc.save();
}

/**
 * Generates a realistic 2-page sample PDF with emblem logo + "SDN Tanjungrejo 2"
 * plus other preserved graphics/tables and Page 2 that must remain untouched.
 */
export async function createSamplePdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const fontBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fontRegular = await doc.embedFont(StandardFonts.Helvetica);

  const p1 = doc.addPage([595.28, 841.89]);
  const { height: h1, width: w1 } = p1.getSize();

  // Target logo on top-left
  p1.drawCircle({
    x: 82,
    y: h1 - 80,
    size: 28,
    color: rgb(0.11, 0.35, 0.72),
  });
  p1.drawCircle({
    x: 82,
    y: h1 - 80,
    size: 20,
    color: rgb(0.95, 0.75, 0.15),
  });
  p1.drawText('LOGO', {
    x: 69,
    y: h1 - 84,
    size: 9,
    font: fontBold,
    color: rgb(0.08, 0.2, 0.45),
  });

  // Letterhead text
  p1.drawText('PEMERINTAH KABUPATEN MALANG', {
    x: 135,
    y: h1 - 58,
    size: 13,
    font: fontBold,
    color: rgb(0.1, 0.12, 0.18),
  });
  p1.drawText('DINAS PENDIDIKAN', {
    x: 135,
    y: h1 - 75,
    size: 12,
    font: fontBold,
    color: rgb(0.1, 0.12, 0.18),
  });
  p1.drawText('SDN Tanjungrejo 2', {
    x: 135,
    y: h1 - 94,
    size: 15,
    font: fontBold,
    color: rgb(0.08, 0.28, 0.62),
  });
  p1.drawText('Jl. Raya Tanjungrejo No. 45, Kec. Sukun, Kota Malang', {
    x: 135,
    y: h1 - 110,
    size: 9.5,
    font: fontRegular,
    color: rgb(0.32, 0.36, 0.44),
  });

  p1.drawLine({
    start: { x: 52, y: h1 - 126 },
    end: { x: w1 - 52, y: h1 - 126 },
    thickness: 1.5,
    color: rgb(0.12, 0.18, 0.28),
  });

  p1.drawText('SURAT KETERANGAN RESMI', {
    x: 196,
    y: h1 - 165,
    size: 13,
    font: fontBold,
    color: rgb(0.08, 0.1, 0.15),
  });
  p1.drawText('Nomor: 421.2 / 108 / 35.73.301 / 2026', {
    x: 188,
    y: h1 - 183,
    size: 10,
    font: fontRegular,
    color: rgb(0.25, 0.28, 0.35),
  });

  const bodyLines = [
    'Yang bertanda tangan di bawah ini, Kepala Sekolah SDN Tanjungrejo 2',
    'menyatakan bahwa dokumen ini berisi logo instansi di bagian kiri atas',
    'serta tanda pengesahan resmi di bagian kanan bawah yang harus tetap aman.',
    '',
    'Aplikasi NGRESIKI OTOMATIS hanya akan menghapus logo yang sesuai',
    'referensi dan mengganti tulisan lama menjadi tulisan pengganti.',
  ];

  bodyLines.forEach((line, idx) => {
    p1.drawText(line, {
      x: 56,
      y: h1 - 225 - idx * 20,
      size: 11,
      font: fontRegular,
      color: rgb(0.15, 0.18, 0.24),
    });
  });

  const tableTop = h1 - 380;
  p1.drawRectangle({
    x: 56,
    y: tableTop - 26,
    width: w1 - 112,
    height: 26,
    color: rgb(0.92, 0.95, 0.99),
    borderColor: rgb(0.75, 0.82, 0.9),
    borderWidth: 1,
  });
  p1.drawText('No', { x: 68, y: tableTop - 17, size: 10, font: fontBold, color: rgb(0.1, 0.15, 0.25) });
  p1.drawText('Bagian Dokumen', { x: 115, y: tableTop - 17, size: 10, font: fontBold, color: rgb(0.1, 0.15, 0.25) });
  p1.drawText('Keterangan', { x: 350, y: tableTop - 17, size: 10, font: fontBold, color: rgb(0.1, 0.15, 0.25) });

  const rows = [
    ['1', 'Logo Referensi (Kiri Atas)', 'Dideteksi otomatis & dihapus'],
    ['2', 'Tulisan Target (Halaman 1)', 'Diganti tulisan baru secara rapi'],
    ['3', 'Stempel Pengesahan (Kanan Bawah)', 'Tetap dipertahankan utuh'],
  ];

  rows.forEach((row, rIdx) => {
    const ry = tableTop - 26 - (rIdx + 1) * 26;
    p1.drawRectangle({
      x: 56,
      y: ry,
      width: w1 - 112,
      height: 26,
      borderColor: rgb(0.82, 0.86, 0.92),
      borderWidth: 1,
    });
    p1.drawText(row[0], { x: 68, y: ry + 9, size: 10, font: fontRegular, color: rgb(0.2, 0.24, 0.3) });
    p1.drawText(row[1], { x: 115, y: ry + 9, size: 10, font: fontRegular, color: rgb(0.2, 0.24, 0.3) });
    p1.drawText(row[2], { x: 350, y: ry + 9, size: 10, font: fontRegular, color: rgb(0.2, 0.24, 0.3) });
  });

  // Preserved graphic on bottom-right
  p1.drawRectangle({
    x: 380,
    y: 120,
    width: 140,
    height: 58,
    color: rgb(0.95, 0.98, 0.96),
    borderColor: rgb(0.12, 0.55, 0.35),
    borderWidth: 1.5,
  });
  p1.drawText('STEMPEL RESMI', {
    x: 405,
    y: 155,
    size: 10,
    font: fontBold,
    color: rgb(0.1, 0.45, 0.28),
  });
  p1.drawText('Dokumen Terverifikasi', {
    x: 398,
    y: 136,
    size: 9,
    font: fontRegular,
    color: rgb(0.14, 0.42, 0.28),
  });

  // Page 2: Must remain completely identical
  const p2 = doc.addPage([595.28, 841.89]);
  const { height: h2 } = p2.getSize();

  p2.drawCircle({
    x: 82,
    y: h2 - 80,
    size: 26,
    color: rgb(0.11, 0.35, 0.72),
  });
  p2.drawCircle({
    x: 82,
    y: h2 - 80,
    size: 18,
    color: rgb(0.95, 0.75, 0.15),
  });
  p2.drawText('SDN Tanjungrejo 2 - Lampiran Halaman Kedua', {
    x: 122,
    y: h2 - 84,
    size: 14,
    font: fontBold,
    color: rgb(0.08, 0.28, 0.62),
  });
  p2.drawText('Halaman kedua ini sengaja memuat logo dan tulisan SDN Tanjungrejo 2', {
    x: 56,
    y: h2 - 145,
    size: 11,
    font: fontRegular,
    color: rgb(0.15, 0.18, 0.24),
  });
  p2.drawText('untuk membuktikan halaman kedua dan seterusnya tidak mengalami perubahan.', {
    x: 56,
    y: h2 - 165,
    size: 11,
    font: fontRegular,
    color: rgb(0.15, 0.18, 0.24),
  });

  return doc.save();
}
