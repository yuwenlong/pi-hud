import { truncateString } from './truncate.ts';

// CSI sequences, OSC sequences, and single ESC control characters
const ANSI_ESCAPE_RE =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

// C0/C1 control characters and Unicode Bidi override / invisible spoofing chars
const CONTROL_AND_BIDI_RE =
  /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

export function sanitizeDisplayText(text: string): string {
  if (!text) {
    return '';
  }
  return text
    .replace(ANSI_ESCAPE_RE, '')
    .replace(CONTROL_AND_BIDI_RE, ' ')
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
