import { expect, test } from "vitest";
import { highlightShell } from "./shellhighlight";

test("the pieces add up to the command, and some have a color", async () => {
  const code = 'if true; then\n  echo "a <b>" # note\nfi';
  const pieces = await highlightShell(code);
  expect(pieces.map((piece) => piece.text).join("")).toBe(code);
  expect(pieces.find((piece) => piece.text === "if")?.cls).toContain("tok-keyword");
  expect(pieces.find((piece) => piece.text === "# note")?.cls).toContain("tok-comment");
});
