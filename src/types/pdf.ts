export interface TextReplacementPair {
  id: string;
  oldText: string;
  newText: string;
}

export interface NormalizedRect {
  id: string;
  /** X coordinate in Viewport Scale = 1 */
  x: number;
  /** Y coordinate in Viewport Scale = 1 */
  y: number;
  /** Width in Viewport Scale = 1 */
  width: number;
  /** Height in Viewport Scale = 1 */
  height: number;
  /** Old text or logo label */
  label?: string;
  /** Replacement text when kind === 'text' */
  replacementText?: string;
  /** Detection category */
  kind: 'logo' | 'text';
  /** Detection source */
  source: 'cv-logo' | 'pdf-text' | 'ocr-text';
  /** Confidence 0..1 */
  confidence: number;
  /** Whether system is confident enough to auto-apply */
  status: 'confident' | 'uncertain';
  /** Sampled background fill RGB (0..1) */
  fillRgb?: [number, number, number];
  /** Typography metadata for accurate replacement */
  fontSizePt?: number;
  baselineY?: number;
  maxAvailableWidthPt?: number;
  textColorRgb?: [number, number, number];
  isBold?: boolean;
  isSerif?: boolean;
  isItalic?: boolean;
}

export interface OcrWordToken {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  baselineY: number;
  lineKey: string;
  confidence: number;
}

export interface PdfDocumentMeta {
  fileName: string;
  fileSize: number;
  numPages: number;
  page1WidthPt: number;
  page1HeightPt: number;
  orientation: 'Portrait' | 'Landscape';
  hasTextLayerOnPage1: boolean;
}

export interface PairMatchStatus {
  id: string;
  oldText: string;
  newText: string;
  found: boolean;
  matchCount: number;
  uncertainCount: number;
  source: 'pdf-text' | 'ocr-text' | 'none';
}

export interface TextReplaceReport {
  matches: NormalizedRect[];
  perPair: PairMatchStatus[];
  usedOcr: boolean;
}

export interface ProcessReport {
  logoUploaded: boolean;
  logoFound: boolean;
  logoRemovedCount: number;
  logoUncertainCount: number;
  logoConfidencePct: number;
  logoMessage: string;
  textRequestedCount: number;
  textReplacedCount: number;
  textUncertainCount: number;
  textPerPair: PairMatchStatus[];
  usedOcr: boolean;
  textMessage: string;
}
