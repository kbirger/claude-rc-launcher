import { renderSkill } from "../../ssh";

// The Claude Code skill that teaches a session how to ask for one command as root. A node deploys it into the skills
// folder of each user whose instance has sudo requests on, in the same way as the `ssh-access` skill. A Windows node
// deploys its own text: the command runs as SYSTEM through the elevate service.

/** The skill folder of the sudo skill. */
export const SUDO_SKILL_DIR = "sudo-access";

/** The kind of node that a text of the skill is for. */
export type SkillPlatform = "linux" | "windows";

const FRONTMATTER = `---
name: sudo-access
description: Use this when a command needs root rights on this machine, or when a plain \`sudo\` fails or asks for a password. This instance has no sudo rights of its own and must not try to get them. The skill explains how to ask the owner to approve one command as root.
---
`;

const WINDOWS_FRONTMATTER = `---
name: sudo-access
description: Use this when a command needs administrator rights on this Windows machine, or when a command fails with "access is denied". This instance has no administrator rights of its own and must not try to get them. The skill explains how to ask the owner to approve one command that runs as SYSTEM.
---
`;

/** One row of the message table: the message cell, what it means, and the only kind of node that has it. */
type MessageRow = readonly [cell: string, meaning: string, only?: SkillPlatform];

const ASK_AGAIN = "Ask again only if the owner agrees.";

const MESSAGE_ROWS: readonly MessageRow[] = [
  ["`waiting for approval: <link>`", "The request is open. The owner has not answered yet. Wait."],
  ["`the owner refused`", "The owner refused the command. Report it and stop. Do not ask again."],
  ["`the request expired`", `The owner did not answer in time. Report it. ${ASK_AGAIN}`],
  ["`no answer from the hub`", "The hub did not answer in 11 minutes. Report it and stop."],
  [
    "`the hub connection was lost`",
    `The hub restarted, or the node lost its link to the hub. The request is gone. ${ASK_AGAIN}`,
  ],
  ["`the hub restarted`", `The hub restarted. The request is gone. ${ASK_AGAIN}`],
  ["`the node went offline`", `The hub lost its link to the node. The request is gone. ${ASK_AGAIN}`],
  [
    "`the node closed the connection`",
    `The node stopped, or the owner changed a setting of this instance while the request waited. The request is gone. ${ASK_AGAIN}`,
  ],
  [
    "`cannot reach the SSH control socket <path>: <error>`",
    "The node does not serve the socket of this instance now. Tell the owner.",
    "linux",
  ],
  [
    "`cannot reach the SSH control pipe <path>: <error>`",
    "The node does not serve its control pipe now. Tell the owner.",
    "windows",
  ],
  [
    "`sudo requests are off for this instance`",
    "The node has sudo requests off in the settings of this instance. Tell the owner to turn them on.",
  ],
  [
    "`this session has no link to its node: the variable CLAUDE_RC_SSH_CONTROL is not set. ...`",
    "The session has no control socket. The instance has sudo requests off, or it started before the owner turned them on. Tell the owner to turn them on and restart the instance.",
  ],
  ["`sudo requests are not set up on this node`", "This is a problem on the side of the owner. Tell the owner."],
  [
    "`this user may not run the sudo helper: ask the owner to run claude-rc-launcher elevate install with --user <name>`",
    "The sudoers file has no line for this user. Nothing went to the owner. Give the message to the owner.",
    "linux",
  ],
  ["`sudo approval is not set up on the hub`", "This is a problem on the side of the owner. Tell the owner."],
  ["`the request is not valid`", "The hub refused the request. The clock of the node can be wrong. Tell the owner."],
  ["`the sign-in link could not be made`", "The hub could not reach authentik. Tell the owner."],
  ["`the link could not be sent to the node`", "The hub could not give the link to the node. Tell the owner."],
  ["`the sign-in failed`", "The approval sign-in of the owner failed. Tell the owner."],
  [
    "`the node did not take the ticket`",
    "The owner approved, but the hub could not give the ticket to the node. Nothing ran. Tell the owner.",
  ],
  ["`the node sent a bad answer`", "Nothing ran. Tell the owner."],
  [
    "`the ticket does not match this request`",
    "The node gave a ticket for another request. Nothing ran. Tell the owner.",
  ],
  ["`the instance stopped sudo requests`", "The owner turned sudo requests off while the request waited. Stop."],
  ["`claude-rc-elevate gave an answer that is not a request`", "The helper on the node is broken. Tell the owner."],
  ["`claude-rc-elevate: program not found: <name>`", "The program is not on the fixed PATH. Use its absolute path."],
  [
    "`claude-rc-elevate: a batch file cannot run directly: name cmd.exe and pass the file with /c`",
    "Nothing went to the owner. Ask for `cmd.exe /c <the file>` instead.",
    "windows",
  ],
  [
    "`claude-rc-elevate: only .exe programs can run: <name>`",
    "Nothing went to the owner. Name the `.exe` file that runs the program, for example `cmd.exe /c` or `powershell`.",
    "windows",
  ],
  [
    "`claude-rc-elevate: program: <path> can be written by a user other than root (...)`",
    "The program, or a folder above it, can be written by a user other than root. Nothing ran. Use a program that root owns.",
    "linux",
  ],
  [
    "`program: ...`, `folder: ...`",
    "The program, or a folder above it, has another owner or can be written by an account other than SYSTEM, Administrators or TrustedInstaller. Nothing ran. Use a program in an admin-only folder.",
    "windows",
  ],
  [
    "`claude-rc-elevate: the command is too long: ...`",
    "The request is over 5632 bytes. Shorten the command or the script, or split the work into steps.",
  ],
  [
    "`cannot read the script <file>: ...`, `the script <file> is not UTF-8 text`, `the script <file> holds a NUL byte`, `the script <file> is empty`",
    "The file of `--script` cannot be used. Fix the file. Nothing went to the owner.",
    "linux",
  ],
  ["`claude-rc-elevate: config: ...`", "The helper cannot read its settings. Tell the owner."],
  [
    "`claude-rc-elevate: ticket: ...`",
    "The helper refused the ticket after the approval. Nothing ran. Report the message to the owner. Do not ask again in a loop.",
    "linux",
  ],
  [
    "`ticket: ...`",
    "The elevate service refused the ticket after the approval. Nothing ran. Report the message to the owner. Do not ask again in a loop.",
    "windows",
  ],
  [
    "`caller: ...`",
    "The elevate service does not know the account of this session. Nothing ran. Tell the owner.",
    "windows",
  ],
  [
    "`a console is not supported: redirect the output`",
    "The output of `claude-rc sudo` is a console. Nothing ran. Run it with its output going to a file or a pipe, as the Bash tool does.",
    "windows",
  ],
  [
    "`this process has no stdout or stderr handle: redirect the output to a file`",
    "Nothing ran. Run `claude-rc sudo` with its output going to a file or a pipe.",
    "windows",
  ],
  [
    "`cannot write the audit record: ...`",
    "The elevate service cannot write to the event log. Nothing ran. Tell the owner.",
    "windows",
  ],
  [
    "`the elevate service closed the connection without an answer`, `the connection to the elevate service failed: ...`, `the elevate service sent a bad answer`",
    "The elevate service stopped or broke while the command ran. The command can have run in part. Tell the owner.",
    "windows",
  ],
  ["`sudo: a password is required`", "The sudoers line for this user is gone. Nothing ran. Tell the owner.", "linux"],
  [
    "`claude-rc sudo works only on Linux and Windows nodes`",
    "This node is neither a Linux nor a Windows node. Root commands are not available here.",
  ],
];

