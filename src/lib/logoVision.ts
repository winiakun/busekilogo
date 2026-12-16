import type * as pdfjsLib from 'pdfjs-dist';

export interface LogoDetectionCandidate {
  x: number; // Viewport scale = 1
  y: number; // Viewport scale = 1
  width: number; // Viewport scale = 1
  height: number; // Viewport scale = 1
  confidence: number; // 0..1
  status: 'confident' | 'uncertain';
}

export interface LogoDetectionResult {
  matches: LogoDetectionCandidate[];
  bestScore: number;
  message: string;
}

interface ProcessedImageData {
  width: number;
  height: number;
  gray: Float32Array;
  edge: Float32Array;
  r: Uint8ClampedArray;
  g: Uint8ClampedArray;
  b: Uint8ClampedArray;
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Gagal memuat gambar logo referensi.'));
    img.src = src;
  });
}

/**
 * Loads the uploaded reference logo, composites alpha onto pure white,
 * and tightly trims outer white/transparent margins.
 */
async function prepareReferenceCanvas(file: File): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(url);
    const rawCanvas = document.createElement('canvas');
    rawCanvas.width = img.naturalWidth || img.width;
    rawCanvas.height = img.naturalHeight || img.height;
    const rawCtx = rawCanvas.getContext('2d');
    if (!rawCtx) throw new Error('Kanvas logo tidak tersedia.');

    rawCtx.fillStyle = '#ffffff';
    rawCtx.fillRect(0, 0, rawCanvas.width, rawCanvas.height);
    rawCtx.drawImage(img, 0, 0);

    const imgData = rawCtx.getImageData(0, 0, rawCanvas.width, rawCanvas.height);
    const { data, width, height } = imgData;

    // Find tight non-white bounding box
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        // Non-white threshold
        if (r < 245 || g < 245 || b < 245) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    if (maxX < minX || maxY < minY) {
      // Entire image is white/blank
      return rawCanvas;
    }

    const trimW = Math.max(4, maxX - minX + 1);
    const trimH = Math.max(4, maxY - minY + 1);

    const trimmed = document.createElement('canvas');
    trimmed.width = trimW;
    trimmed.height = trimH;
    const tCtx = trimmed.getContext('2d');
    if (!tCtx) return rawCanvas;

    tCtx.fillStyle = '#ffffff';
    tCtx.fillRect(0, 0, trimW, trimH);
    tCtx.drawImage(rawCanvas, minX, minY, trimW, trimH, 0, 0, trimW, trimH);
    return trimmed;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function extractProcessedData(canvas: HTMLCanvasElement): ProcessedImageData {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Gagal membaca data piksel kanvas.');
  const { width, height } = canvas;
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const total = width * height;

  const gray = new Float32Array(total);
  const edge = new Float32Array(total);
  const r = new Uint8ClampedArray(total);
  const g = new Uint8ClampedArray(total);
  const b = new Uint8ClampedArray(total);

  for (let i = 0; i < total; i++) {
    const p = i * 4;
    const rv = rgba[p];
    const gv = rgba[p + 1];
    const bv = rgba[p + 2];
    r[i] = rv;
    g[i] = gv;
    b[i] = bv;
    gray[i] = 0.299 * rv + 0.587 * gv + 0.114 * bv;
  }

  // Sobel edge magnitude
  for (let y = 1; y < height - 1; y++) {
    const rowOffset = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = rowOffset + x;
      const gx =
        -gray[idx - width - 1] +
        gray[idx - width + 1] -
        2 * gray[idx - 1] +
        2 * gray[idx + 1] -
        gray[idx + width - 1] +
        gray[idx + width + 1];
      const gy =
        -gray[idx - width - 1] -
        2 * gray[idx - width] -
        gray[idx - width + 1] +
        gray[idx + width - 1] +
        2 * gray[idx + width] +
        gray[idx + width + 1];
      edge[idx] = Math.min(255, Math.hypot(gx, gy) * 0.25);
    }
  }

  return { width, height, gray, edge, r, g, b };
}

function resizeCanvas(src: HTMLCanvasElement, targetW: number, targetH: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = Math.max(4, Math.round(targetW));
  c.height = Math.max(4, Math.round(targetH));
  const ctx = c.getContext('2d');
  if (ctx) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(src, 0, 0, c.width, c.height);
  }
  return c;
}

/**
 * Compute ZNCC (Zero-Mean Normalized Cross-Correlation) + RGB color distance
 * on a uniform sample grid inside a window on `scene`.
 */
