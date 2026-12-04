// Splits a shell command into colored pieces. The CodeMirror shell parser is loaded by import(), so it is not part of the
// first page load. The pieces are plain text: the caller writes them as text nodes, never as HTML.

export type Piece = { text: string; cls?: string };

export async function highlightShell(code: string): Promise<Piece[]> {
  const [{ StreamLanguage }, { shell }, { classHighlighter, highlightTree }] = await Promise.all([
    import("@codemirror/language"),
    import("@codemirror/legacy-modes/mode/shell"),
    import("@lezer/highlight"),
  ]);
  const pieces: Piece[] = [];
  let end = 0;

  highlightTree(StreamLanguage.define(shell).parser.parse(code), classHighlighter, (from, to, cls) => {
    if (from > end) pieces.push({ text: code.slice(end, from) });
    pieces.push({ text: code.slice(from, to), cls });
    end = to;
  });
  if (end < code.length) pieces.push({ text: code.slice(end) });

  return pieces;
}
