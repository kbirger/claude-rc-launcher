import { createInterface } from "node:readline/promises";
import { applySetting, publicOrigin } from "./settings";
import type { Parsed } from "./settings";

export interface Io {
  ask(question: string): Promise<string>;
  tty: boolean;
}

/** Whether both streams are terminals. The flag is `undefined` when a stream is not one, although the type says boolean. */
const both = (first: boolean | undefined, second: boolean | undefined): boolean => first === true && second === true;

export function terminalIo(): { io: Io; close: () => void } {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return {
    io: { ask: (item) => rl.question(item), tty: both(process.stdin.isTTY, process.stdout.isTTY) },
    close: () => {
      rl.close();
    },
  };
}

const GROUP_SUFFIX = "-admins";

/** One question about a setting: the text, the value that an empty answer keeps, and how an answer changes the settings. */
interface Question {
  label: string;
  current: (parsed: Parsed) => string;
  /** Changes the settings by the answer. It throws a plain message for an answer that is not valid. */
  apply: (parsed: Parsed, value: string) => Parsed;
  /** An empty answer is fine, also when there is no value yet. */
  optional?: boolean;
}

/** A question about one setting key. The key checks the answer. */
const settingQuestion = (
  label: string,
  key: string,
  current: (parsed: Parsed) => string,
  optional = false,
): Question => ({
  label,
  current,
  optional,
  apply: (parsed, value) => ({ ...parsed, settings: applySetting(parsed.settings, key, value) }),
});

const groupPrefix = (parsed: Parsed): string =>
  parsed.settings.adminGroup.endsWith(GROUP_SUFFIX)
    ? parsed.settings.adminGroup.slice(0, -GROUP_SUFFIX.length)
    : parsed.settings.adminGroup;

/** The questions before the one about sudo, in the order that the operator sees them. */
const SETTING_QUESTIONS: Question[] = [
  {
    label: "Public URL of the hub",
    current: (parsed) => parsed.publicUrl,
    apply: (parsed, value) => ({ ...parsed, publicUrl: publicOrigin(value) }),
  },
  settingQuestion("Slug of the web application", "WEB_SLUG", (parsed) => parsed.settings.webApp.slug),
  settingQuestion("Slug of the CLI application", "CLI_SLUG", (parsed) => parsed.settings.cliApp.slug),
  settingQuestion("Prefix of the three role groups", "GROUP_PREFIX", groupPrefix),
  settingQuestion("Name of the role claim", "CLAIM", (parsed) => parsed.settings.claim),
  settingQuestion("Name of the role scope", "SCOPE", (parsed) => parsed.settings.scope),
  settingQuestion(
    "Username that becomes an admin (optional)",
    "ADMIN_USER",
    (parsed) => parsed.settings.adminUser ?? "",
    true,
  ),
];

const SUDO_SLUG_QUESTION = settingQuestion(
  "Slug of the sudo application",
  "SUDO_SLUG",
  (parsed) => parsed.settings.sudoSlug,
);

/** Whether an empty answer is fine: there is a value to keep, or the question is optional. */
const keepsEmpty = (question: Question, current: string): boolean => current !== "" || question.optional === true;

/**
 * Asks one question. An empty answer keeps the value in brackets. An answer that is not valid asks again.
 * It returns the settings after the answer.
 */
async function askQuestion(io: Io, parsed: Parsed, question: Question): Promise<Parsed> {
  const current = question.current(parsed);
  let note = "";

  for (;;) {
    const answer = (await io.ask(`${note}${question.label}${current ? ` [${current}]` : ""}: `)).trim();
    if (answer === "" && keepsEmpty(question, current)) return parsed;

    if (answer === "") {
      note = "A value is required.\n";
      continue;
    }

    try {
      return question.apply(parsed, answer);
    } catch (error) {
      note = `${(error as Error).message}\n`;
    }
  }
}

/** Asks for the settings that the operator can choose. An empty answer keeps the value in brackets. An invalid answer asks again. */
export async function askSettings(base: Parsed, io: Io): Promise<Parsed> {
  if (!io.tty) throw new Error("--interactive needs a terminal. Pass the settings as flags instead");
  let parsed: Parsed = { ...base };
  for (const question of SETTING_QUESTIONS) parsed = await askQuestion(io, parsed, question);

  const sudo = await yesNo(io, "Set up sudo approval for sessions?", parsed.settings.sudo);
  parsed = { ...parsed, settings: { ...parsed.settings, sudo } };
  return sudo ? askQuestion(io, parsed, SUDO_SLUG_QUESTION) : parsed;
}

/** The answers to a yes or no question. A `Map`, so that a word such as "constructor" is no answer. */
const YES_NO_ANSWERS = new Map([
  ["y", true],
  ["yes", true],
  ["n", false],
  ["no", false],
]);

/** A yes or no question. An empty answer keeps the default, which is the capital letter. Another answer asks again. */
async function yesNo(io: Io, question: string, fallback: boolean): Promise<boolean> {
  let note = "";

  for (;;) {
    const answer = (await io.ask(`${note}${question} ${fallback ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
    if (answer === "") return fallback;
    const choice = YES_NO_ANSWERS.get(answer);
    if (choice !== undefined) return choice;
    note = "Answer y or n.\n";
  }
}