function scoreWindow(
  scene: ProcessedImageData,
  tmpl: ProcessedImageData,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  gridSize = 14,
): { totalScore: number; znccGray: number; znccEdge: number; colorSim: number } {
  const n = gridSize * gridSize;

  let sumSG = 0;
  let sumTG = 0;
  let sumSE = 0;
  let sumTE = 0;

  const sGray = new Float32Array(n);
  const tGray = new Float32Array(n);
  const sEdge = new Float32Array(n);
  const tEdge = new Float32Array(n);

  let colorDiffSum = 0;
  let k = 0;

  for (let gy = 0; gy < gridSize; gy++) {
    const fy = (gy + 0.5) / gridSize;
    const pyS = Math.min(scene.height - 1, Math.max(0, Math.floor(sy + fy * sh)));
    const pyT = Math.min(tmpl.height - 1, Math.max(0, Math.floor(fy * tmpl.height)));

    for (let gx = 0; gx < gridSize; gx++) {
      const fx = (gx + 0.5) / gridSize;
      const pxS = Math.min(scene.width - 1, Math.max(0, Math.floor(sx + fx * sw)));
      const pxT = Math.min(tmpl.width - 1, Math.max(0, Math.floor(fx * tmpl.width)));

      const sIdx = pyS * scene.width + pxS;
      const tIdx = pyT * tmpl.width + pxT;

      const sg = scene.gray[sIdx];
      const tg = tmpl.gray[tIdx];
      const se = scene.edge[sIdx];
      const te = tmpl.edge[tIdx];

      sGray[k] = sg;
      tGray[k] = tg;
      sEdge[k] = se;
      tEdge[k] = te;

      sumSG += sg;
      sumTG += tg;
      sumSE += se;
      sumTE += te;

      const dr = scene.r[sIdx] - tmpl.r[tIdx];
      const dg = scene.g[sIdx] - tmpl.g[tIdx];
      const db = scene.b[sIdx] - tmpl.b[tIdx];
      colorDiffSum += Math.sqrt(dr * dr + dg * dg + db * db) / 441.67;

      k++;
    }
  }

  const meanSG = sumSG / n;
  const meanTG = sumTG / n;
  const meanSE = sumSE / n;
  const meanTE = sumTE / n;

  let numG = 0;
  let denSG = 0;
  let denTG = 0;
  let numE = 0;
  let denSE = 0;
  let denTE = 0;

  for (let i = 0; i < n; i++) {
    const dsg = sGray[i] - meanSG;
    const dtg = tGray[i] - meanTG;
    numG += dsg * dtg;
    denSG += dsg * dsg;
    denTG += dtg * dtg;

    const dse = sEdge[i] - meanSE;
    const dte = tEdge[i] - meanTE;
    numE += dse * dte;
    denSE += dse * dse;
    denTE += dte * dte;
  }

  const denomG = Math.sqrt(denSG * denTG);
  const denomE = Math.sqrt(denSE * denTE);

  const znccGray = denomG > 1e-3 ? Math.max(0, numG / denomG) : 0;
  const znccEdge = denomE > 1e-3 ? Math.max(0, numE / denomE) : 0;
  const colorSim = Math.max(0, 1 - (colorDiffSum / n) * 1.45);

  const totalScore = 0.52 * znccGray + 0.24 * znccEdge + 0.24 * colorSim;
  return { totalScore, znccGray, znccEdge, colorSim };
}

function buildInkIntegral(data: ProcessedImageData): Int32Array {
  const { width, height, gray } = data;
  const integral = new Int32Array((width + 1) * (height + 1));
  const stride = width + 1;

  for (let y = 1; y <= height; y++) {
    let rowSum = 0;
    const srcRow = (y - 1) * width;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;

    for (let x = 1; x <= width; x++) {
      const ink = gray[srcRow + x - 1] < 242 ? 1 : 0;
      rowSum += ink;
      integral[dstRow + x] = integral[prevRow + x] + rowSum;
    }
  }
  return integral;
}

function queryIntegral(
  integral: Int32Array,
  stride: number,
  x: number,
  y: number,
  w: number,
  h: number,
): number {
  const x1 = Math.max(0, Math.floor(x));
  const y1 = Math.max(0, Math.floor(y));
  const x2 = Math.min(stride - 1, Math.floor(x + w));
  const y2 = Math.floor(y + h);
  if (x2 <= x1 || y2 <= y1) return 0;

  return (
    integral[y2 * stride + x2] -
    integral[y1 * stride + x2] -
    integral[y2 * stride + x1] +
    integral[y1 * stride + x1]
  );
}

