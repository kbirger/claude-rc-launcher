// The control characters (\p{Cc}: U+0000 to U+001F and U+007F to U+009F), the line and paragraph separators, and the
// zero-width and bidi characters.
const CONTROL = /[\p{Cc}\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** Plain text for a notification: control, bidi and zero-width characters (newlines too) become spaces, and the text is cut to `max` characters, never inside a surrogate pair. */
export function plain(text: string, max: number): string {
  return Array.from(text.replace(CONTROL, " ")).slice(0, max).join("");
}
