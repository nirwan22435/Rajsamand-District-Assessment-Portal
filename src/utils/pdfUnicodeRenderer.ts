import type { jsPDF } from 'jspdf';
import type { UserOptions, CellHookData, Color } from 'jspdf-autotable';

/**
 * Universal Multi-Language Unicode PDF Text Renderer
 *
 * Built-in jsPDF standard fonts (Helvetica, Times, Courier) only support
 * single-byte WinAnsi (Latin-1) encoding, which corrupts Devanagari/Hindi,
 * Indic scripts, Urdu/Arabic, CJK, Cyrillic, Greek, and symbols such as ₹.
 * Even embedded TTF fonts in jsPDF lack an OpenType HarfBuzz shaping engine
 * for complex scripts (Indic conjuncts, matra reordering, RTL cursive forms).
 *
 * In browser environments, HTML5 Canvas 2D leverages the browser's native
 * HarfBuzz / DirectWrite / CoreText text shaper and full web/system font
 * fallback stack, rendering any language script crisply at ~300 DPI while
 * computing exact wrapped dimensions to eliminate clipping and overflow.
 */

const PT_TO_MM = 25.4 / 72; // 1 typographic point in millimeters (~0.3528 mm)
const PX_PER_MM = 12; // ~305 DPI print-grade crispness

// Cross-platform multilingual font stack matching the portal's loaded Google Fonts
// plus comprehensive OS fallbacks for every world script.
export const UNIVERSAL_PDF_FONT_STACK =
  '"Noto Sans Devanagari", "Plus Jakarta Sans", "Nirmala UI", "Mangal", "Kohinoor Devanagari", "Noto Sans", system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

export interface UnicodeTextRenderOptions {
  fontSizePt: number;
  fontWeight?: 'normal' | 'bold' | '600' | '700';
  fontStyle?: 'normal' | 'italic';
  color?: string;
  align?: 'left' | 'center' | 'right';
  lineHeightRatio?: number;
  fontFamily?: string;
}

export interface RenderedUnicodeImage {
  dataUrl: string;
  widthMm: number;
  heightMm: number;
  lineCount: number;
}

interface StoredCellUnicodePayload {
  rawText: string;
  image: RenderedUnicodeImage;
  renderedForWidthMm: number;
  options: UnicodeTextRenderOptions;
}

// Reusable scratch canvas in browser to minimize GC pressure across large reports
let cachedCanvas: HTMLCanvasElement | null = null;
let fontsPrewarmed = false;

/**
 * Non-blockingly warms the browser font cache for Devanagari & Latin webfonts
 * so HTML5 Canvas immediately uses crisp loaded webfonts even if the current
 * screen only displays English text prior to clicking "Download PDF".
 */
function prewarmBrowserFonts(): void {
  if (fontsPrewarmed) return;
  fontsPrewarmed = true;
  if (typeof document === 'undefined' || !('fonts' in document) || typeof document.fonts?.load !== 'function') {
    return;
  }
  try {
    void document.fonts.load('400 16px "Noto Sans Devanagari"', 'भारत की जनगणना 2027 ₹');
    void document.fonts.load('700 16px "Noto Sans Devanagari"', 'भारत की जनगणना 2027 ₹');
    void document.fonts.load('400 16px "Plus Jakarta Sans"', 'Option (A) 12345');
    void document.fonts.load('700 16px "Plus Jakarta Sans"', 'Option (A) 12345');
  } catch {
    // Ignore if FontFaceSet.load is restricted
  }
}

if (typeof window !== 'undefined') {
  prewarmBrowserFonts();
}

function getScratchCanvas(): HTMLCanvasElement | null {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return null;
  }
  prewarmBrowserFonts();
  if (!cachedCanvas) {
    cachedCanvas = document.createElement('canvas');
  }
  return cachedCanvas;
}

