const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Match CSI sequences (\x1b[...m etc.), OSC sequences (\x1b]...\x07 or \x1b]...\x1b\\), and 2-byte ESC sequences
const ANSI_TOKEN_RE =
  /(\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_])/g;

const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

export function stripAnsi(str: string): string {
  if (!str) {
    return '';
  }
  return str.replace(ANSI_TOKEN_RE, '');
}

function isZeroWidthCodePoint(cp: number): boolean {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
  if (cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfeff) return true;
  if (cp >= 0x0300 && cp <= 0x036f) return true; // Combining Diacritical Marks
  if (cp >= 0x1ab0 && cp <= 0x1aff) return true;
  if (cp >= 0x1dc0 && cp <= 0x1dff) return true;
  if (cp >= 0x20d0 && cp <= 0x20ff) return true;
  if (cp >= 0xfe00 && cp <= 0xfe0f) return true; // Variation Selectors
  if (cp >= 0xfe20 && cp <= 0xfe2f) return true;
  if (cp >= 0xe0100 && cp <= 0xe01ef) return true; // Variation Selectors Supplement
  return false;
}

function isFullWidthCodePoint(cp: number): boolean {
  return (
    cp >= 0x1100 &&
    (cp <= 0x115f || // Hangul Jamo
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) || // CJK Radicals, Symbols, Hiragana, Katakana, Bopomofo
      (cp >= 0x3250 && cp <= 0x4dbf) || // Enclosed CJK, CJK Unified Ideographs Ext A
      (cp >= 0x4e00 && cp <= 0xa4c6) || // CJK Unified Ideographs, Yi
      (cp >= 0xa960 && cp <= 0xa97c) || // Hangul Jamo Extended-A
      (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
      (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
      (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical forms
      (cp >= 0xfe30 && cp <= 0xfe6b) || // CJK Compatibility Forms
      (cp >= 0xff01 && cp <= 0xff60) || // Fullwidth Forms
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f1e6 && cp <= 0x1f1ff) || // Regional Indicators
      (cp >= 0x1f200 && cp <= 0x1f64f) || // Enclosed Ideographic Supplement, Misc Symbols & Pictographs, Emoticons
      (cp >= 0x1f680 && cp <= 0x1f6ff) || // Transport & Map
      (cp >= 0x1f900 && cp <= 0x1f9ff) || // Supplemental Symbols & Pictographs
      (cp >= 0x1fa70 && cp <= 0x1faff) || // Symbols & Pictographs Extended-A
      (cp >= 0x20000 && cp <= 0x3fffd)) // CJK Unified Ideographs Extensions B-G
  );
}

// Box drawing (0x2500-0x257f), Block elements (0x2580-0x259f), Geometric shapes (0x25a0-0x25ff),
// Braille (0x2800-0x28ff), Dingbats/Symbols common in HUD (✓ ✗ ● ○ ◔ ◑ ◕ · … ─ │) are 1 column in modern terminals.
export function graphemeWidth(grapheme: string, _cjkAmbiguousWidth = 2): number {
  if (!grapheme) {
    return 0;
  }
  const firstCp = grapheme.codePointAt(0);
  if (firstCp === undefined) {
    return 0;
  }

  // Multi-codepoint emoji clusters (ZWJ or Variation Selector-16)
  if (grapheme.length > 1) {
    if (grapheme.includes('\u200d') || grapheme.includes('\ufe0f')) {
      if (EXTENDED_PICTOGRAPHIC_RE.test(grapheme)) {
        return 2;
      }
    }
  }

  if (isZeroWidthCodePoint(firstCp)) {
    return 0;
  }

  // Keep common HUD geometric/status glyphs at width 1
  if (
    (firstCp >= 0x2500 && firstCp <= 0x25ff) || // Box drawing, block elements, geometric shapes (○ ◔ ◑ ◕ ●)
    (firstCp >= 0x2700 && firstCp <= 0x27bf && !grapheme.includes('\ufe0f')) || // Dingbats without VS16 (✓ ✗)
    (firstCp >= 0x2800 && firstCp <= 0x28ff) || // Braille
    firstCp === 0x2026 || // …
    firstCp === 0x00b7 // ·
  ) {
    return 1;
  }

  if (isFullWidthCodePoint(firstCp)) {
    return 2;
  }

  if (EXTENDED_PICTOGRAPHIC_RE.test(grapheme) && firstCp >= 0x1f000) {
    return 2;
  }

  return 1;
}

export function visibleWidth(str: string, cjkAmbiguousWidth = 2): number {
  if (!str) {
    return 0;
  }
  const plain = stripAnsi(str);
  if (!plain) {
    return 0;
  }
  let width = 0;
  for (const { segment } of graphemeSegmenter.segment(plain)) {
    width += graphemeWidth(segment, cjkAmbiguousWidth);
  }
  return width;
}

function isOsc8Open(seq: string): boolean {
  return seq.startsWith('\x1b]8;') && !/^\x1b\]8;[^;]*;(?:\x07|\x1b\\)$/.test(seq);
}

