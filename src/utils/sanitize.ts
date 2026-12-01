import { truncateString } from './truncate.ts';

// CSI sequences, OSC sequences, and single ESC control characters
const ANSI_ESCAPE_RE =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

// C0/C1 controls and Unicode line separators -> space (keeps word boundaries)
const CONTROL_AND_SEPARATOR_RE = /[\x00-\x1f\x7f-\x9f\u{2028}\u{2029}]/gu;

// Bidi marks/overrides/isolates (U+061C, U+200E/200F, U+202A-202E, U+2060-206F),
// zero-width space (U+200B) and BOM (U+FEFF) -> removed. ZWJ (U+200D) is kept for Emoji.
const BIDI_AND_INVISIBLE_RE =
  /[\u{061c}\u{200b}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2060}-\u{206f}\u{feff}]/gu;

export function sanitizeDisplayText(text: string): string {
  if (!text) {
    return '';
  }
  return text
    .replace(ANSI_ESCAPE_RE, '')
    .replace(CONTROL_AND_SEPARATOR_RE, ' ')
    .replace(BIDI_AND_INVISIBLE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function displayLabel(text: string, maxLen = 48): string {
  const clean = sanitizeDisplayText(text);
  if (maxLen <= 0) {
    return clean;
  }
  return truncateString(clean, maxLen);
}