/**
 * Detects whether a string contains characters outside standard jsPDF WinAnsi
 * support (e.g., Hindi/Devanagari, Tamil, Gujarati, Punjabi, Bengali, Telugu,
 * Kannada, Malayalam, Urdu/Arabic, CJK, Cyrillic, Greek, ₹ currency symbol, etc.).
 */
export function needsUnicodeRendering(text: string): boolean {
  if (!text) return false;
  // Allow printable ASCII, Latin-1 supplement, and standard WinAnsi punctuation (en/em dash, smart quotes, bullet)
  return /[^\x00-\x7F\u00A0-\u00FF\u2013\u2014\u2018\u2019\u201C\u201D\u2022]/.test(text);
}

/**
 * Detects right-to-left scripts (Arabic, Urdu, Persian, Hebrew, Syriac, Thaana).
 */
export function containsRtlScript(text: string): boolean {
  return /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(text);
}

/**
 * Checks whether Canvas 2D rendering is available in the current runtime.
 * Returns false on Node.js / headless SSR environments without a 2D canvas context.
 */
export function canUseBrowserCanvas(): boolean {
  try {
    const canvas = getScratchCanvas();
    if (!canvas) return false;
    const ctx = canvas.getContext('2d');
    return ctx !== null && typeof ctx.measureText === 'function' && typeof canvas.toDataURL === 'function';
  } catch {
    return false;
  }
}

/**
 * Splits a string into user-perceived grapheme clusters so Indic conjuncts,
 * combining matras, and Unicode surrogate pairs are never torn apart during wrapping.
 */
export function splitGraphemes(text: string): string[] {
  if (typeof Intl !== 'undefined' && typeof (Intl as any).Segmenter === 'function') {
    try {
      const segmenter = new (Intl as any).Segmenter(undefined, { granularity: 'grapheme' });
      const result: string[] = [];
      for (const seg of segmenter.segment(text)) {
        result.push(seg.segment);
      }
      return result;
    } catch {
      // Fallback below
    }
  }
  return Array.from(text);
}

/**
 * Wraps text into lines guaranteed to fit within `maxWidthPx` using an injected
 * measurement function (typically `ctx.measureText(s).width`).
 * Handles both space-delimited scripts (Hindi, English, Arabic) and non-spaced
 * scripts or unbreakable tokens (CJK, Thai, long URLs) without overflow.
 */
export function wrapUnicodeTextLines(
  text: string,
  maxWidthPx: number,
  measureWidth: (s: string) => number
): string[] {
  const safeMaxWidth = Math.max(maxWidthPx, 10);
  const paragraphs = text.replace(/\r\n/g, '\n').split('\n');
  const lines: string[] = [];

  for (const para of paragraphs) {
    if (para.trim() === '') {
      lines.push('');
      continue;
    }

    const tokens = para.split(/(\s+)/).filter((t) => t.length > 0);
    let currentLine = '';

    for (const token of tokens) {
      // Skip leading whitespace at the beginning of a wrapped line
      if (!currentLine && /^\s+$/.test(token)) {
        continue;
      }

      const candidate = currentLine + token;
      if (measureWidth(candidate) <= safeMaxWidth) {
        currentLine = candidate;
        continue;
      }

      // If currentLine has content, flush it first
      if (currentLine.trim().length > 0) {
        lines.push(currentLine.trimEnd());
        currentLine = '';
      }

      // Discard pure whitespace token after a wrap break
      if (/^\s+$/.test(token)) {
        continue;
      }

      // Check if the token itself fits on a fresh line
      if (measureWidth(token) <= safeMaxWidth) {
        currentLine = token;
        continue;
      }

      // Token is wider than maxWidthPx (e.g., CJK/Thai sentence without spaces or long URL):
      // break cleanly along grapheme cluster boundaries so text never overflows.
      const graphemes = splitGraphemes(token);
      let chunk = '';
      for (const g of graphemes) {
        const nextChunk = chunk + g;
        if (chunk.length > 0 && measureWidth(nextChunk) > safeMaxWidth) {
          lines.push(chunk);
          chunk = g;
        } else {
          chunk = nextChunk;
        }
      }
      currentLine = chunk;
    }

    if (currentLine.trim().length > 0) {
      lines.push(currentLine.trimEnd());
    }
  }

  return lines.length > 0 ? lines : [''];
}

