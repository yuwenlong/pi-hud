const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function truncateString(text: string, maxLen: number, suffix = '…'): string {
  if (!text || maxLen <= 0) {
    return '';
  }
  const graphemes = Array.from(segmenter.segment(text), (s) => s.segment);
  if (graphemes.length <= maxLen) {
    return text;
  }
  const suffixGraphemes = Array.from(segmenter.segment(suffix), (s) => s.segment);
  if (maxLen <= suffixGraphemes.length) {
    return graphemes.slice(0, maxLen).join('');
  }
  return `${graphemes.slice(0, maxLen - suffixGraphemes.length).join('')}${suffix}`;
}
