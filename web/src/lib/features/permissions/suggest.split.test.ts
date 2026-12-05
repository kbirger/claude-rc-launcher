import { expect, test } from "vitest";
import type { BlockedCall } from "./api";
import { bashParts, suggestRules } from "./suggest";

// These tests pin how a shell command line is split into commands, and some more cases of the suggestions.

const SPLITS: [string, string[]][] = [
  ["a && b", ["a", "b"]],
  ["a || b", ["a", "b"]],
  ["a ; b", ["a", "b"]],
  ["a | b", ["a", "b"]],
  ["a & b", ["a", "b"]],
  ["a &\nb", ["a", "b"]],
  ["a\nb", ["a", "b"]],
  ["a 2>&1", ["a 2>&1"]],
  ["a >&2", ["a >&2"]],
  ["a &>f", ["a &>f"]],
  ["a &&b", ["a", "b"]],
  ["a||b", ["a", "b"]],
  ["a|||b", ["a", "b"]],
  ["echo 'a;b' && c", ["echo 'a;b'", "c"]],
  ['echo "a;b" && c', ['echo "a;b"', "c"]],
  ["echo 'a\\' ; b", ["echo 'a\\'", "b"]],
  ['echo "a\\"b;c" ; d', ['echo "a\\"b;c"', "d"]],
  ['echo "a\\', ['echo "a\\']],
  ["echo a\\", ["echo a\\"]],
  ["echo a\\;b ; c", ["echo a\\;b", "c"]],
  ["echo 'unterminated ; x", ["echo 'unterminated ; x"]],
  ['echo "unterminated ; x', ['echo "unterminated ; x']],
  ["  a  ;  ;  b  ", ["a", "b"]],
  [";;", []],
  ["a <&3 ; b", ["a <&3", "b"]],
  ["a >& b", ["a >& b"]],
  ["x=1 y ; z", ["x=1 y", "z"]],
  ["git status && git commit -m 'm; n'", ["git status", "git commit -m 'm; n'"]],
  ["a\\&b", ["a\\&b"]],
  ["a '\\' b ; c", ["a '\\' b", "c"]],
  ['a "\\\\" b ; c', ['a "\\\\" b', "c"]],
  ["'a' ; \"b\"", ["'a'", '"b"']],
];

test.each(SPLITS)("bashParts splits %j", (command, parts) => {
  expect(bashParts(command)).toEqual(parts);
});

const call = (tool: string, input: Record<string, unknown>): BlockedCall => ({
  id: "1",
  at: "2026-12-04T10:00:00Z",
  tool,
  input,
  reason: "needs_approval",
  text: "",
});
const raws = (item: BlockedCall) => suggestRules(item).map((suggestion) => suggestion.raw);

test("the same command twice gives each rule once", () => {
  expect(raws(call("Bash", { command: "ls -l ; ls -l" }))).toEqual(["Bash(ls -l)", "Bash(ls *)"]);
});

test("a part with a prefix gives the exact rule and then the prefix rule", () => {
  expect(raws(call("Bash", { command: "git status -s && npm run build" }))).toEqual([
    "Bash(git status -s)",
    "Bash(git status *)",
    "Bash(npm run build)",
    "Bash(npm run *)",
  ]);
});

test("a git part whose second word is an option has no prefix rule", () => {
  expect(raws(call("Bash", { command: "git -C x status" }))).toEqual(["Bash(git -C x status)"]);
});

test("a Bash call with no command text gives nothing", () => {
  expect(raws(call("Bash", { command: 5 }))).toEqual([]);
  expect(raws(call("Bash", {}))).toEqual([]);
});

test("a command with a star keeps one broad exact rule with a note", () => {
  const [first] = suggestRules(call("Bash", { command: "rm *.log" }));
  expect(first).toMatchObject({ raw: "Bash(rm *.log)", broad: true });
  expect(first?.note).toContain("Contains *");
});

test("a WebFetch with a URL that cannot be read, or has no host, gives the bare tool", () => {
  expect(raws(call("WebFetch", { url: "not a url" }))).toEqual(["WebFetch"]);
  expect(raws(call("WebFetch", { url: "file:///etc/passwd" }))).toEqual(["WebFetch"]);
  expect(raws(call("WebFetch", {}))).toEqual(["WebFetch"]);
});

test("a file tool without a path gives nothing", () => {
  expect(raws(call("Edit", {}))).toEqual([]);
  expect(raws(call("Edit", { file_path: "" }))).toEqual([]);
  expect(raws(call("Edit", { file_path: 5 }))).toEqual([]);
});