/**
 * Converts a jsPDF / autoTable color representation into a valid CSS color string.
 */
export function toCssColor(color: Color | undefined, fallback = '#1e293b'): string {
  if (color === undefined || color === null || color === false) return fallback;
  if (typeof color === 'string') return color;
  if (typeof color === 'number') {
    const v = Math.max(0, Math.min(255, Math.round(color)));
    return `rgb(${v}, ${v}, ${v})`;
  }
  if (Array.isArray(color)) {
    const arr: number[] = color;
    if (arr.length >= 3) {
      return `rgb(${arr[0]}, ${arr[1]}, ${arr[2]})`;
    }
    if (arr.length === 1) {
      const v = Math.max(0, Math.min(255, Math.round(arr[0])));
      return `rgb(${v}, ${v}, ${v})`;
    }
  }
  return fallback;
}

/**
 * Renders arbitrary Unicode text (any language or mixed scripts) onto a high-DPI
 * offscreen HTML5 canvas and returns a PNG data URL with exact physical dimensions in mm.
 */
export function renderUnicodeTextToImage(
  text: string,
  maxWidthMm: number,
  options: UnicodeTextRenderOptions
): RenderedUnicodeImage | null {
  if (!text || !text.trim()) return null;
  const canvas = getScratchCanvas();
  if (!canvas) return null;

  const ctx = canvas.getContext('2d');
  if (!ctx || typeof ctx.measureText !== 'function' || typeof canvas.toDataURL !== 'function') {
    return null;
  }

  const fontSizePt = Math.max(5, options.fontSizePt || 8);
  const fontSizePx = fontSizePt * PT_TO_MM * PX_PER_MM;
  // 1.52x line height ensures upper/lower Indic matras (ि, ी, ै, ु, ू, ृ, र्) never clip or collide
  const lineHeightRatio = options.lineHeightRatio ?? 1.52;
  const lineHeightPx = Math.ceil(fontSizePx * lineHeightRatio);
  const fontWeight = options.fontWeight || 'normal';
  const fontStyle = options.fontStyle || 'normal';
  const fontFamily = options.fontFamily || UNIVERSAL_PDF_FONT_STACK;
  const fontCss = `${fontStyle === 'italic' ? 'italic ' : ''}${fontWeight} ${fontSizePx.toFixed(2)}px ${fontFamily}`;

  const maxWidthPx = Math.max(24, Math.floor(maxWidthMm * PX_PER_MM));

  // Configure font before measuring
  ctx.font = fontCss;
  const isRtl = containsRtlScript(text);
  try {
    (ctx as any).direction = isRtl ? 'rtl' : 'ltr';
  } catch {
    // Ignore if environment does not support ctx.direction
  }

  // Add subtle horizontal & vertical safety padding so glyph overhangs (italic, matras, chandrabindu) never clip
  const padXPx = Math.ceil(fontSizePx * 0.16);
  const topPadPx = Math.ceil(fontSizePx * 0.24);
  const bottomPadPx = Math.ceil(fontSizePx * 0.34);

  const usableWrapWidthPx = Math.max(20, maxWidthPx - padXPx * 2);
  const lines = wrapUnicodeTextLines(text, usableWrapWidthPx, (s) => ctx.measureText(s).width);

  // Measure tightest actual content width (capped at maxWidthPx) so single-line centered/right alignment is exact
  let widestLinePx = 0;
  for (const line of lines) {
    const w = ctx.measureText(line).width;
    if (w > widestLinePx) widestLinePx = w;
  }

  const canvasWidthPx = Math.max(
    1,
    Math.min(maxWidthPx, Math.ceil(widestLinePx) + padXPx * 2)
  );
  const canvasHeightPx = Math.max(
    1,
    topPadPx + lines.length * lineHeightPx + bottomPadPx
  );

  canvas.width = canvasWidthPx;
  canvas.height = canvasHeightPx;

  // Reset context state (setting canvas width/height resets all context properties)
  ctx.clearRect(0, 0, canvasWidthPx, canvasHeightPx);
  ctx.font = fontCss;
  ctx.fillStyle = options.color || '#1e293b';
  ctx.textBaseline = 'top';
  try {
    (ctx as any).direction = isRtl ? 'rtl' : 'ltr';
  } catch {
    // Ignore
  }

  const align = options.align || (isRtl ? 'right' : 'left');
  ctx.textAlign = align;

  const drawX =
    align === 'center'
      ? canvasWidthPx / 2
      : align === 'right'
      ? canvasWidthPx - padXPx
      : padXPx;

  // Draw each wrapped line without horizontal distortion
  for (let i = 0; i < lines.length; i++) {
    const drawY = topPadPx + i * lineHeightPx + (lineHeightPx - fontSizePx) * 0.18;
    ctx.fillText(lines[i], drawX, drawY);
  }

  const dataUrl = canvas.toDataURL('image/png');
  if (!dataUrl || !dataUrl.startsWith('data:image/png;base64,')) {
    return null;
  }

  return {
    dataUrl,
    widthMm: canvasWidthPx / PX_PER_MM,
    heightMm: canvasHeightPx / PX_PER_MM,
    lineCount: lines.length,
  };
}