/** The message table for one kind of node. */
function messageTable(platform: SkillPlatform): string {
  const rows = MESSAGE_ROWS.filter(([, , only]) => only === undefined || only === platform);
  const lines = rows.map(([cell, meaning]) => `| ${cell} | ${meaning} |`);
  return ["| Message | What it means and what to do |", "| --- | --- |", ...lines].join("\n");
}

const BODY = `# Root commands with the approval of the owner

You have no sudo rights. The owner approves each root command on a phone, one command at a time. Use \`claude-rc sudo\` and never plain \`sudo\`. Plain \`sudo\` fails and must not be tried again.

## Steps

1. Decide the full command first. Ask for it once. Run \`claude-rc sudo --reason "<why>" -- <program> <arguments>\`, or \`--script <file>\` for a script (see Scripts). Add \`--runas <user>\` to run it as another user. The default is root.
2. The command prints \`waiting for approval: <link>\` on stderr and waits for the owner. It can wait for many minutes. Run it in the background with the run_in_background option of the Bash tool. Tell the owner in plain words that a command is waiting for approval. Give the link and the command.
3. After the owner approves, the command runs on the node. Its output comes on stdout. The exit code of \`claude-rc sudo\` is the exit code of the command. Read both when it ends.
4. When the command does not run, a message from the table below comes on stderr and the exit code is 1. This is also true for a refusal of the helper or of \`sudo\` after the approval. A wrong call of \`claude-rc sudo\` gives exit code 2 and the usage.

## How the command runs

- The owner sees the argument list that you give and approves exactly that list. Give the whole command at once. A second command needs a second approval.
- The program must be an absolute path or a name that the node finds on its fixed PATH. The command does not use your PATH or your shell.
- The command runs in the folder \`/\`, not in your current folder. Its standard input is \`/dev/null\`, so it cannot ask a question. Give a flag such as \`-y\` for a question that it would ask. Name every file with an absolute path, because a relative path starts at \`/\`.
- The helper refuses a program or a folder that a user other than root can write. This is true for the folder of the program and for each folder above it. Nothing runs. Use a program that root owns, for example one in \`/usr/bin\`.
- The environment is fixed and holds only PATH, HOME, USER, LOGNAME, SHELL and TERM.
- A pipe, a redirect, a glob, a variable or any other shell syntax does not work in a plain argument list. Give \`bash -c '<the whole line>'\` as the command. The owner then sees the shell line as it is.
- The owner approves the argument list only. The contents of files that the command reads or runs are not checked.
- The whole request must be at most 5632 bytes (5.5 KiB), the command and the folder included.

## Scripts

- For more than one line of shell, write the script to a file in your own folder and run \`claude-rc sudo --reason "<why>" --script <file>\`. Do not use \`--\` with \`--script\`. The command puts the whole text of the file into the request as \`/bin/bash -c '<text>'\`. The owner reads every line, with line numbers, on the approval page, and the node runs exactly that text.
- Never ask to run a script file as root, for example \`claude-rc sudo -- /bin/bash ./fix.sh\`. The owner would see only the name of the file, not what it does, and the file can change after the approval. Always use \`--script\`.
- Keep a script short and plain, so that the owner can read it on a phone. Start it with \`set -euo pipefail\`. Do not download and run code inside the script.
- A script over the limit does not fit. Split the work into steps that each make sense alone, and ask for each step. Tell the owner why there are several approvals.

## Rules

- Ask once for each command, with a clear reason. Never retry in a loop and never repeat a refused command.
- Prefer read-only commands. Say so before you ask for a command that changes the system.
- Never try to get root in another way. Never look for passwords, tokens or sudoers files.

## Messages

${messageTable("linux")}
`;

