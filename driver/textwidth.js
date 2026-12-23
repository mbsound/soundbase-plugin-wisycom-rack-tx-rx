// Lining text up on a card.
//
// SoundBase centres each row of a card and draws it in the system font, whose letters differ in width. Rows
// start at the same place only when they are equally wide, so shorter rows are filled out at the end with
// spaces of known width. Widths are in thousandths of the font size, for the weight the cards are drawn in;
// a character that is not listed counts as a digit.

const CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 +-/:.()_#&,";
const WIDTHS = [671, 627, 703, 692, 565, 541, 719, 718, 250, 535, 634, 536, 850, 709, 745, 603, 745, 625, 617, 594, 703, 661, 950, 667, 646, 626, 531, 581, 529, 580, 539, 337, 577, 568, 228, 227, 519, 228, 841, 558, 557, 577, 577, 343, 497, 335, 558, 512, 763, 506, 520, 491, 638, 467, 589, 616, 632, 610, 639, 563, 631, 639, 200, 631, 436, 294, 231, 231, 360, 360, 558, 626, 690, 231];
const WIDTH = new Map([...CHARS].map((c, i) => [c, WIDTHS[i]]));
const OTHER = 631;

// spaces that are kept at the end of a line, widest first: figure, en, three-per-em, four-per-em, six-per-em, thin, hair
const FILLERS = [['\u2007', 631], ['\u2002', 500], ['\u2004', 333], ['\u2005', 250], ['\u2006', 166], ['\u2009', 100], ['\u200a', 50]];

/** The width of a text, in thousandths of the font size. */
export function textWidth(text) {
  let w = 0;
  for (const c of String(text)) w += WIDTH.get(c) ?? OTHER;
  return w;
}

/** The spaces that fill `width` (thousandths of the font size), to within a hair space. */
export function filler(width) {
  let out = '', left = width;
  for (const [space, w] of FILLERS) {
    while (left >= w) { out += space; left -= w; }
  }
  return out;
}

/** The texts, each filled out at the end to the width of the widest. */
export function sameWidth(texts) {
  const widths = texts.map(textWidth);
  const widest = Math.max(...widths);
  return texts.map((t, i) => t + filler(widest - widths[i]));
}