/**
 * Draws a single-line or bounded label/heading cleanly onto a jsPDF document.
 * Uses native vector `doc.text` for standard ASCII/Latin text and switches seamlessly
 * to high-DPI Canvas Unicode rendering whenever any non-WinAnsi script is present.
 *
 * Returns the height consumed in mm (useful for multi-line flow).
 */
export function drawSmartPdfText(
  doc: jsPDF,
  text: string,
  x: number,
  yBaseline: number,
  maxWidthMm: number,
  options: {
    fontSizePt: number;
    fontWeight?: 'normal' | 'bold';
    colorRgb?: [number, number, number];
    align?: 'left' | 'center' | 'right';
    lineHeightMm?: number;
  }
): number {
  const {
    fontSizePt,
    fontWeight = 'normal',
    colorRgb = [30, 41, 59],
    align = 'left',
    lineHeightMm = fontSizePt * PT_TO_MM * 1.4,
  } = options;

  if (needsUnicodeRendering(text) && canUseBrowserCanvas()) {
    const rendered = renderUnicodeTextToImage(text, maxWidthMm, {
      fontSizePt,
      fontWeight,
      color: `rgb(${colorRgb[0]}, ${colorRgb[1]}, ${colorRgb[2]})`,
      align,
    });
    if (rendered) {
      const topY = yBaseline - fontSizePt * PT_TO_MM * 0.92;
      let drawX = x;
      if (align === 'center') {
        drawX = x - rendered.widthMm / 2;
      } else if (align === 'right') {
        drawX = x - rendered.widthMm;
      }
      doc.addImage(rendered.dataUrl, 'PNG', drawX, topY, rendered.widthMm, rendered.heightMm, undefined, 'FAST');
      return rendered.heightMm;
    }
  }

  // Native vector fallback for pure ASCII or Node.js environments
  doc.setFont('helvetica', fontWeight);
  doc.setFontSize(fontSizePt);
  doc.setTextColor(colorRgb[0], colorRgb[1], colorRgb[2]);
  const lines: string[] = doc.splitTextToSize(text, maxWidthMm);
  doc.text(lines, x, yBaseline, align !== 'left' ? { align } : undefined);
  return Math.max(lines.length * lineHeightMm, lineHeightMm);
}

/**
 * Pre-measures and prepares a multi-line text block (e.g., question cards in
 * Candidate Submission Reports) so box height can be calculated accurately
 * before drawing, supporting any language script without overflow or clipping.
 */
