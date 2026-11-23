import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeDisplayText } from './sanitize.ts';

const SAFE_URI_PROTOCOL_RE = /^(?:https?:|file:)/i;
const OSC_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/g;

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
  const cleanUri = uri.replace(OSC_CONTROL_RE, '').trim();
  if (!SAFE_URI_PROTOCOL_RE.test(cleanUri)) {
    return cleanText;
  }
  return `\x1b]8;;${cleanUri}\x07${cleanText}\x1b]8;;\x07`;
}
