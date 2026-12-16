import React, { useEffect, useRef, useState } from 'react';
import type * as pdfjsLib from 'pdfjs-dist';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Eye,
  Lock,
  ScanEye,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { renderPageToCanvas } from '../lib/pdfEngine';
import type { NormalizedRect } from '../types/pdf';

export type PreviewTab = 'result' | 'compare' | 'original' | 'detected';

interface PdfPageStageProps {
  originalPdfDoc: pdfjsLib.PDFDocumentProxy;
  editedPdfDoc: pdfjsLib.PDFDocumentProxy | null;
  numPages: number;
  currentPage: number;
  onChangePage: (page: number) => void;
  page1WidthPt: number;
  page1HeightPt: number;
  activeTab: PreviewTab;
  onChangeTab: (tab: PreviewTab) => void;
  detectedItems: NormalizedRect[];
  onConfirmUncertainItem: (id: string) => void;
  onDismissItem: (id: string) => void;
}

export const PdfPageStage: React.FC<PdfPageStageProps> = ({
  originalPdfDoc,
  editedPdfDoc,
  numPages,
  currentPage,
  onChangePage,
  page1WidthPt,
  page1HeightPt,
  activeTab,
  onChangeTab,
  detectedItems,
  onConfirmUncertainItem,
  onDismissItem,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const baseCanvasRef = useRef<HTMLCanvasElement>(null);
  const compareOriginalCanvasRef = useRef<HTMLCanvasElement>(null);

  const [zoomMode, setZoomMode] = useState<'fit' | number>('fit');
  const [fitScale, setFitScale] = useState<number>(1);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: Math.round(page1WidthPt),
    height: Math.round(page1HeightPt),
  });
  const [splitPercent, setSplitPercent] = useState<number>(50);
  const [isDraggingSplit, setIsDraggingSplit] = useState<boolean>(false);

  const effectiveScale = zoomMode === 'fit' ? fitScale : zoomMode;
  const isPageOne = currentPage === 1;
  const hasProcessed = editedPdfDoc !== null || detectedItems.length > 0;

  useEffect(() => {
    const updateFitScale = () => {
      if (!containerRef.current) return;
      const availW = Math.max(260, containerRef.current.clientWidth - 40);
      const computed = Math.min(1.4, Math.max(0.35, availW / page1WidthPt));
      setFitScale(Number(computed.toFixed(3)));
    };

    updateFitScale();
    const observer = new ResizeObserver(updateFitScale);
    if (containerRef.current) observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, [page1WidthPt]);

  useEffect(() => {
    let cancelled = false;

    const render = async () => {
      if (!baseCanvasRef.current) return;

      // Before processing or on 'original'/'detected' tab, display the untouched original PDF.
      const useEditedDoc =
        editedPdfDoc !== null &&
        (currentPage > 1 || activeTab === 'result' || activeTab === 'compare');

      const docToRender = useEditedDoc ? editedPdfDoc : originalPdfDoc;

      try {
        const vp = await renderPageToCanvas(
          docToRender,
          currentPage,
          baseCanvasRef.current,
          effectiveScale,
        );
        if (!cancelled) {
          setStageSize({
            width: Math.floor(vp.width),
            height: Math.floor(vp.height),
          });
        }

        if (
          isPageOne &&
          activeTab === 'compare' &&
          editedPdfDoc &&
          compareOriginalCanvasRef.current
        ) {
          await renderPageToCanvas(
            originalPdfDoc,
            1,
            compareOriginalCanvasRef.current,
            effectiveScale,
          );
        }
      } catch {
        // Ignore rapid switch cancellation
      }
    };

    render();
    return () => {
      cancelled = true;
    };
  }, [originalPdfDoc, editedPdfDoc, currentPage, effectiveScale, activeTab, isPageOne]);

  const handleSplitPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingSplit) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = ((e.clientX - rect.left) / rect.width) * 100;
    setSplitPercent(Math.min(98, Math.max(2, pct)));
  };

  const uncertainCount = detectedItems.filter((i) => i.status === 'uncertain').length;

  return (
    <div className="flex flex-col bg-white border border-slate-200 rounded-xl overflow-hidden">
      {/* Stage Header & Controls */}
      <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70">
        {/* Left: View Mode Tabs (only shown on Page 1 after processing) */}
        <div className="flex flex-wrap items-center gap-2">
          {isPageOne && hasProcessed ? (
            <div className="inline-flex items-center p-0.5 bg-slate-200/70 rounded-lg">
              {editedPdfDoc && (
                <button
                  type="button"
                  onClick={() => onChangeTab('result')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    activeTab === 'result'
                      ? 'bg-white text-blue-700 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Eye className="w-3.5 h-3.5" />
                  Hasil Edit
                </button>
              )}

              {editedPdfDoc && (
                <button
                  type="button"
                  onClick={() => onChangeTab('compare')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    activeTab === 'compare'
                      ? 'bg-white text-blue-700 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Columns2 className="w-3.5 h-3.5" />
                  Bandingkan
                </button>
              )}

              <button
                type="button"
                onClick={() => onChangeTab('original')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === 'original'
                    ? 'bg-white text-blue-700 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                PDF Asli
              </button>

              {detectedItems.length > 0 && (
                <button
                  type="button"
                  onClick={() => onChangeTab('detected')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    activeTab === 'detected'
                      ? 'bg-white text-blue-700 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <ScanEye className="w-3.5 h-3.5" />
                  Area Terdeteksi ({detectedItems.length})
                </button>
              )}
            </div>
          ) : (
            <span className="text-xs font-semibold text-slate-700">
              {isPageOne
                ? 'Pratinjau Halaman 1 (Dokumen Asli)'
                : `Pratinjau Halaman ${currentPage} (Identik dengan Asli)`}
            </span>
          )}
        </div>

        {/* Right: Page Switcher + Zoom */}
        <div className="flex items-center gap-3 flex-wrap">
          {numPages > 1 && (
            <div className="inline-flex items-center gap-1 border border-slate-200 bg-white rounded-lg p-0.5">
              <button
                type="button"
                onClick={() => onChangePage(Math.max(1, currentPage - 1))}
                disabled={currentPage <= 1}
                aria-label="Halaman sebelumnya"
                className="w-7 h-7 inline-flex items-center justify-center rounded-md text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:pointer-events-none"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <span className="px-2 text-xs font-medium text-slate-700 tabular-nums whitespace-nowrap">
                Hal. {currentPage} / {numPages}
              </span>
              <button
                type="button"
                onClick={() => onChangePage(Math.min(numPages, currentPage + 1))}
                disabled={currentPage >= numPages}
                aria-label="Halaman berikutnya"
                className="w-7 h-7 inline-flex items-center justify-center rounded-md text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:pointer-events-none"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          )}

          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              onClick={() => setZoomMode(Math.max(0.4, Number((effectiveScale - 0.15).toFixed(2))))}
              aria-label="Perkecil pratinjau"
              className="w-8 h-8 inline-flex items-center justify-center rounded-md border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setZoomMode('fit')}
              className={`px-2.5 h-8 rounded-md border text-xs font-medium tabular-nums whitespace-nowrap ${
                zoomMode === 'fit'
                  ? 'border-blue-600 bg-blue-50 text-blue-700'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              {Math.round(effectiveScale * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoomMode(Math.min(2.0, Number((effectiveScale + 0.15).toFixed(2))))}
              aria-label="Perbesar pratinjau"
              className="w-8 h-8 inline-flex items-center justify-center rounded-md border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Contextual Notice */}
      {!isPageOne && (
        <div className="px-4 py-2 bg-slate-100 border-b border-slate-200 text-xs text-slate-700 flex items-center gap-2">
          <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
          <span>
            Halaman {currentPage} dipertahankan identik dengan dokumen asli. Semua pembersihan hanya terjadi pada Halaman 1.
          </span>
        </div>
      )}

      {isPageOne && activeTab === 'detected' && uncertainCount > 0 && (
        <div className="px-4 py-2.5 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 flex items-center justify-between gap-2">
          <span>
            Kotak berwarna oranye menandai kandidat dengan tingkat keyakinan sedang yang tidak dihapus otomatis. Klik tanda centang jika Anda ingin menghapusnya, atau abaikan agar tetap aman.
          </span>
        </div>
      )}

      {/* Canvas Viewport */}
      <div
        ref={containerRef}
        className="p-4 sm:p-6 bg-slate-100/90 overflow-auto flex justify-center items-start min-h-[420px] max-h-[760px]"
      >
        <div
          className="relative bg-white shadow-md border border-slate-300 select-none"
          style={{
            width: `${stageSize.width}px`,
            height: `${stageSize.height}px`,
          }}
        >
          <canvas ref={baseCanvasRef} className="block" />

          {/* Split-Screen Comparison Overlay */}
          {isPageOne && activeTab === 'compare' && editedPdfDoc && (
            <div
              className="absolute inset-0 overflow-hidden"
              onPointerMove={handleSplitPointerMove}
              onPointerUp={() => setIsDraggingSplit(false)}
              onPointerLeave={() => setIsDraggingSplit(false)}
            >
              <div
                className="absolute inset-y-0 left-0 overflow-hidden"
                style={{ width: `${splitPercent}%` }}
              >
                <canvas ref={compareOriginalCanvasRef} className="block max-w-none" />
                <div className="absolute top-3 left-3 px-2 py-1 bg-slate-900/80 text-white text-[11px] font-medium rounded">
                  Sebelum
                </div>
              </div>

              <div className="absolute top-3 right-3 px-2 py-1 bg-blue-700/90 text-white text-[11px] font-medium rounded pointer-events-none">
                Sesudah
              </div>

              <div
                role="slider"
                aria-label="Pemisah perbandingan sebelum dan sesudah"
                aria-valuemin={2}
                aria-valuemax={98}
                aria-valuenow={Math.round(splitPercent)}
                tabIndex={0}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setIsDraggingSplit(true);
                }}
                onPointerUp={(e) => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                  setIsDraggingSplit(false);
                }}
                className="absolute inset-y-0 w-1 bg-blue-600 cursor-ew-resize z-20"
                style={{ left: `calc(${splitPercent}% - 2px)` }}
              >
                <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 left-1/2 w-8 h-8 rounded-full bg-blue-600 text-white shadow-md border-2 border-white flex items-center justify-center">
                  <Columns2 className="w-4 h-4" />
                </div>
              </div>
            </div>
          )}

          {/* Detected Regions Overlay (on 'detected' tab) */}
          {isPageOne &&
            activeTab === 'detected' &&
            detectedItems.map((item) => {
              const isUncertain = item.status === 'uncertain';
              return (
                <div
                  key={item.id}
                  className={`absolute border-2 ${
                    isUncertain
                      ? 'border-dashed border-amber-600 bg-amber-400/20'
                      : 'border-blue-600 bg-blue-500/15'
                  }`}
                  style={{
                    left: `${item.x * effectiveScale}px`,
                    top: `${item.y * effectiveScale}px`,
                    width: `${item.width * effectiveScale}px`,
                    height: `${item.height * effectiveScale}px`,
                  }}
                >
                  <div className="absolute -top-6 left-0 flex items-center gap-1 whitespace-nowrap">
                    <span
                      className={`px-1.5 py-0.5 text-[10px] font-semibold text-white rounded-xs ${
                        isUncertain ? 'bg-amber-600' : 'bg-blue-600'
                      }`}
                    >
                      {item.kind === 'logo'
                        ? `Logo ${Math.round(item.confidence * 100)}%`
                        : item.replacementText
                          ? `${item.label} → ${item.replacementText}`
                          : item.label}
                    </span>

                    {isUncertain ? (
                      <button
                        type="button"
                        onClick={() => onConfirmUncertainItem(item.id)}
                        title="Konfirmasi & hapus area ini"
                        className="w-4 h-4 rounded-xs bg-emerald-600 hover:bg-emerald-700 text-white flex items-center justify-center"
                      >
                        <Check className="w-3 h-3" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onDismissItem(item.id)}
                        title="Batalkan penghapusan area ini"
                        className="w-4 h-4 rounded-xs bg-slate-800 hover:bg-red-600 text-white flex items-center justify-center"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
        </div>
      </div>
    </div>
  );
};