function computeIoU(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return 0;
  const inter = (x2 - x1) * (y2 - y1);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Multi-scale Computer Vision detector that finds the uploaded reference logo
 * on Page 1 of the PDF despite differences in resolution, scale, or slight quality variations.
 */
export async function detectReferenceLogoOnPage1(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  referenceLogoFile: File,
): Promise<LogoDetectionResult> {
  const refCanvasTrimmed = await prepareReferenceCanvas(referenceLogoFile);
  const refAspect = refCanvasTrimmed.width / Math.max(1, refCanvasTrimmed.height);

  // Render Page 1 at coarse resolution for multi-scale scanning and high resolution for refinement
  const page = await pdfDoc.getPage(1);
  const vp1 = page.getViewport({ scale: 1 });

  const coarseScale = Math.min(0.7, 420 / vp1.width);
  const coarseVp = page.getViewport({ scale: coarseScale });
  const coarseCanvas = document.createElement('canvas');
  coarseCanvas.width = Math.max(40, Math.floor(coarseVp.width));
  coarseCanvas.height = Math.max(40, Math.floor(coarseVp.height));
  const coarseCtx = coarseCanvas.getContext('2d');
  if (!coarseCtx) throw new Error('Gagal merender kanvas deteksi logo.');
  coarseCtx.fillStyle = '#ffffff';
  coarseCtx.fillRect(0, 0, coarseCanvas.width, coarseCanvas.height);
  await page.render({ canvasContext: coarseCtx, canvas: coarseCanvas, viewport: coarseVp }).promise;

  const coarseData = extractProcessedData(coarseCanvas);
  const inkIntegral = buildInkIntegral(coarseData);
  const integralStride = coarseData.width + 1;

  // Estimate reference logo ink density
  const refSmall = resizeCanvas(refCanvasTrimmed, 32, Math.max(8, Math.round(32 / refAspect)));
  const refSmallData = extractProcessedData(refSmall);
  let refInkCount = 0;
  for (let i = 0; i < refSmallData.gray.length; i++) {
    if (refSmallData.gray[i] < 242) refInkCount++;
  }
  const refInkRatio = refInkCount / Math.max(1, refSmallData.gray.length);

  // Multi-scale search from 4% to 46% of page width
  const minW = Math.max(14, Math.round(coarseData.width * 0.04));
  const maxW = Math.min(coarseData.width * 0.48, Math.round(coarseData.width * 0.46));

  interface RawCandidate {
    x: number;
    y: number;
    width: number;
    height: number;
    score: number;
  }

  const rawCandidates: RawCandidate[] = [];

  for (let tW = minW; tW <= maxW; tW = Math.round(tW * 1.11) + 1) {
    const tH = Math.round(tW / refAspect);
    if (tH < 10 || tH >= coarseData.height * 0.6) continue;

    const tmplCanvas = resizeCanvas(refCanvasTrimmed, tW, tH);
    const tmplData = extractProcessedData(tmplCanvas);
    const step = Math.max(2, Math.round(Math.min(tW, tH) / 10));

    for (let y = 0; y <= coarseData.height - tH; y += step) {
      for (let x = 0; x <= coarseData.width - tW; x += step) {
        // Fast O(1) ink density pre-filter
        const inkPixels = queryIntegral(inkIntegral, integralStride, x, y, tW, tH);
        const winInkRatio = inkPixels / (tW * tH);
        if (winInkRatio < Math.max(0.03, refInkRatio * 0.35)) continue;
        if (winInkRatio > Math.min(1, refInkRatio * 2.2 + 0.18)) continue;

        const { totalScore } = scoreWindow(coarseData, tmplData, x, y, tW, tH, 12);
        if (totalScore >= 0.44) {
          rawCandidates.push({
            x: x / coarseScale,
            y: y / coarseScale,
            width: tW / coarseScale,
            height: tH / coarseScale,
            score: totalScore,
          });
        }
      }
    }
  }

  if (rawCandidates.length === 0) {
    return {
      matches: [],
      bestScore: 0,
      message:
        'Logo referensi tidak ditemukan pada halaman pertama PDF. Pastikan gambar logo sesuai dan terlihat jelas.',
    };
  }

  // Non-Maximum Suppression on coarse candidates
  rawCandidates.sort((a, b) => b.score - a.score);
  const topClusters: RawCandidate[] = [];
  for (const cand of rawCandidates) {
    if (topClusters.every((kept) => computeIoU(kept, cand) < 0.25)) {
      topClusters.push(cand);
      if (topClusters.length >= 6) break;
    }
  }

  // Stage 2: High-resolution local refinement at scale = 1.8
  const fineScale = Math.min(2.0, 1100 / vp1.width);
  const fineVp = page.getViewport({ scale: fineScale });
  const fineCanvas = document.createElement('canvas');
  fineCanvas.width = Math.floor(fineVp.width);
  fineCanvas.height = Math.floor(fineVp.height);
  const fineCtx = fineCanvas.getContext('2d');
  if (!fineCtx) throw new Error('Gagal merender kanvas resolusi tinggi.');
  fineCtx.fillStyle = '#ffffff';
  fineCtx.fillRect(0, 0, fineCanvas.width, fineCanvas.height);
  await page.render({ canvasContext: fineCtx, canvas: fineCanvas, viewport: fineVp }).promise;

  const fineData = extractProcessedData(fineCanvas);
  const refinedMatches: LogoDetectionCandidate[] = [];

  for (const cluster of topClusters) {
    let bestX = cluster.x * fineScale;
    let bestY = cluster.y * fineScale;
    let bestW = cluster.width * fineScale;
    let bestH = cluster.height * fineScale;
    let bestScore = 0;

    // Fine scale & offset refinement
    for (const sMult of [0.92, 0.96, 1.0, 1.04, 1.08]) {
      const tw = Math.max(12, Math.round(cluster.width * fineScale * sMult));
      const th = Math.max(12, Math.round(tw / refAspect));
      if (tw >= fineData.width || th >= fineData.height) continue;

      const tmplFine = extractProcessedData(resizeCanvas(refCanvasTrimmed, tw, th));

      const baseX = Math.round(cluster.x * fineScale + (cluster.width * fineScale - tw) / 2);
      const baseY = Math.round(cluster.y * fineScale + (cluster.height * fineScale - th) / 2);

      for (let dy = -8; dy <= 8; dy += 2) {
        for (let dx = -8; dx <= 8; dx += 2) {
          const cx = Math.min(fineData.width - tw, Math.max(0, baseX + dx));
          const cy = Math.min(fineData.height - th, Math.max(0, baseY + dy));
          const res = scoreWindow(fineData, tmplFine, cx, cy, tw, th, 18);
          if (res.totalScore > bestScore) {
            bestScore = res.totalScore;
            bestX = cx;
            bestY = cy;
            bestW = tw;
            bestH = th;
          }
        }
      }
    }

    if (bestScore >= 0.48) {
      const pad = 2; // subtle padding in scale=1 pt to ensure clean edge removal
      const finalBox: LogoDetectionCandidate = {
        x: Math.max(0, bestX / fineScale - pad),
        y: Math.max(0, bestY / fineScale - pad),
        width: Math.min(vp1.width, bestW / fineScale + pad * 2),
        height: Math.min(vp1.height, bestH / fineScale + pad * 2),
        confidence: bestScore,
        status: bestScore >= 0.64 ? 'confident' : 'uncertain',
      };

      if (refinedMatches.every((m) => computeIoU(m, finalBox) < 0.25)) {
        refinedMatches.push(finalBox);
      }
    }
  }

  refinedMatches.sort((a, b) => b.confidence - a.confidence);
  const topScore = refinedMatches[0]?.confidence ?? 0;

  // Keep only strong matches relative to top match so false positives aren't erased
  const filtered = refinedMatches.filter(
    (m, idx) => idx === 0 || (m.confidence >= 0.66 && m.confidence >= topScore - 0.08),
  );

  const confidentCount = filtered.filter((m) => m.status === 'confident').length;
  const uncertainCount = filtered.filter((m) => m.status === 'uncertain').length;

  if (confidentCount > 0) {
    return {
      matches: filtered,
      bestScore: topScore,
      message: `Logo referensi berhasil ditemukan (${confidentCount} area, akurasi ${Math.round(topScore * 100)}%) dan dihapus dari halaman pertama.`,
    };
  }

  if (uncertainCount > 0) {
    return {
      matches: filtered,
      bestScore: topScore,
      message: `Sistem menemukan kandidat area logo dengan tingkat keyakinan sedang (${Math.round(topScore * 100)}%). Demi keamanan, logo belum dihapus otomatis — silakan periksa pratinjau.`,
    };
  }

  return {
    matches: [],
    bestScore: topScore,
    message:
      'Logo referensi tidak ditemukan pada halaman pertama PDF. Gambar lain di halaman tetap dipertahankan.',
  };
}

/**
 * Generates a PNG File of the sample school emblem (at a different resolution/padding)
 * so users can test multi-scale reference logo matching immediately.
 */
export async function createSampleReferenceLogoFile(): Promise<File> {
  const canvas = document.createElement('canvas');
  canvas.width = 180;
  canvas.height = 180;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas tidak tersedia');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 180, 180);

  // Outer blue circle
  ctx.beginPath();
  ctx.arc(90, 90, 68, 0, Math.PI * 2);
  ctx.fillStyle = 'rgb(28, 89, 184)';
  ctx.fill();

  // Inner gold circle
  ctx.beginPath();
  ctx.arc(90, 90, 48, 0, Math.PI * 2);
  ctx.fillStyle = 'rgb(242, 191, 38)';
  ctx.fill();

  // "LOGO" text inside
  ctx.fillStyle = 'rgb(20, 51, 115)';
  ctx.font = 'bold 22px Helvetica, Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('LOGO', 90, 92);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Gagal membuat contoh logo'))), 'image/png');
  });

  return new File([blob], 'logo_sekolah_referensi.png', { type: 'image/png' });
}
