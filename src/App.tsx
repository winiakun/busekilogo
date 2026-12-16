import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Download,
  FileText,
  FileUp,
  ImagePlus,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import {
  buildModifiedPdfBytes,
  createSamplePdfBytes,
  enrichVisualStyles,
  findAllTextPairsOnPage1,
  formatFileSize,
  loadPdfFromBytes,
  type LoadedPdfContext,
} from './lib/pdfEngine';
import {
  createSampleReferenceLogoFile,
  detectReferenceLogoOnPage1,
} from './lib/logoVision';
import type {
  NormalizedRect,
  OcrWordToken,
  PairMatchStatus,
  ProcessReport,
  TextReplacementPair,
} from './types/pdf';
import { PdfPageStage, type PreviewTab } from './components/PdfPageStage';

export default function App() {
  const logoInputRef = useRef<HTMLInputElement>(null);
  const pdfInputRef = useRef<HTMLInputElement>(null);

  // 1. Upload Logo Referensi
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [logoPreviewUrl, setLogoPreviewUrl] = useState<string | null>(null);
  const [isDraggingLogo, setIsDraggingLogo] = useState<boolean>(false);

  // 2 & 3. Input Tulisan Lama & Tulisan Pengganti
  const [oldTextInput, setOldTextInput] = useState<string>('');
  const [newTextInput, setNewTextInput] = useState<string>('');
  const [replacementPairs, setReplacementPairs] = useState<TextReplacementPair[]>([]);

  // 4. Upload PDF (tidak diubah sebelum Proses NGRESIKI dijalankan)
  const [pdfContext, setPdfContext] = useState<LoadedPdfContext | null>(null);
  const [isDraggingPdf, setIsDraggingPdf] = useState<boolean>(false);
  const [isLoadingPdf, setIsLoadingPdf] = useState<boolean>(false);
  const [cachedOcrTokens, setCachedOcrTokens] = useState<OcrWordToken[] | null>(null);

  // 5 & 6. Proses NGRESIKI & Pratinjau Hasil
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [processStageText, setProcessStageText] = useState<string>('');
  const [ocrProgress, setOcrProgress] = useState<{ pct: number; status: string } | null>(null);

  const [detectedItems, setDetectedItems] = useState<NormalizedRect[]>([]);
  const [editedPdfBytes, setEditedPdfBytes] = useState<Uint8Array | null>(null);
  const [editedPdfDoc, setEditedPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [processReport, setProcessReport] = useState<ProcessReport | null>(null);

  const [currentPage, setCurrentPage] = useState<number>(1);
  const [activeTab, setActiveTab] = useState<PreviewTab>('original');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (logoPreviewUrl) URL.revokeObjectURL(logoPreviewUrl);
    };
  }, [logoPreviewUrl]);

  useEffect(() => {
    return () => {
      pdfContext?.pdfDoc.cleanup().catch(() => {});
    };
  }, [pdfContext]);

  useEffect(() => {
    return () => {
      editedPdfDoc?.cleanup().catch(() => {});
    };
  }, [editedPdfDoc]);

  const clearProcessedOutput = () => {
    setEditedPdfBytes(null);
    setEditedPdfDoc(null);
    setDetectedItems([]);
    setProcessReport(null);
    setCurrentPage(1);
    setActiveTab('original');
  };

  // Step 1 Handlers
  const handleSelectLogoFile = (file: File | undefined) => {
    if (!file) return;
    const validTypes = ['image/png', 'image/jpeg', 'image/jpg'];
    const validExt = /\.(png|jpe?g)$/i.test(file.name);
    if (!validTypes.includes(file.type) && !validExt) {
      setErrorMessage('Format logo referensi harus PNG, JPG, atau JPEG.');
      return;
    }
    setErrorMessage(null);
    if (logoPreviewUrl) URL.revokeObjectURL(logoPreviewUrl);
    setLogoFile(file);
    setLogoPreviewUrl(URL.createObjectURL(file));
    clearProcessedOutput();
  };

  const handleRemoveLogo = () => {
    if (logoPreviewUrl) URL.revokeObjectURL(logoPreviewUrl);
    setLogoFile(null);
    setLogoPreviewUrl(null);
    clearProcessedOutput();
  };

  // Step 2 & 3 Handlers
  const handleAddReplacementPair = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const oldClean = oldTextInput.trim();
    const newClean = newTextInput.trim();
    if (!oldClean) {
      setErrorMessage('Masukkan Tulisan Lama yang ingin diganti terlebih dahulu.');
      return;
    }
    setErrorMessage(null);

    setReplacementPairs((prev) => {
      const existingIdx = prev.findIndex(
        (p) => p.oldText.toLowerCase() === oldClean.toLowerCase(),
      );
      if (existingIdx >= 0) {
        const updated = [...prev];
        updated[existingIdx] = { ...updated[existingIdx], newText: newClean };
        return updated;
      }
      return [
        ...prev,
        {
          id: `pair_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          oldText: oldClean,
          newText: newClean,
        },
      ];
    });

    setOldTextInput('');
    setNewTextInput('');
    clearProcessedOutput();
  };

  const handleRemovePair = (id: string) => {
    setReplacementPairs((prev) => prev.filter((p) => p.id !== id));
    clearProcessedOutput();
  };

  // Step 4 Handlers
  const loadPdfBytesIntoState = async (bytes: Uint8Array, name: string, size: number) => {
    setErrorMessage(null);
    setIsLoadingPdf(true);
    try {
      const ctx = await loadPdfFromBytes(bytes, name, size);
      setPdfContext(ctx);
      setCachedOcrTokens(null);
      clearProcessedOutput();
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Gagal membaca file PDF. Pastikan file tidak rusak atau terproteksi kata sandi.',
      );
    } finally {
      setIsLoadingPdf(false);
    }
  };

  const handleSelectPdfFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      setErrorMessage('File dokumen harus berformat PDF (.pdf).');
      return;
    }
    const buf = await file.arrayBuffer();
    await loadPdfBytesIntoState(new Uint8Array(buf), file.name, file.size);
  };

  const handleLoadTestKit = async () => {
    setErrorMessage(null);
    setIsLoadingPdf(true);
    try {
      const [sampleLogo, samplePdfBytes] = await Promise.all([
        createSampleReferenceLogoFile(),
        createSamplePdfBytes(),
      ]);

      handleSelectLogoFile(sampleLogo);
      setReplacementPairs([
        {
          id: 'pair_sample_1',
          oldText: 'SDN Tanjungrejo 2',
          newText: 'SDN Tanjungrejo 5',
        },
      ]);
      setOldTextInput('');
      setNewTextInput('');

      const ctx = await loadPdfFromBytes(
        samplePdfBytes,
        'Surat_SDN_Tanjungrejo_2_Contoh.pdf',
        samplePdfBytes.byteLength,
      );
      setPdfContext(ctx);
      setCachedOcrTokens(null);
      clearProcessedOutput();
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Gagal memuat contoh pengujian.',
      );
    } finally {
      setIsLoadingPdf(false);
    }
  };

  const rebuildModifiedPdf = async (
    ctx: LoadedPdfContext,
    items: NormalizedRect[],
  ) => {
    const confidentItems = items.filter((item) => item.status === 'confident');
    if (confidentItems.length === 0) {
      setEditedPdfBytes(null);
      setEditedPdfDoc(null);
      return null;
    }

    const styledItems = await enrichVisualStyles(ctx.pdfDoc, confidentItems);
    const outBytes = await buildModifiedPdfBytes(
      ctx.originalBytes,
      ctx.page1Viewport1,
      styledItems,
    );
    const outDoc = await pdfjsLib.getDocument({ data: new Uint8Array(outBytes) }).promise;
    setEditedPdfBytes(outBytes);
    setEditedPdfDoc(outDoc);
    return outBytes;
  };

  // Step 5: Proses NGRESIKI
  const handleProcessNgresiki = async () => {
    if (!pdfContext) {
      setErrorMessage('Silakan unggah dokumen PDF terlebih dahulu pada Langkah 4.');
      return;
    }

    const pendingOld = oldTextInput.trim();
    const pendingNew = newTextInput.trim();
    let effectivePairs = [...replacementPairs];

    if (pendingOld) {
      const existingIdx = effectivePairs.findIndex(
        (p) => p.oldText.toLowerCase() === pendingOld.toLowerCase(),
      );
      if (existingIdx >= 0) {
        effectivePairs[existingIdx] = { ...effectivePairs[existingIdx], newText: pendingNew };
      } else {
        effectivePairs.push({
          id: `pair_${Date.now().toString(36)}`,
          oldText: pendingOld,
          newText: pendingNew,
        });
      }
      setReplacementPairs(effectivePairs);
      setOldTextInput('');
      setNewTextInput('');
    }

    if (!logoFile && effectivePairs.length === 0) {
      setErrorMessage(
        'Unggah logo referensi atau masukkan minimal satu pasangan Tulisan Lama & Tulisan Pengganti.',
      );
      return;
    }

    setErrorMessage(null);
    setIsProcessing(true);
    setOcrProgress(null);
    setCurrentPage(1);

    try {
      const combinedRects: NormalizedRect[] = [];

      // 1. Reference Logo Detection (CV)
      let logoFound = false;
      let logoRemovedCount = 0;
      let logoUncertainCount = 0;
      let logoConfidencePct = 0;
      let logoMessage = 'Tidak ada logo referensi yang diunggah.';

      if (logoFile) {
        setProcessStageText('Mendeteksi logo referensi pada halaman pertama...');
        const logoResult = await detectReferenceLogoOnPage1(pdfContext.pdfDoc, logoFile);
        logoConfidencePct = Math.round(logoResult.bestScore * 100);
        logoMessage = logoResult.message;

        for (const cand of logoResult.matches) {
          combinedRects.push({
            id: `logo_${Math.random().toString(36).slice(2, 9)}`,
            x: cand.x,
            y: cand.y,
            width: cand.width,
            height: cand.height,
            label: 'Logo Referensi',
            kind: 'logo',
            source: 'cv-logo',
            confidence: cand.confidence,
            status: cand.status,
          });
        }

        logoRemovedCount = logoResult.matches.filter((m) => m.status === 'confident').length;
        logoUncertainCount = logoResult.matches.filter((m) => m.status === 'uncertain').length;
        logoFound = logoResult.matches.length > 0;
      }

      // 2. Text Replacement Detection (PDF Text Layer + OCR)
      let textReplacedCount = 0;
      let textUncertainCount = 0;
      let textPerPair: PairMatchStatus[] = effectivePairs.map((p) => ({
        id: p.id,
        oldText: p.oldText,
        newText: p.newText,
        found: false,
        matchCount: 0,
        uncertainCount: 0,
        source: 'none',
      }));
      let usedOcr = false;
      let textMessage = 'Tidak ada pasangan tulisan yang dimasukkan.';

      if (effectivePairs.length > 0) {
        setProcessStageText('Mencari tulisan lama pada halaman pertama...');
        const textRes = await findAllTextPairsOnPage1(
          pdfContext,
          effectivePairs,
          cachedOcrTokens,
          (tokens) => setCachedOcrTokens(tokens),
          (pct, status) => setOcrProgress({ pct, status }),
        );

        setOcrProgress(null);
        combinedRects.push(...textRes.matches);
        textPerPair = textRes.perPair;
        usedOcr = textRes.usedOcr;
        textReplacedCount = textRes.matches.filter((m) => m.status === 'confident').length;
        textUncertainCount = textRes.matches.filter((m) => m.status === 'uncertain').length;

        const foundPairsCount = textPerPair.filter((p) => p.found).length;
        if (foundPairsCount === effectivePairs.length && textReplacedCount > 0) {
          textMessage = `Seluruh tulisan lama (${textReplacedCount} kemunculan) berhasil diganti pada halaman pertama dengan gaya dan posisi yang sesuai.`;
        } else if (foundPairsCount > 0) {
          textMessage = `${foundPairsCount} dari ${effectivePairs.length} tulisan lama ditemukan. Periksa rincian pasangan di bawah.`;
        } else {
          textMessage =
            'Tulisan lama tidak ditemukan pada halaman pertama PDF. Isi dokumen lainnya tetap dipertahankan.';
        }
      }

      // 3. Apply modifications only on Page 1 via pdf-lib
      setProcessStageText('Menerapkan penggantian tulisan dan pembersihan logo pada halaman pertama...');
      setDetectedItems(combinedRects);
      const outBytes = await rebuildModifiedPdf(pdfContext, combinedRects);

      setProcessReport({
        logoUploaded: Boolean(logoFile),
        logoFound,
        logoRemovedCount,
        logoUncertainCount,
        logoConfidencePct,
        logoMessage,
        textRequestedCount: effectivePairs.length,
        textReplacedCount,
        textUncertainCount,
        textPerPair,
        usedOcr,
        textMessage,
      });

      if (outBytes) {
        setActiveTab('result');
      } else if (combinedRects.some((r) => r.status === 'uncertain')) {
        setActiveTab('detected');
      } else {
        setActiveTab('original');
      }
    } catch (err) {
      setOcrProgress(null);
      setErrorMessage(
        err instanceof Error ? err.message : 'Terjadi kesalahan saat memproses PDF.',
      );
    } finally {
      setIsProcessing(false);
      setProcessStageText('');
    }
  };

  const handleConfirmUncertainItem = async (id: string) => {
    if (!pdfContext) return;
    const updated = detectedItems.map((item) =>
      item.id === id ? { ...item, status: 'confident' as const } : item,
    );
    setDetectedItems(updated);
    await rebuildModifiedPdf(pdfContext, updated);
    if (processReport) {
      const logoConf = updated.filter((i) => i.kind === 'logo' && i.status === 'confident').length;
      const logoUnc = updated.filter((i) => i.kind === 'logo' && i.status === 'uncertain').length;
      const textConf = updated.filter((i) => i.kind === 'text' && i.status === 'confident').length;
      const textUnc = updated.filter((i) => i.kind === 'text' && i.status === 'uncertain').length;
      setProcessReport({
        ...processReport,
        logoRemovedCount: logoConf,
        logoUncertainCount: logoUnc,
        logoMessage:
          logoConf > 0
            ? `Logo referensi dikonfirmasi dan dihapus (${logoConf} area) dari halaman pertama.`
            : processReport.logoMessage,
        textReplacedCount: textConf,
        textUncertainCount: textUnc,
      });
    }
  };

  const handleDismissItem = async (id: string) => {
    if (!pdfContext) return;
    const updated = detectedItems.filter((item) => item.id !== id);
    setDetectedItems(updated);
    await rebuildModifiedPdf(pdfContext, updated);
    if (processReport) {
      const logoConf = updated.filter((i) => i.kind === 'logo' && i.status === 'confident').length;
      const logoUnc = updated.filter((i) => i.kind === 'logo' && i.status === 'uncertain').length;
      const textConf = updated.filter((i) => i.kind === 'text' && i.status === 'confident').length;
      const textUnc = updated.filter((i) => i.kind === 'text' && i.status === 'uncertain').length;
      setProcessReport({
        ...processReport,
        logoRemovedCount: logoConf,
        logoUncertainCount: logoUnc,
        textReplacedCount: textConf,
        textUncertainCount: textUnc,
      });
    }
  };

  // Step 7: Download PDF Hasil
  const handleDownloadPdf = () => {
    if (!editedPdfBytes || !pdfContext) return;
    const blob = new Blob([new Uint8Array(editedPdfBytes)], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const baseName = pdfContext.meta.fileName.replace(/\.pdf$/i, '');
    link.href = url;
    link.download = `${baseName}_ngresiki.pdf`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  const canRunProcess =
    Boolean(pdfContext) &&
    (Boolean(logoFile) ||
      replacementPairs.length > 0 ||
      oldTextInput.trim().length > 0) &&
    !isProcessing;

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Hidden File Inputs */}
      <input
        ref={logoInputRef}
        type="file"
        accept="image/png,image/jpeg,image/jpg,.png,.jpg,.jpeg"
        className="hidden"
        onChange={(e) => {
          handleSelectLogoFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <input
        ref={pdfInputRef}
        type="file"
        accept="application/pdf,.pdf"
        className="hidden"
        onChange={(e) => {
          handleSelectPdfFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />

      {/* Top Bar (3-Zone Contract) */}
      <header className="bg-white border-b border-slate-200 px-4 sm:px-6 h-16 flex items-center justify-between gap-8 shrink-0">
        {/* Zone 1: Custom Professional Wordmark Logo */}
        <a
          href="/"
          onClick={(e) => e.preventDefault()}
          className="inline-flex items-center gap-2.5 whitespace-nowrap shrink-0 group"
        >
          <svg
            width="28"
            height="28"
            viewBox="0 0 28 28"
            fill="none"
            aria-hidden="true"
            className="shrink-0"
          >
            <rect width="28" height="28" rx="7" fill="#1D4ED8" />
            <path
              d="M8.5 7.5H15.5L19.5 11.5V20.5H8.5V7.5Z"
              stroke="white"
              strokeWidth="1.75"
              strokeLinejoin="round"
            />
            <path
              d="M15 7.5V12H19.5"
              stroke="white"
              strokeWidth="1.75"
              strokeLinejoin="round"
            />
            <path
              d="M11 16H17M11 18.5H14.5"
              stroke="#93C5FD"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </svg>
          <span className="text-base sm:text-lg font-extrabold tracking-tight text-slate-900">
            NGRESIKI <span className="text-blue-600">OTOMATIS</span>
          </span>
        </a>

        {/* Zone 2: Clean Single-Line Nav Links */}
        <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
          <a href="#fitur-1" className="hover:text-blue-700 transition-colors whitespace-nowrap shrink-0">
            Logo Referensi
          </a>
          <a href="#fitur-2" className="hover:text-blue-700 transition-colors whitespace-nowrap shrink-0">
            Ganti Tulisan
          </a>
          <a href="#fitur-4" className="hover:text-blue-700 transition-colors whitespace-nowrap shrink-0">
            Dokumen PDF
          </a>
          <a href="#fitur-6" className="hover:text-blue-700 transition-colors whitespace-nowrap shrink-0">
            Pratinjau Hasil
          </a>
        </nav>

        {/* Zone 3: 1 Primary Action */}
        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={handleLoadTestKit}
            disabled={isLoadingPdf || isProcessing}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-800 text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
          >
            <Sparkles className="w-3.5 h-3.5" />
            Muat Contoh Uji
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 w-full max-w-[1440px] mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-6">
        {/* Main Hero Title */}
        <section className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-slate-200 pb-5">
          <div className="space-y-1 max-w-2xl">
            <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-slate-900 [text-wrap:balance]">
              NGRESIKI <span className="text-blue-600">OTOMATIS</span>
            </h1>
            <p className="text-sm font-medium text-slate-600 leading-relaxed">
              Busek Logo terus Ganti Sing Anyar
            </p>
            <p className="text-xs text-slate-400">
              @copyright Kun Aguero
            </p>
          </div>
          <div className="flex items-center gap-3 text-xs text-slate-500 whitespace-nowrap shrink-0">
            <span>Khusus Halaman 1</span>
            <span aria-hidden="true">·</span>
            <span>Deteksi Logo & OCR</span>
            <span aria-hidden="true">·</span>
            <span>Pemrosesan Lokal</span>
          </div>
        </section>

        {/* Global Error Notification */}
        {errorMessage && (
          <div
            role="alert"
            className="p-3.5 rounded-lg border border-red-200 bg-red-50 text-xs sm:text-sm text-red-800 flex items-center justify-between gap-4"
          >
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              <span>{errorMessage}</span>
            </div>
            <button
              type="button"
              onClick={() => setErrorMessage(null)}
              className="text-xs font-semibold underline hover:no-underline shrink-0"
            >
              Tutup
            </button>
          </div>
        )}

        {/* Two-Column Workspace */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* LEFT COLUMN: Sequential Steps 1 -> 2 -> 3 -> 4 -> 5 */}
          <div className="lg:col-span-5 xl:col-span-4 space-y-5">
            {/* 1. Upload Logo Referensi */}
            <section
              id="fitur-1"
              className="bg-white border border-slate-200 rounded-xl p-5 space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-slate-900">
                  1. Upload Logo Referensi
                </h2>
                <span className="text-[11px] font-medium text-slate-500">
                  PNG, JPG, JPEG
                </span>
              </div>
              <p className="text-xs text-slate-600">
                Logo yang cocok pada halaman pertama akan dideteksi otomatis dan dihapus tanpa mengganggu gambar lainnya.
              </p>

              {!logoFile ? (
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDraggingLogo(true);
                  }}
                  onDragLeave={() => setIsDraggingLogo(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDraggingLogo(false);
                    handleSelectLogoFile(e.dataTransfer.files?.[0]);
                  }}
                  onClick={() => logoInputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') logoInputRef.current?.click();
                  }}
                  className={`cursor-pointer rounded-lg border-2 border-dashed p-5 text-center transition-colors ${
                    isDraggingLogo
                      ? 'border-blue-600 bg-blue-50'
                      : 'border-slate-300 hover:border-blue-400 bg-slate-50/50'
                  }`}
                >
                  <ImagePlus className="w-6 h-6 text-blue-600 mx-auto mb-2" />
                  <p className="text-xs font-semibold text-slate-800">
                    Klik atau seret gambar logo referensi
                  </p>
                  <p className="text-[11px] text-slate-500 mt-1">
                    Opsional jika hanya ingin mengganti tulisan
                  </p>
                </div>
              ) : (
                <div className="border border-slate-200 rounded-lg p-3 bg-slate-50 flex items-center gap-3">
                  <div className="w-16 h-16 rounded-md border border-slate-200 bg-white flex items-center justify-center overflow-hidden shrink-0">
                    {logoPreviewUrl && (
                      <img
                        src={logoPreviewUrl}
                        alt="Pratinjau logo referensi"
                        className="max-w-full max-h-full object-contain p-1"
                      />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-slate-900 truncate" title={logoFile.name}>
                      {logoFile.name}
                    </p>
                    <p className="text-[11px] text-slate-500 tabular-nums mt-0.5">
                      {formatFileSize(logoFile.size)}
                    </p>
                    <div className="mt-2 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => logoInputRef.current?.click()}
                        className="text-[11px] font-semibold text-blue-600 hover:text-blue-700"
                      >
                        Ganti Logo
                      </button>
                      <span className="text-slate-300" aria-hidden="true">·</span>
                      <button
                        type="button"
                        onClick={handleRemoveLogo}
                        className="text-[11px] font-semibold text-red-600 hover:text-red-700"
                      >
                        Hapus
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </section>

            {/* 2 & 3. Input Tulisan Lama dan Input Tulisan Pengganti */}
            <section
              id="fitur-2"
              className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-slate-900">
                  2 & 3. Penggantian Tulisan (Halaman 1)
                </h2>
                {replacementPairs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setReplacementPairs([]);
                      clearProcessedOutput();
                    }}
                    className="text-[11px] font-medium text-red-600 hover:text-red-700"
                  >
                    Bersihkan daftar
                  </button>
                )}
              </div>

              <form onSubmit={handleAddReplacementPair} className="space-y-3">
                {/* 2. Input Tulisan Lama */}
                <div>
                  <label
                    htmlFor="old-text-input"
                    className="block text-xs font-semibold text-slate-800 mb-1"
                  >
                    2. Input Tulisan Lama
                  </label>
                  <input
                    id="old-text-input"
                    type="text"
                    value={oldTextInput}
                    onChange={(e) => setOldTextInput(e.target.value)}
                    placeholder="Contoh: SDN Tanjungrejo 2"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                  />
                </div>

                {/* 3. Input Tulisan Pengganti */}
                <div>
                  <label
                    htmlFor="new-text-input"
                    className="block text-xs font-semibold text-slate-800 mb-1"
                  >
                    3. Input Tulisan Pengganti
                  </label>
                  <input
                    id="new-text-input"
                    type="text"
                    value={newTextInput}
                    onChange={(e) => setNewTextInput(e.target.value)}
                    placeholder="Contoh: SDN Tanjungrejo 5"
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                  />
                  <p className="text-[11px] text-slate-500 mt-1">
                    Posisi, warna, gaya huruf, dan ukuran font otomatis disesuaikan agar tampak alami.
                  </p>
                </div>

                <button
                  type="submit"
                  className="w-full px-3.5 py-2 rounded-lg border border-slate-300 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Tambah Pasangan Tulisan
                </button>
              </form>

              {/* List of Replacement Pairs */}
              {replacementPairs.length > 0 && (
                <div className="space-y-1.5">
                  <span className="text-[11px] font-semibold text-slate-500">
                    Daftar pasangan penggantian ({replacementPairs.length}):
                  </span>
                  <ul className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
                    {replacementPairs.map((pair) => (
                      <li
                        key={pair.id}
                        className="px-3 py-2 bg-slate-50 flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0 flex items-center gap-1.5 flex-wrap">
                          <span className="font-medium text-slate-700 line-through decoration-red-400">
                            {pair.oldText}
                          </span>
                          <ArrowRight className="w-3 h-3 text-blue-600 shrink-0" />
                          <span className="font-semibold text-blue-700">
                            {pair.newText || '(Hapus tulisan)'}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRemovePair(pair.id)}
                          aria-label={`Hapus pasangan ${pair.oldText}`}
                          className="p-1 rounded text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors shrink-0"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            {/* 4. Upload PDF */}
            <section
              id="fitur-4"
              className="bg-white border border-slate-200 rounded-xl p-5 space-y-3"
            >
              <h2 className="text-sm font-bold text-slate-900">
                4. Upload PDF
              </h2>

              {!pdfContext ? (
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDraggingPdf(true);
                  }}
                  onDragLeave={() => setIsDraggingPdf(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDraggingPdf(false);
                    handleSelectPdfFile(e.dataTransfer.files?.[0]);
                  }}
                  onClick={() => pdfInputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') pdfInputRef.current?.click();
                  }}
                  className={`cursor-pointer rounded-lg border-2 border-dashed p-5 text-center transition-colors ${
                    isDraggingPdf
                      ? 'border-blue-600 bg-blue-50'
                      : 'border-slate-300 hover:border-blue-400 bg-slate-50/50'
                  }`}
                >
                  {isLoadingPdf ? (
                    <Loader2 className="w-6 h-6 text-blue-600 animate-spin mx-auto mb-2" />
                  ) : (
                    <FileUp className="w-6 h-6 text-blue-600 mx-auto mb-2" />
                  )}
                  <p className="text-xs font-semibold text-slate-800">
                    {isLoadingPdf ? 'Membaca file PDF...' : 'Klik atau seret file PDF ke sini'}
                  </p>
                  <p className="text-[11px] text-slate-500 mt-1">
                    Dokumen tidak mengalami perubahan sebelum Proses NGRESIKI dijalankan
                  </p>
                </div>
              ) : (
                <div className="border border-slate-200 rounded-lg p-3.5 bg-slate-50 space-y-2">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <FileText className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <p
                        className="text-xs font-semibold text-slate-900 truncate"
                        title={pdfContext.meta.fileName}
                      >
                        {pdfContext.meta.fileName}
                      </p>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-600 tabular-nums">
                        <span>{formatFileSize(pdfContext.meta.fileSize)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{pdfContext.meta.numPages} Halaman</span>
                        <span aria-hidden="true">·</span>
                        <span>{pdfContext.meta.orientation}</span>
                      </div>
                    </div>
                  </div>

                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() => pdfInputRef.current?.click()}
                      className="text-[11px] font-semibold text-blue-600 hover:text-blue-700 inline-flex items-center gap-1"
                    >
                      <Upload className="w-3 h-3" />
                      Ganti File PDF
                    </button>
                  </div>
                </div>
              )}
            </section>

            {/* 5. Proses NGRESIKI */}
            <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
              <h2 className="text-sm font-bold text-slate-900">
                5. Jalankan Pembersihan & Penggantian
              </h2>
              <button
                type="button"
                onClick={handleProcessNgresiki}
                disabled={!canRunProcess}
                className="w-full px-4 py-3 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-blue-200 disabled:text-blue-500 disabled:cursor-not-allowed text-white text-sm font-bold tracking-wide flex items-center justify-center gap-2 transition-colors shadow-xs"
              >
                {isProcessing ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Play className="w-4 h-4" />
                )}
                {isProcessing ? 'Memproses NGRESIKI...' : 'Proses NGRESIKI'}
              </button>

              {isProcessing && (
                <div className="space-y-2 pt-1">
                  <p className="text-xs text-blue-800 font-medium">
                    {ocrProgress ? ocrProgress.status : processStageText}
                  </p>
                  {ocrProgress && (
                    <div className="w-full h-1.5 bg-blue-100 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-blue-600 transition-all duration-200"
                        style={{ width: `${ocrProgress.pct}%` }}
                      />
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>

          {/* RIGHT COLUMN: Step 6 (Pratinjau Hasil) & Step 7 (Download PDF Hasil) */}
          <div id="fitur-6" className="lg:col-span-7 xl:col-span-8 space-y-5">
            {!pdfContext ? (
              <div className="bg-white border border-slate-200 rounded-xl p-8 sm:p-14 text-center flex flex-col items-center justify-center min-h-[480px]">
                <div className="w-14 h-14 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center mb-4">
                  <FileText className="w-7 h-7" />
                </div>
                <h2 className="text-base sm:text-lg font-bold text-slate-900">
                  6. Pratinjau Hasil NGRESIKI OTOMATIS
                </h2>
                <p className="text-xs sm:text-sm text-slate-600 max-w-md mt-2 leading-relaxed">
                  Unggah logo referensi (opsional), isi tulisan lama dan tulisan pengganti, lalu unggah PDF Anda untuk melihat pratinjau sebelum dan sesudah proses.
                </p>
                <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => pdfInputRef.current?.click()}
                    className="px-4 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center gap-2 transition-colors"
                  >
                    <Upload className="w-4 h-4" />
                    Pilih Dokumen PDF
                  </button>
                  <button
                    type="button"
                    onClick={handleLoadTestKit}
                    className="px-4 py-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-2 transition-colors"
                  >
                    <Sparkles className="w-4 h-4 text-blue-600" />
                    Muat Contoh Logo & Teks
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* Process Summary Report */}
                {processReport && (
                  <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <h2 className="text-sm font-bold text-slate-900">
                        6. Laporan Hasil Proses NGRESIKI (Halaman 1)
                      </h2>
                      <button
                        type="button"
                        onClick={clearProcessedOutput}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition-colors"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        Ulangi Proses
                      </button>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {/* Logo Report */}
                      <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/70 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-slate-800">
                            Deteksi Logo Referensi
                          </span>
                          {!processReport.logoUploaded ? (
                            <span className="text-[11px] text-slate-500">Dilewati</span>
                          ) : processReport.logoRemovedCount > 0 ? (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Dihapus ({processReport.logoRemovedCount})
                            </span>
                          ) : processReport.logoUncertainCount > 0 ? (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700">
                              <AlertTriangle className="w-3.5 h-3.5" />
                              Perlu Verifikasi
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-red-700">
                              <XCircle className="w-3.5 h-3.5" />
                              Tidak Ditemukan
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-600 leading-relaxed">
                          {processReport.logoMessage}
                        </p>
                      </div>

                      {/* Text Replacement Report */}
                      <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/70 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-slate-800">
                            Penggantian Tulisan
                          </span>
                          {processReport.textRequestedCount === 0 ? (
                            <span className="text-[11px] text-slate-500">Dilewati</span>
                          ) : processReport.textReplacedCount > 0 ? (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Diganti ({processReport.textReplacedCount})
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-red-700">
                              <XCircle className="w-3.5 h-3.5" />
                              Tidak Ditemukan
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-600 leading-relaxed">
                          {processReport.textMessage}
                        </p>
                      </div>
                    </div>

                    {/* Per-Pair Breakdown */}
                    {processReport.textPerPair.length > 0 && (
                      <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 overflow-hidden">
                        {processReport.textPerPair.map((item) => (
                          <div
                            key={item.id}
                            className="px-3 py-2 bg-white flex flex-wrap items-center justify-between gap-2 text-xs"
                          >
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-medium text-slate-700">
                                "{item.oldText}"
                              </span>
                              <ArrowRight className="w-3 h-3 text-blue-600 shrink-0" />
                              <span className="font-semibold text-blue-700">
                                "{item.newText || '(Dihapus)'}"
                              </span>
                            </div>

                            {item.found ? (
                              <span className="text-emerald-700 font-medium tabular-nums">
                                {item.matchCount > 0
                                  ? `Berhasil diganti (${item.matchCount} lokasi · ${
                                      item.source === 'ocr-text' ? 'OCR' : 'Teks PDF'
                                    })`
                                  : `Kandidat OCR (${item.uncertainCount} perlu konfirmasi)`}
                              </span>
                            ) : (
                              <span className="text-red-600 font-medium inline-flex items-center gap-1">
                                <X className="w-3.5 h-3.5" />
                                Tulisan lama tidak ditemukan di halaman 1
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                )}

                {/* Interactive PDF Preview & Comparison Stage */}
                <PdfPageStage
                  originalPdfDoc={pdfContext.pdfDoc}
                  editedPdfDoc={editedPdfDoc}
                  numPages={pdfContext.meta.numPages}
                  currentPage={currentPage}
                  onChangePage={setCurrentPage}
                  page1WidthPt={pdfContext.meta.page1WidthPt}
                  page1HeightPt={pdfContext.meta.page1HeightPt}
                  activeTab={activeTab}
                  onChangeTab={setActiveTab}
                  detectedItems={detectedItems}
                  onConfirmUncertainItem={handleConfirmUncertainItem}
                  onDismissItem={handleDismissItem}
                />

                {/* 7. Download PDF Hasil */}
                <section className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="space-y-1">
                    <h2 className="text-sm font-bold text-slate-900">
                      7. Download PDF Hasil
                    </h2>
                    <p className="text-xs text-slate-600">
                      {editedPdfBytes
                        ? `Dokumen siap diunduh (${pdfContext.meta.numPages} halaman, halaman 2 ke atas tetap identik dengan PDF asli).`
                        : 'Jalankan Proses NGRESIKI terlebih dahulu untuk menghasilkan file PDF hasil.'}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={handleDownloadPdf}
                    disabled={!editedPdfBytes || isProcessing}
                    className="px-6 py-3 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-blue-200 disabled:text-blue-500 disabled:cursor-not-allowed text-white text-xs sm:text-sm font-bold tracking-wide inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 shadow-xs"
                  >
                    <Download className="w-4 h-4" />
                    Download PDF Hasil
                  </button>
                </section>
              </>
            )}
          </div>
        </div>
      </main>

      <footer className="bg-white border-t border-slate-200 px-4 sm:px-6 py-4 mt-auto">
        <div className="max-w-[1440px] mx-auto flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
          <span className="font-semibold text-slate-700">NGRESIKI OTOMATIS</span>
          <span>@copyright Kun Aguero</span>
        </div>
      </footer>
    </div>
  );
}
