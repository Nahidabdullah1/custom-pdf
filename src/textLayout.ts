// Shared PDF text layout analysis: word and sentence segmentation plus
// normalized-coordinate hit testing. Used by the text layer and by the
// cross-page selection resolver.

/** One selectable character with its normalized box. */
export type TextChar = {
  ch: string;
  rect: [number, number, number, number];
};

export type PageText = {
  page: number;
  has_text: boolean;
  text: string;
  chars: TextChar[];
};

/** Page size needed to evaluate visual word gaps. */
export type TextPageSize = {
  width: number;
  height: number;
};

export type TextPoint = {
  page: number;
  index: number;
};

/** A selection spanning one or more pages, in reading order. */
export type TextSelection = {
  start: TextPoint;
  end: TextPoint;
  /** Where the user started selecting (kept for Shift+click extension). */
  anchor: TextPoint;
};

export type TextAnalysis = {
  isWordBreak: (left: number, right: number) => boolean;
  wordRange: (index: number) => [number, number];
  wordRangeNear: (index: number) => [number, number];
  sentenceRange: (index: number) => [number, number];
  charIndexAt: (nx: number, ny: number) => number;
};

/** Gap between two characters, as a fraction of font height, that breaks a word. */
const WORD_GAP_RATIO = 0.15;

/** Letters, digits and combining marks form words; punctuation breaks them. */
function isWordChar(ch: string): boolean {
  return /^[\p{L}\p{N}\p{M}]$/u.test(ch);
}

/** Closing marks that stay with the punctuation that ends a sentence. */
const SENTENCE_CLOSERS = new Set(['"', "'", "”", "’", "»", ")", "]", "}"]);

/** Opening marks skipped when looking for the capital that starts a sentence. */
const SENTENCE_OPENERS = new Set(['"', "'", "“", "‘", "«", "(", "["]);

/** Abbreviations whose final period does not end a sentence. */
const SENTENCE_ABBREVIATIONS = new Set([
  "approx",
  "ca",
  "cf",
  "co",
  "corp",
  "dept",
  "dr",
  "ed",
  "eds",
  "eq",
  "eqs",
  "est",
  "fig",
  "figs",
  "figure",
  "figures",
  "inc",
  "jr",
  "ltd",
  "md",
  "mr",
  "mrs",
  "ms",
  "no",
  "nos",
  "p",
  "pp",
  "prof",
  "ref",
  "refs",
  "sec",
  "section",
  "sr",
  "st",
  "table",
  "univ",
  "vol",
  "vols",
  "vs",
  "jan",
  "feb",
  "mar",
  "apr",
  "jun",
  "jul",
  "aug",
  "sep",
  "sept",
  "oct",
  "nov",
  "dec",
]);

/**
 * True when the period at `index` belongs to a number or an abbreviation
 * instead of ending a sentence.
 */
function isSentenceAbbreviation(
  chars: TextChar[],
  index: number,
  isWordBreak: (left: number, right: number) => boolean,
): boolean {
  const previous = index > 0 ? chars[index - 1] : null;
  const next = index < chars.length - 1 ? chars[index + 1] : null;
  // A decimal or section number such as 4.4, 0.012 or 168.55.
  if (previous && next && /^\d$/.test(previous.ch) && /^\d$/.test(next.ch)) {
    return true;
  }
  // Part of an ellipsis or repeated punctuation: only the final mark counts.
  if (previous?.ch === "." || next?.ch === ".") return true;

  let start = index;
  while (start > 0) {
    const ch = chars[start - 1].ch;
    if (!/^[\p{L}\p{N}\p{M}.]$/u.test(ch)) break;
    if (isWordBreak(start - 1, start)) break;
    start--;
  }
  const token = chars
    .slice(start, index)
    .map((char) => char.ch)
    .join("");
  if (!token) return false;
  // Dotted abbreviations: e.g., i.e., U.S., Ph.D.
  if (token.includes(".")) return true;
  // Initials such as J. or M.
  if (/^\p{Lu}$/u.test(token)) return true;
  const lower = token.toLowerCase();
  if (SENTENCE_ABBREVIATIONS.has(lower)) return true;
  if (lower === "al") {
    // "et al." is one abbreviation even though it has a space inside it.
    let previousEnd = start - 1;
    while (previousEnd >= 0 && /^\s$/.test(chars[previousEnd].ch)) {
      previousEnd--;
    }
    if (previousEnd >= 0) {
      let previousStart = previousEnd;
      while (
        previousStart > 0 &&
        isWordChar(chars[previousStart - 1].ch) &&
        !isWordBreak(previousStart - 1, previousStart)
      ) {
        previousStart--;
      }
      const previousWord = chars
        .slice(previousStart, previousEnd + 1)
        .map((char) => char.ch)
        .join("")
        .toLowerCase();
      if (previousWord === "et") return true;
    }
  }
  return false;
}