export interface PreparedPdfTextBlock {
  heightMm: number;
  draw: (x: number, topY: number) => void;
}

export function prepareSmartPdfTextBlock(
  doc: jsPDF,
  text: string,
  maxWidthMm: number,
  options: {
    fontSizePt: number;
    fontWeight?: 'normal' | 'bold';
    colorRgb: [number, number, number];
    minHeightMm?: number;
    lineHeightMm?: number;
    verticalPaddingMm?: number;
  }
): PreparedPdfTextBlock {
  const {
    fontSizePt,
    fontWeight = 'normal',
    colorRgb,
    minHeightMm = 5,
    lineHeightMm = fontSizePt * PT_TO_MM * 1.35,
    verticalPaddingMm = 1.6,
  } = options;

  if (needsUnicodeRendering(text) && canUseBrowserCanvas()) {
    const rendered = renderUnicodeTextToImage(text, maxWidthMm, {
      fontSizePt,
      fontWeight,
      color: `rgb(${colorRgb[0]}, ${colorRgb[1]}, ${colorRgb[2]})`,
      align: 'left',
    });

    if (rendered) {
      const heightMm = Math.max(rendered.heightMm + verticalPaddingMm, minHeightMm);
      return {
        heightMm,
        draw: (x: number, topY: number) => {
          const offsetY = Math.max(0, (heightMm - rendered.heightMm) / 2);
          doc.addImage(
            rendered.dataUrl,
            'PNG',
            x,
            topY + offsetY,
            rendered.widthMm,
            rendered.heightMm,
            undefined,
            'FAST'
          );
        },
      };
    }
  }

  // Native Helvetica fallback for ASCII or server-side Node PDF generation
  doc.setFont('helvetica', fontWeight);
  doc.setFontSize(fontSizePt);
  const lines: string[] = doc.splitTextToSize(text, maxWidthMm);
  const contentHeight = lines.length * lineHeightMm;
  const heightMm = Math.max(contentHeight + verticalPaddingMm, minHeightMm);

  return {
    heightMm,
    draw: (x: number, topY: number) => {
      doc.setFont('helvetica', fontWeight);
      doc.setFontSize(fontSizePt);
      doc.setTextColor(colorRgb[0], colorRgb[1], colorRgb[2]);
      const baselineOffset = fontSizePt * PT_TO_MM * 0.92 + Math.max(0, (heightMm - contentHeight) / 2);
      doc.text(lines, x, topY + baselineOffset);
    },
  };
}

/**
 * Helper to extract margin values from jspdf-autotable UserOptions.
 */
function resolveHorizontalMargins(margin: UserOptions['margin']): { left: number; right: number } {
  if (typeof margin === 'number') return { left: margin, right: margin };
  if (margin && typeof margin === 'object') {
    const m = margin as Record<string, number | undefined>;
    const left = m.left ?? m.horizontal ?? 14;
    const right = m.right ?? m.horizontal ?? 14;
    return { left, right };
  }
  return { left: 14, right: 14 };
}

/**
 * Estimates column width in mm during `didParseCell` before autoTable finalizes layout.
 * Uses explicit numeric `columnStyles[colIndex].cellWidth` whenever defined, and distributes
 * remaining table width cleanly across auto-sized columns.
 */
function estimateColumnWidthMm(
  doc: jsPDF,
  options: UserOptions,
  data: CellHookData
): number {
  const colIndex = data.column.index;
  const colStyles = options.columnStyles || {};
  const explicitStyle = colStyles[colIndex] || colStyles[data.column.dataKey];

  if (explicitStyle && typeof explicitStyle.cellWidth === 'number' && explicitStyle.cellWidth > 0) {
    return explicitStyle.cellWidth;
  }

  const pageWidth = doc.internal.pageSize.getWidth();
  const { left, right } = resolveHorizontalMargins(options.margin);
  const tableWidth = Math.max(40, pageWidth - left - right);

  const totalCols = Math.max(1, data.table.columns.length);
  let fixedWidthSum = 0;
  let autoColCount = 0;

  for (let i = 0; i < totalCols; i++) {
    const style = colStyles[i];
    if (style && typeof style.cellWidth === 'number' && style.cellWidth > 0) {
      fixedWidthSum += style.cellWidth;
    } else {
      autoColCount++;
    }
  }

  const remaining = Math.max(20, tableWidth - fixedWidthSum);
  return Math.max(18, remaining / Math.max(1, autoColCount));
}