const WINDOWS_BODY = `# Administrator commands with the approval of the owner

You have no administrator rights. The owner approves each command that needs them on a phone, one command at a time. Use \`claude-rc sudo\`. Do not try a UAC prompt or another tool that asks for administrator rights.

## Steps

1. Decide the full command first. Ask for it once. Run \`claude-rc sudo --reason "<why>" -- <program> <arguments>\`.
2. The command prints \`waiting for approval: <link>\` on stderr and waits for the owner. It can wait for many minutes. Run it in the background with the run_in_background option of the Bash tool. Tell the owner in plain words that a command is waiting for approval. Give the link and the command.
3. After the owner approves, the command runs on the node as SYSTEM. Its output goes to the stdout and stderr of \`claude-rc sudo\`. The exit code of \`claude-rc sudo\` is the exit code of the command. Read both when it ends.
4. When the command does not run, a message from the table below comes on stderr and the exit code is 1. This is also true for a refusal of the elevate service after the approval. A wrong call of \`claude-rc sudo\` gives exit code 2 and the usage.

## How the command runs

- The command runs as SYSTEM, the account of Windows with the most rights.
- The node joins the program and the arguments into one command line. The owner sees the program path and the exact command line, and approves exactly that line. Give the whole command at once. A second command needs a second approval.
- The program must be an \`.exe\` file: an absolute path, or a name that the node finds on its fixed PATH. The command does not use your PATH or your shell.
- To run a batch file, give \`cmd.exe /c\` and the file, for example \`claude-rc sudo -- cmd.exe /c C:\\tools\\fix.cmd\`. A pipe, a redirect or two commands in one line need \`cmd.exe /c "<the whole line>"\` too. The owner then sees the line as it is.
- For PowerShell, give \`powershell -NoProfile -Command "<the commands>"\`. Never ask to run a script file by its name. The owner would see only the name of the file, not what it does, and the file can change after the approval. Keep the commands short and plain, so that the owner can read them on a phone.
- The command runs in the \`System32\` folder, not in your current folder. Name every file with an absolute path.
- Its standard input is closed, so it cannot ask a question. Give a flag such as \`/y\` or \`-Force\` for a question that it would ask.
- Its output goes straight to the output of \`claude-rc sudo\`, which must be a file or a pipe. The Bash tool gives a pipe. A console is refused.
- The elevate service refuses a program when an account other than SYSTEM, Administrators or TrustedInstaller owns or can write the program or a folder above it. Nothing runs. Use a program in an admin-only folder, for example one in \`C:\\Windows\\System32\` or under \`C:\\Program Files\`.
- The environment is fixed: the variables of the machine, with PATH, TEMP and TMP set by the node.
- When \`claude-rc sudo\` ends early, for example when you stop it, the command and every process that it started end too.
- The owner approves the command line only. The contents of files that the command reads or runs are not checked.
- The whole request must be at most 5632 bytes (5.5 KiB), the command line included.

## Rules

- Ask once for each command, with a clear reason. Never retry in a loop and never repeat a refused command.
- Prefer read-only commands. Say so before you ask for a command that changes the system.
- Never try to get administrator rights in another way. Never look for passwords or tokens.

## Messages

${messageTable("windows")}
`;

/** The text of the sudo skill for one kind of node, as the node deploys it. */
export function sudoSkill(platform: SkillPlatform): string {
  return platform === "windows" ? renderSkill(WINDOWS_FRONTMATTER, WINDOWS_BODY) : renderSkill(FRONTMATTER, BODY);
}

/** The text of the sudo skill as a Linux node deploys it. */
export const SUDO_SKILL = sudoSkill("linux");
