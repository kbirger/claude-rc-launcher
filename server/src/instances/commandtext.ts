/**
 * Names the tool behind an exit 127. `cmd` is the command that ran. When a user switch wrapped the tool, `cmd` names the
 * switch program. Such a program, setpriv for example, exits 127 too when it cannot exec its target. A spawn failure of
 * the switch program itself has other text.
 */
export function missingTool(cmd: string, stderr: string, tool: string): string {
  const name = cmd.split("/").pop() ?? cmd;
  return name !== tool && /failed to execute/i.test(stderr) ? tool : name;
}

/** The first line of the text that is not blank, trimmed. An empty string when there is none. */
export const firstLine = (text: string) =>
  text
    .split("\n")
    .map((part) => part.trim())
    .find(Boolean) ?? "";