function getSafeCellPadding(cell: CellHookData['cell'], side: 'top' | 'bottom' | 'left' | 'right'): number {
  try {
    if (typeof cell.padding === 'function') {
      const val = cell.padding(side);
      if (typeof val === 'number' && Number.isFinite(val)) return val;
    }
  } catch {
    // Fallback below
  }
  const rawPad = cell.styles?.cellPadding;
  if (typeof rawPad === 'number') return rawPad;
  if (rawPad && typeof rawPad === 'object') {
    const p = rawPad as Record<string, number | undefined>;
    if (typeof p[side] === 'number') return p[side]!;
  }
  return 1.8;
}

/**
 * Wraps `jspdf-autotable` options with transparent, universal multi-language Unicode support.
 *
 * Any table cell containing non-WinAnsi characters (Hindi/Devanagari, Indic scripts,
 * Arabic/Urdu, CJK, Cyrillic, ₹ symbol, etc.) is automatically measured, wrapped,
 * and rasterized via high-DPI HTML5 Canvas so that:
 *   1. All language scripts and complex ligatures/matras render accurately.
 *   2. Row heights expand dynamically to fit wrapped multilingual content.
 *   3. Text never clips or overflows cell borders.
 *   4. Pure ASCII cells continue using native vector jsPDF text at full speed.
 *   5. Non-browser (Node.js) runtimes fall back safely without throwing.
 */
