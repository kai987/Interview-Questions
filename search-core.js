export function normalize(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
  }[char]));
}

const versionLabels = new Map([['short', '結論'], ['standard', '標準'], ['full', '深掘り']]);

// Include the original answer when no selectable version (including fallbacks) displays it.
export function answerOptions(item) {
  const variants = item.answerVariants;
  if (!variants || typeof variants !== 'object' || Array.isArray(variants)) return [];
  const keys = Object.keys(variants).filter(key => typeof variants[key] === 'string' && variants[key]);
  if (!keys.length) return [];
  const options = [...new Set([...versionLabels.keys(), ...keys])].map(key => ({
    key, label: versionLabels.get(key) || key, text: variants[key] || item.answer || ''
  }));
  if (item.answer && !options.some(option => option.text === item.answer)) {
    let key = 'original';
    while (Object.hasOwn(variants, key)) key += '_';
    options.push({ key, label: '元の回答', text: item.answer });
  }
  return options;
}

export function findMatch(item, query, preferred = 'full') {
  const needle = normalize(query);
  if (!needle) return null;
  const number = /^q(\d+)$/.exec(needle);
  if (number && Number(number[1]) === item.number) {
    return { field: 'number', label: '質問番号' };
  }
  const hit = text => typeof text === 'string' && normalize(text).includes(needle);
  if (hit(item.question)) return { field: 'question', label: '質問', text: item.question };
  if (hit(item.questionZh)) return { field: 'translation', label: '中国語訳', text: item.questionZh };

  const options = answerOptions(item);
  const selected = options.find(option => option.key === preferred);
  const answer = selected && hit(selected.text) ? selected : options.find(option => hit(option.text));
  if (answer) return { field: 'answer', variant: answer.key, label: answer.label, text: answer.text };
  if (hit(item.answer)) return { field: 'answer', label: '回答例', text: item.answer };
  if (hit(item.outline)) return { field: 'outline', label: 'キーワード', text: item.outline };
  const tag = Array.isArray(item.tags) && item.tags.find(hit);
  return tag ? { field: 'tag', label: 'タグ', text: tag } : null;
}

export function matches(item, query) {
  return !normalize(query) || Boolean(findMatch(item, query));
}

const segmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

function sourceSegments(text) {
  if (segmenter) return segmenter.segment(text);
  let index = 0;
  return Array.from(text, segment => {
    const result = { segment, index };
    index += segment.length;
    return result;
  });
}

// Keep original source ranges when compatibility characters expand, a composed
// Japanese character contains multiple code points, or whitespace is collapsed.
function normalizedRanges(text) {
  let compatible = '';
  const compatibleRanges = [];
  for (const { segment, index } of sourceSegments(text)) {
    const normalized = segment.normalize('NFKC');
    compatible += normalized;
    for (let unit = 0; unit < normalized.length; unit += 1) {
      compatibleRanges.push({ start: index, end: index + segment.length });
    }
  }
  const folded = compatible.toLowerCase();
  const foldedRanges = [];
  let sourceIndex = 0;
  for (const point of compatible) {
    const range = compatibleRanges[sourceIndex];
    for (let unit = 0; unit < point.toLowerCase().length; unit += 1) foldedRanges.push(range);
    sourceIndex += point.length;
  }
  let normalized = '';
  const ranges = [];
  for (let index = 0; index < folded.length; index += 1) {
    const character = /\s/.test(folded[index]) ? ' ' : folded[index];
    const range = foldedRanges[index];
    if (character === ' ' && normalized.endsWith(' ')) {
      ranges[ranges.length - 1].end = range.end;
      continue;
    }
    normalized += character;
    ranges.push({ ...range });
  }
  return { normalized, ranges };
}

export function highlight(value, query) {
  const text = String(value ?? '');
  const needle = normalize(query);
  if (!needle || !normalize(text).includes(needle)) return escapeHtml(text);
  const { normalized, ranges } = normalizedRanges(text);
  const matches = [];
  let cursor = 0;
  for (let index; (index = normalized.indexOf(needle, cursor)) !== -1; cursor = index + needle.length) {
    const start = ranges[index].start;
    const end = ranges[index + needle.length - 1].end;
    const previous = matches[matches.length - 1];
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else matches.push({ start, end });
  }
  cursor = 0;
  let html = '';
  for (const { start, end } of matches) {
    html += escapeHtml(text.slice(cursor, start)) + '<mark>' + escapeHtml(text.slice(start, end)) + '</mark>';
    cursor = end;
  }
  return html + escapeHtml(text.slice(cursor));
}

// Build the excerpt from original characters, even when NFKC changes their width or count.
export function matchExcerpt(text, query) {
  const needle = normalize(query);
  const { normalized, ranges } = normalizedRanges(text);
  const offset = normalized.indexOf(needle);
  if (!needle || offset < 0) return '';
  const start = ranges[offset].start;
  const end = ranges[offset + needle.length - 1].end;
  const left = ranges[Math.max(0, offset - 16)].start;
  const right = ranges[Math.min(ranges.length - 1, offset + needle.length - 1 + 24)].end;
  return (left > 0 ? '…' : '') + escapeHtml(text.slice(left, start))
    + '<mark>' + escapeHtml(text.slice(start, end)) + '</mark>'
    + escapeHtml(text.slice(end, right)) + (right < text.length ? '…' : '');
}