function isOsc8Close(seq: string): boolean {
  return /^\x1b\]8;[^;]*;(?:\x07|\x1b\\)$/.test(seq);
}

export function truncateToWidth(
  str: string,
  maxWidth: number,
  ellipsis = '…',
  cjkAmbiguousWidth = 2
): string {
  if (!str || maxWidth <= 0) {
    return '';
  }

  const totalWidth = visibleWidth(str, cjkAmbiguousWidth);
  if (totalWidth <= maxWidth) {
    return str;
  }

  const ellipsisWidth = ellipsis ? visibleWidth(ellipsis, cjkAmbiguousWidth) : 0;
  const targetWidth = maxWidth > ellipsisWidth ? maxWidth - ellipsisWidth : maxWidth;
  const useEllipsis = maxWidth > ellipsisWidth && ellipsisWidth > 0;

  let currentWidth = 0;
  let hasActiveSgr = false;
  let hasActiveOsc8 = false;
  let osc8Terminator = '\x07';
  const out: string[] = [];

  const tokens = str.split(ANSI_TOKEN_RE);
  let truncated = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) {
      continue;
    }

    if (i % 2 === 1) {
      // ANSI escape sequence token
      if (!truncated) {
        out.push(token);
        if (token.startsWith('\x1b[') && token.endsWith('m')) {
          if (token === '\x1b[0m' || token === '\x1b[m') {
            hasActiveSgr = false;
          } else {
            hasActiveSgr = true;
          }
        } else if (isOsc8Open(token)) {
          hasActiveOsc8 = true;
          osc8Terminator = token.endsWith('\x1b\\') ? '\x1b\\' : '\x07';
        } else if (isOsc8Close(token)) {
          hasActiveOsc8 = false;
        }
      }
      continue;
    }

    if (truncated) {
      break;
    }

    for (const { segment } of graphemeSegmenter.segment(token)) {
      const w = graphemeWidth(segment, cjkAmbiguousWidth);
      if (currentWidth + w > targetWidth) {
        truncated = true;
        break;
      }
      out.push(segment);
      currentWidth += w;
    }
  }

  if (useEllipsis && currentWidth + ellipsisWidth <= maxWidth) {
    out.push(ellipsis);
  }

  if (hasActiveOsc8) {
    out.push(`\x1b]8;;${osc8Terminator}`);
  }
  if (hasActiveSgr) {
    out.push('\x1b[0m');
  }

  return out.join('');
}

export function padToWidth(
  str: string,
  targetWidth: number,
  cjkAmbiguousWidth = 2
): string {
  const truncated = truncateToWidth(str, targetWidth, '…', cjkAmbiguousWidth);
  const w = visibleWidth(truncated, cjkAmbiguousWidth);
  if (w >= targetWidth) {
    return truncated;
  }
  return `${truncated}${' '.repeat(targetWidth - w)}`;
}

export function separatorLine(width: number, unicode = true): string {
  if (width <= 0) {
    return '';
  }
  const ch = unicode ? '─' : '-';
  return `\x1b[2m${ch.repeat(width)}\x1b[0m`;
}
