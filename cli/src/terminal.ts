import readline from "node:readline/promises";
import { Writable } from "node:stream";

/** Asks on the terminal and shows nothing of what is typed. */
export async function readHidden(prompt: string): Promise<string> {
  let muted = false;
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      if (!muted) process.stderr.write(chunk);
      done();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });

  try {
    const answer = rl.question(prompt);
    muted = true;
    return await answer;
  } finally {
    rl.close();
    process.stderr.write("\n");
  }
}

/** Runs a program with `stdin` as its input. Its output is not kept: only the error text is. */
export async function runProgram(
  argv: string[],
  stdin: string,
): Promise<{ code: number; stderr: string; stdout: string }> {
  const child = Bun.spawn(argv, { stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  // The first 4096 characters of stdout are kept: the first line is the answer of an install script.
  return { code, stderr, stdout: stdout.slice(0, 4096) };
}
