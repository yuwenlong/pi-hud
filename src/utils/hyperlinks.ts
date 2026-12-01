import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeDisplayText } from './sanitize.ts';

// Controls + bidi/invisible marks, stripped before URL parsing to block scheme smuggling
// (`java\nscript:` / `jav\u{200b}ascript:`). The stripped original is emitted, not URL.href.
const URI_FORBIDDEN_RE =
  /[\x00-\x1f\x7f-\x9f\u{061c}\u{200b}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2060}-\u{206f}\u{feff}]/gu;
const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'file:']);

function safeUri(uri: string): string | null {
  const cleanUri = uri.replace(URI_FORBIDDEN_RE, '').trim();
  if (!cleanUri) {
    return null;
  }
  try {
    return SAFE_PROTOCOLS.has(new URL(cleanUri).protocol) ? cleanUri : null;
  } catch {
    return null;
  }
}

export function getFileHref(filePath: string): string {
  if (!filePath) {
    return '';
  }
  try {
    const resolved = path.resolve(filePath);
    return pathToFileURL(resolved).href;
  } catch {
    return '';
  }
}

export function safeHyperlink(uri: string, text: string, enabled = true): string {
  const cleanText = sanitizeDisplayText(text);
  if (!enabled || !uri || !cleanText) {
    return cleanText;
  }
  const cleanUri = safeUri(uri);
  if (!cleanUri) {
    return cleanText;
  }
  return `\x1b]8;;${cleanUri}\x07${cleanText}\x1b]8;;\x07`;
}
