import { renderSkill } from "../../ssh";

// The Claude Code skill that teaches a session how to ask for one command as root. A node deploys it into the skills
// folder of each user whose instance has sudo requests on, in the same way as the `ssh-access` skill.

/** The skill folder of the sudo skill. */
export const SUDO_SKILL_DIR = "sudo-access";

const FRONTMATTER = `---
name: sudo-access
description: Use this when a command needs root rights on this machine, or when a plain \`sudo\` fails or asks for a password. This instance has no sudo rights of its own and must not try to get them. The skill explains how to ask the owner to approve one command as root.
---
`;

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

| Message | What it means and what to do |
| --- | --- |
| \`waiting for approval: <link>\` | The request is open. The owner has not answered yet. Wait. |
| \`the owner refused\` | The owner refused the command. Report it and stop. Do not ask again. |
| \`the request expired\` | The owner did not answer in time. Report it. Ask again only if the owner agrees. |
| \`no answer from the hub\` | The hub did not answer in 11 minutes. Report it and stop. |
| \`the hub connection was lost\` | The hub restarted, or the node lost its link to the hub. The request is gone. Ask again only if the owner agrees. |
| \`the hub restarted\` | The hub restarted. The request is gone. Ask again only if the owner agrees. |
| \`the node went offline\` | The hub lost its link to the node. The request is gone. Ask again only if the owner agrees. |
| \`the node closed the connection\` | The node stopped, or the owner changed a setting of this instance while the request waited. The request is gone. Ask again only if the owner agrees. |
| \`cannot reach the SSH control socket <path>: <error>\` | The node does not serve the socket of this instance now. Tell the owner. |
| \`sudo requests are off for this instance\` | The node has sudo requests off in the settings of this instance. Tell the owner to turn them on. |
| \`this session has no link to its node: the variable CLAUDE_RC_SSH_CONTROL is not set. ...\` | The session has no control socket. The instance has sudo requests off, or it started before the owner turned them on. Tell the owner to turn them on and restart the instance. |
| \`sudo requests are not set up on this node\` | This is a problem on the side of the owner. Tell the owner. |
| \`this user may not run the sudo helper: ask the owner to run claude-rc-launcher elevate install with --user <name>\` | The sudoers file has no line for this user. Nothing went to the owner. Give the message to the owner. |
| \`sudo approval is not set up on the hub\` | This is a problem on the side of the owner. Tell the owner. |
| \`the request is not valid\` | The hub refused the request. The clock of the node can be wrong. Tell the owner. |
| \`the sign-in link could not be made\` | The hub could not reach authentik. Tell the owner. |
| \`the link could not be sent to the node\` | The hub could not give the link to the node. Tell the owner. |
| \`the sign-in failed\` | The approval sign-in of the owner failed. Tell the owner. |
| \`the node did not take the ticket\` | The owner approved, but the hub could not give the ticket to the node. Nothing ran. Tell the owner. |
| \`the node sent a bad answer\` | Nothing ran. Tell the owner. |
| \`the ticket does not match this request\` | The node gave a ticket for another request. Nothing ran. Tell the owner. |
| \`the instance stopped sudo requests\` | The owner turned sudo requests off while the request waited. Stop. |
| \`claude-rc-elevate gave an answer that is not a request\` | The helper on the node is broken. Tell the owner. |
| \`claude-rc-elevate: program not found: <name>\` | The program is not on the fixed PATH. Use its absolute path. |
| \`claude-rc-elevate: program: <path> can be written by a user other than root (...)\` | The program, or a folder above it, can be written by a user other than root. Nothing ran. Use a program that root owns. |
| \`claude-rc-elevate: the command is too long: ...\` | The request is over 5632 bytes. Shorten the command or the script, or split the work into steps. |
| \`cannot read the script <file>: ...\`, \`the script <file> is not UTF-8 text\`, \`the script <file> holds a NUL byte\`, \`the script <file> is empty\` | The file of \`--script\` cannot be used. Fix the file. Nothing went to the owner. |
| \`claude-rc-elevate: config: ...\` | The helper cannot read its settings. Tell the owner. |
| \`claude-rc-elevate: ticket: ...\` | The helper refused the ticket after the approval. Nothing ran. Report the message to the owner. Do not ask again in a loop. |
| \`sudo: a password is required\` | The sudoers line for this user is gone. Nothing ran. Tell the owner. |
| \`claude-rc sudo works only on Linux and Windows nodes\` | This node is neither a Linux nor a Windows node. Root commands are not available here. |
`;

/** The text of the sudo skill as the node deploys it. */
export const SUDO_SKILL = renderSkill(FRONTMATTER, BODY);