export function withUnicodeAutoTable(doc: jsPDF, options: UserOptions): UserOptions {
  if (!canUseBrowserCanvas()) {
    return options;
  }

  const origDidParseCell = options.didParseCell;
  const origDidDrawCell = options.didDrawCell;

  return {
    ...options,
    didParseCell: (data: CellHookData) => {
      // Run any caller-provided didParseCell first so dynamic styles (colors/fonts) are finalized
      if (origDidParseCell) {
        origDidParseCell(data);
      }

      // Preserve cells explicitly styled with a custom embedded font such as DevLys010
      const activeFont = String(data.cell.styles.font || 'helvetica');
      if (activeFont !== 'helvetica' && activeFont !== 'times' && activeFont !== 'courier') {
        return;
      }

      const rawText = Array.isArray(data.cell.text)
        ? data.cell.text.join('\n')
        : String(data.cell.raw ?? '');

      if (!needsUnicodeRendering(rawText)) {
        return;
      }

      const colWidthMm = estimateColumnWidthMm(doc, options, data);
      const padLeft = getSafeCellPadding(data.cell, 'left');
      const padRight = getSafeCellPadding(data.cell, 'right');
      const padTop = getSafeCellPadding(data.cell, 'top');
      const padBottom = getSafeCellPadding(data.cell, 'bottom');

      const innerWidthMm = Math.max(8, colWidthMm - padLeft - padRight);
      const fontSizePt = Number(data.cell.styles.fontSize) || 8;
      const rawFontStyle = String(data.cell.styles.fontStyle || 'normal');
      const fontWeight: 'normal' | 'bold' = rawFontStyle.includes('bold') ? 'bold' : 'normal';
      const fontStyle: 'normal' | 'italic' = rawFontStyle.includes('italic') ? 'italic' : 'normal';
      const color = toCssColor(data.cell.styles.textColor, '#1e293b');
      const rawHalign = data.cell.styles.halign;
      const align: 'left' | 'center' | 'right' =
        rawHalign === 'center' || rawHalign === 'right' ? rawHalign : 'left';

      const renderOpts: UnicodeTextRenderOptions = {
        fontSizePt,
        fontWeight,
        fontStyle,
        color,
        align,
      };

      const image = renderUnicodeTextToImage(rawText, innerWidthMm, renderOpts);
      if (!image) return;

      const payload: StoredCellUnicodePayload = {
        rawText,
        image,
        renderedForWidthMm: innerWidthMm,
        options: renderOpts,
      };
      (data.cell as any).__unicodePayload = payload;

      // Clear WinAnsi text so autoTable does not draw garbled glyphs or miscalculate width
      data.cell.text = [''];

      // Reserve minimum width on auto-width columns so Unicode-only columns do not collapse
      const colStyle = (options.columnStyles || {})[data.column.index];
      if (!colStyle || typeof colStyle.cellWidth !== 'number') {
        const desiredMinWidth = Math.min(colWidthMm, image.widthMm + padLeft + padRight + 1);
        const currentMinWidth = Number(data.cell.styles.minCellWidth) || 0;
        if (desiredMinWidth > currentMinWidth) {
          data.cell.styles.minCellWidth = desiredMinWidth;
        }
      }

      // Reserve exact row height for the rendered multi-language text block
      const requiredHeightMm = image.heightMm + padTop + padBottom + 0.6;
      const currentMinHeight = Number(data.cell.styles.minCellHeight) || 0;
      if (requiredHeightMm > currentMinHeight) {
        data.cell.styles.minCellHeight = requiredHeightMm;
      }
    },
    didDrawCell: (data: CellHookData) => {
      const payload = (data.cell as any).__unicodePayload as StoredCellUnicodePayload | undefined;
      if (payload) {
        const padLeft = getSafeCellPadding(data.cell, 'left');
        const padRight = getSafeCellPadding(data.cell, 'right');
        const padTop = getSafeCellPadding(data.cell, 'top');
        const padBottom = getSafeCellPadding(data.cell, 'bottom');

        const actualInnerWidthMm = Math.max(6, data.cell.width - padLeft - padRight);
        const actualInnerHeightMm = Math.max(4, data.cell.height - padTop - padBottom);

        // Re-render if autoTable chose a significantly different final column width than estimated
        let img = payload.image;
        if (Math.abs(actualInnerWidthMm - payload.renderedForWidthMm) > 0.8) {
          const rerendered = renderUnicodeTextToImage(
            payload.rawText,
            actualInnerWidthMm,
            payload.options
          );
          if (rerendered) {
            img = rerendered;
          }
        }

        // Fit proportionally within cell bounds so text can never overflow border lines
        let drawW = img.widthMm;
        let drawH = img.heightMm;
        if (drawW > actualInnerWidthMm) {
          const scale = actualInnerWidthMm / drawW;
          drawW *= scale;
          drawH *= scale;
        }
        if (drawH > actualInnerHeightMm + 0.5) {
          const scale = (actualInnerHeightMm + 0.5) / drawH;
          drawW *= scale;
          drawH *= scale;
        }

        const align = payload.options.align || 'left';
        let drawX = data.cell.x + padLeft;
        if (align === 'center') {
          drawX = data.cell.x + padLeft + Math.max(0, (actualInnerWidthMm - drawW) / 2);
        } else if (align === 'right') {
          drawX = data.cell.x + data.cell.width - padRight - drawW;
        }

        const valign = data.cell.styles.valign;
        let drawY = data.cell.y + padTop;
        if (valign === 'middle') {
          drawY = data.cell.y + Math.max(padTop, (data.cell.height - drawH) / 2);
        } else if (valign === 'bottom') {
          drawY = data.cell.y + Math.max(padTop, data.cell.height - padBottom - drawH);
        }

        doc.addImage(img.dataUrl, 'PNG', drawX, drawY, drawW, drawH, undefined, 'FAST');
      }

      if (origDidDrawCell) {
        origDidDrawCell(data);
      }
    },
  };
}