export function compareTextPoints(a: TextPoint, b: TextPoint): number {
  return a.page !== b.page ? a.page - b.page : a.index - b.index;
}

export function normalizeTextRange(
  a: TextPoint,
  b: TextPoint,
): { start: TextPoint; end: TextPoint } {
  return compareTextPoints(a, b) <= 0
    ? { start: { ...a }, end: { ...b } }
    : { start: { ...b }, end: { ...a } };
}

export function createTextAnalysis(
  chars: TextChar[],
  info: TextPageSize,
): TextAnalysis {
  const charIndexAt = (nx: number, ny: number): number => {
    let best = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let index = 0; index < chars.length; index++) {
      const [x, y, w, h] = chars[index].rect;
      if (
        nx >= x - 0.002 &&
        nx <= x + w + 0.002 &&
        ny >= y - h * 0.4 &&
        ny <= y + h * 1.4
      ) {
        return index;
      }
      const dx = x + w / 2 - nx;
      const dy = y + h / 2 - ny;
      const distance = dx * dx + dy * dy;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = index;
      }
    }
    // Only snap to a character that is close to the pointer (about a line).
    return bestDistance < 0.004 ? best : -1;
  };

  /**
   * True when two consecutive characters are separated by a word break: a
   * line break, whitespace, or a gap between the glyph boxes that is wide
   * relative to the font height. Some PDFs position words with kerning gaps
   * instead of real space glyphs, so the box gap is what tells words apart.
   */
  const isWordBreak = (left: number, right: number): boolean => {
    const a = chars[left];
    const b = chars[right];
    const lineHeight = Math.max(a.rect[3], b.rect[3]);
    if (Math.abs(a.rect[1] - b.rect[1]) > lineHeight * 0.5) return true;
    if (/^\s$/.test(a.ch) || /^\s$/.test(b.ch)) return true;
    const gap = (b.rect[0] - (a.rect[0] + a.rect[2])) * info.width;
    const height = lineHeight * info.height;
    return gap > height * WORD_GAP_RATIO;
  };

  const wordRange = (index: number): [number, number] => {
    if (!isWordChar(chars[index].ch)) return [index, index];
    let from = index;
    let to = index;
    while (
      from > 0 &&
      isWordChar(chars[from - 1].ch) &&
      !isWordBreak(from - 1, from)
    ) {
      from--;
    }
    while (
      to < chars.length - 1 &&
      isWordChar(chars[to + 1].ch) &&
      !isWordBreak(to, to + 1)
    ) {
      to++;
    }
    return [from, to];
  };

  /**
   * Whole word at a character index. If the pointer is on whitespace or
   * punctuation, use the nearest word on that line so word-by-word dragging
   * never selects just a space or half a word.
   */
  const wordRangeNear = (index: number): [number, number] => {
    if (index < 0 || index >= chars.length) return [index, index];
    if (isWordChar(chars[index].ch)) return wordRange(index);
    const line = chars[index].rect[1];
    const lineHeight = chars[index].rect[3];
    const sameLine = (at: number) =>
      Math.abs(chars[at].rect[1] - line) <
      Math.max(chars[at].rect[3], lineHeight) * 0.5;
    let next = index + 1;
    while (next < chars.length && sameLine(next) && !isWordChar(chars[next].ch)) next++;
    if (next < chars.length && sameLine(next)) return wordRange(next);
    let previous = index - 1;
    while (
      previous >= 0 &&
      sameLine(previous) &&
      !isWordChar(chars[previous].ch)
    ) {
      previous--;
    }
    if (previous >= 0 && sameLine(previous)) return wordRange(previous);
    return [index, index];
  };

  /** Visual lines of this page as index ranges, in reading order. */
  const lineRanges: { from: number; to: number; y: number; bottom: number; height: number }[] =
    [];
  {
    let from = 0;
    for (let index = 1; index <= chars.length; index++) {
      const previous = chars[index - 1];
      if (
        index === chars.length ||
        Math.abs(chars[index].rect[1] - previous.rect[1]) > previous.rect[3] * 0.5
      ) {
        lineRanges.push({
          from,
          to: index - 1,
          y: previous.rect[1],
          bottom: previous.rect[1] + previous.rect[3],
          height: previous.rect[3],
        });
        from = index;
      }
    }
  }

  /**
   * Paragraphs as index ranges. A paragraph break is a larger vertical gap
   * than the page's normal line pitch (or lines that go back up the page).
   */
  const paragraphRanges: { from: number; to: number }[] = [];
  if (lineRanges.length > 0) {
    const heights = lineRanges.map((line) => line.height).sort((a, b) => a - b);
    const medianHeight = heights[Math.floor(heights.length / 2)] || 1;
    const pitches: number[] = [];
    for (let i = 1; i < lineRanges.length; i++) {
      const pitch = lineRanges[i].y - lineRanges[i - 1].y;
      if (pitch > 0 && pitch <= medianHeight * 2.5) pitches.push(pitch);
    }
    pitches.sort((a, b) => a - b);
    const normalPitch =
      pitches.length > 0 ? pitches[Math.floor(pitches.length / 2)] : medianHeight * 1.5;
    const isBreak = (from: number, to: number): boolean => {
      const pitch = lineRanges[to].y - lineRanges[from].y;
      return pitch <= 0 || pitch > normalPitch * 1.35;
    };
    let startLine = 0;
    for (let i = 1; i < lineRanges.length; i++) {
      if (isBreak(i - 1, i)) {
        paragraphRanges.push({
          from: lineRanges[startLine].from,
          to: lineRanges[i - 1].to,
        });
        startLine = i;
      }
    }
    paragraphRanges.push({
      from: lineRanges[startLine].from,
      to: lineRanges[lineRanges.length - 1].to,
    });
  }

  /**
   * Sentences of this page as index ranges. A sentence ends at a full stop,
   * question mark or exclamation mark followed by a space and a capital letter
   * (across line breaks too), or at the end of its paragraph. Periods inside
   * numbers and abbreviations do not end a sentence.
   */
  const sentenceRanges: { from: number; to: number }[] = [];
  if (chars.length > 0) {
    const isSpace = (ch: string) => /^\s$/.test(ch);

    for (const paragraph of paragraphRanges) {
      const terminalEndAt = (index: number): number | null => {
        const ch = chars[index].ch;
        if (ch !== "." && ch !== "!" && ch !== "?") return null;
        if (ch === "." && isSentenceAbbreviation(chars, index, isWordBreak)) {
          return null;
        }
        let end = index;
        while (end < paragraph.to && SENTENCE_CLOSERS.has(chars[end + 1].ch)) {
          if (isWordBreak(end, end + 1)) break;
          end++;
        }
        let next = end + 1;
        let sawSpace = false;
        while (next <= paragraph.to && isSpace(chars[next].ch)) {
          sawSpace = true;
          next++;
        }
        // Paragraph end always ends the sentence, punctuation or not.
        if (next > paragraph.to) return end;
        if (!sawSpace && !isWordBreak(end, next)) return null;
        while (next <= paragraph.to && SENTENCE_OPENERS.has(chars[next].ch)) {
          next++;
        }
        if (next > paragraph.to) return end;
        return /^\p{Lu}$/u.test(chars[next].ch) ? end : null;
      };

      let start = paragraph.from;
      for (let index = paragraph.from; index <= paragraph.to; index++) {
        const end = terminalEndAt(index);
        if (end === null) continue;
        let from = start;
        while (from <= end && isSpace(chars[from].ch)) from++;
        let to = end;
        while (to >= from && isSpace(chars[to].ch)) to--;
        if (from <= to) sentenceRanges.push({ from, to });
        start = end + 1;
        index = end;
      }
      let from = start;
      while (from <= paragraph.to && isSpace(chars[from].ch)) from++;
      let to = paragraph.to;
      while (to >= from && isSpace(chars[to].ch)) to--;
      if (from <= to) sentenceRanges.push({ from, to });
    }
  }

  /** Triple-click: the sentence that contains (or is nearest to) the character. */
  const sentenceRange = (index: number): [number, number] => {
    if (sentenceRanges.length === 0) return [index, index];
    const hit = sentenceRanges.find((range) => index >= range.from && index <= range.to);
    if (hit) return [hit.from, hit.to];
    const next = sentenceRanges.find((range) => range.from > index);
    const chosen = next ?? sentenceRanges[sentenceRanges.length - 1];
    return [chosen.from, chosen.to];
  };

  return { isWordBreak, wordRange, wordRangeNear, sentenceRange, charIndexAt };
}
