import { HOST_ID_RE } from "../../shared/hostid";
import { PathRules } from "../../shared/PathRules";
import { isObject } from "../../shared/requests";
import { parseAnswer, parseCommand } from "../provisioner";
import type { ProvisionerAnswer } from "../provisioner";
import { MAX_OUTPUT, NOT_STARTED, RUN_TIMEOUT_MS, TIMED_OUT, TIMEOUT_CODE } from "../sshrunner";
import type { SshRun, SshRunner } from "../sshrunner";
import { NodeError } from "./NodeError";

// The hub side of a maintenance run: the check of the command and of the answer. `ssh/sshrunner.ts` holds the `ssh`
// child process, which runs on the hub machine for the host `local` and on the maintenance node for any other host.

const MAX_DETAIL = 200;
const NO_SSH = "the hub has no ssh program: install the OpenSSH client on the hub machine";

/** One line of at most 200 characters, with no control characters. */
function oneLine(text: string): string {
  return text
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim()
    .slice(0, MAX_DETAIL);
}

/** The text of a run that failed: the error line of the script, or the first line that ssh wrote. */
function failureText(code: number, stderr: string): string {
  const lines = stderr.split("\n").map((line) => oneLine(line));
  const scripted = lines.map((line) => /^error ([a-z-]{1,40}) (.+)$/.exec(line)).find((match) => match !== null);
  if (scripted) return oneLine(`the script failed (exit ${code}): ${scripted[1]}: ${scripted[2]}`);
  const first = lines.find((line) => line !== "");
  return oneLine(first ? `ssh exited with code ${code}: ${first}` : `ssh exited with code ${code}`);
}

/** The config file is on the machine of the maintenance node, which can have the paths of either system. */
const isAbsolute = (file: string): boolean =>
  PathRules.for("linux").isAbsolute(file) || PathRules.for("win32").isAbsolute(file);

/** Throws a `NodeError` for a command that the script does not have, and for grant files that ssh must not get. */
function requireValidRun(config: string, targetId: string, command: string): void {
  if (parseCommand(command) === undefined) throw new NodeError("the command is not valid");
  if (!HOST_ID_RE.test(targetId) || !isAbsolute(config)) throw new NodeError("the grant files are not valid");
}

/**
 * Runs one command of the provisioner script and gives its parsed answer. Every failure is a `NodeError` with one short
 * line: no ssh, a timeout, an exit code other than 0, or a code 0 with an answer that does not parse.
 */
export async function runProvisioner(
  runner: SshRunner,
  config: string,
  targetId: string,
  command: string,
): Promise<ProvisionerAnswer> {
  requireValidRun(config, targetId, command);
  let result: SshRun;

  try {
    result = await runner(config, targetId, command, RUN_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof NodeError) throw error;
    throw new NodeError(oneLine(`ssh could not run: ${error instanceof Error ? error.message : String(error)}`));
  }

  requireGoodRun(result);
  const answer = parseAnswer(result.stdout);
  if (!answer) throw new NodeError("the script gave no valid answer");
  return answer;
}

/** Throws a `NodeError` with one short line when the run did not start, timed out or exited with a code other than 0. */
function requireGoodRun(result: { code: number; stderr: string }): void {
  const own = result.stderr.trim();
  if (result.code === 127 && own === NOT_STARTED) throw new NodeError(NO_SSH);
  if (result.code === TIMEOUT_CODE && own === TIMED_OUT)
    throw new NodeError("the run on the target took longer than 15 seconds");
  if (result.code !== 0) throw new NodeError(failureText(result.code, result.stderr));
}

const outputOf = (value: unknown): string => (typeof value === "string" ? value.slice(0, MAX_OUTPUT) : "");

/** Throws a `NodeError` when the node has no run route, or when it refused the run. */
function requireRunAnswer(node: string, status: number, error: unknown): void {
  // An unknown grant is a 404 too, with a text of its own. The text of an unknown path is "not found".
  if (status === 404 && error === "not found")
    throw new NodeError(`the node ${node} is too old to run maintenance: update it first`);
  if (status !== 200) throw new NodeError(oneLine(`the node ${node} refused the run: ${String(error)}`));
}

/**
 * The run of `POST /api/ssh/grants/:id/run`, from the answer of the node. It throws a `NodeError` for a node that gave
 * no run: one without an `ssh` program, one that is too old for the route, or one that refused.
 */
export function readNodeRun(node: string, reply: { status: number; body: unknown }): SshRun {
  const body = isObject(reply.body) ? reply.body : {};
  requireRunAnswer(node, reply.status, body.error);
  if (typeof body.code !== "number") throw new NodeError(`the node ${node} gave no valid answer`);
  const stderr = outputOf(body.stderr);
  if (body.code === 127 && stderr.trim() === NOT_STARTED)
    throw new NodeError(`the node ${node} has no ssh program: install the OpenSSH client on that machine`);
  return { code: body.code, stdout: outputOf(body.stdout), stderr };
}
