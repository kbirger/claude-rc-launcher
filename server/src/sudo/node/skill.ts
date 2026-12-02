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

1. Decide the full command first. Ask for it once. Run \`claude-rc sudo --reason "<why>" -- <program> <arguments>\`. Add \`--runas <user>\` to run it as another user. The default is root.
2. The command prints \`waiting for approval: <link>\` on stderr and waits for the owner. It can wait for many minutes. Run it in the background with the run_in_background option of the Bash tool. Tell the owner in plain words that a command is waiting for approval. Give the link and the command.
3. After the owner approves, the command runs on the node. Its output comes on stdout. The exit code of \`claude-rc sudo\` is the exit code of the command. Read both when it ends.

## How the command runs

- The owner sees the argument list that you give and approves exactly that list. Give the whole command at once. A second command needs a second approval.
- The program must be an absolute path or a name that the node finds on its fixed PATH. The command does not use your PATH or your shell.
- The command runs in the current folder. The environment is fixed and holds only PATH, HOME, USER, LOGNAME, SHELL and TERM.
- A pipe, a redirect, a glob, a variable or any other shell syntax does not work in a plain argument list. Give \`bash -c '<the whole line>'\` as the command. The owner then sees the shell line as it is.
- The owner approves the argument list only. The contents of files that the command reads or runs are not checked.
- The whole command must be shorter than 4096 bytes. Put a long script into a file and run the file.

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
| \`no answer from the hub\` | The hub did not answer. Report it and stop. |
| \`sudo requests are off for this instance\` | Tell the owner to turn on sudo requests for this instance. |
| \`sudo requests are not set up on this node\` | This is a problem on the side of the owner. Tell the owner. |
| \`sudo approval is not set up on the hub\` | This is a problem on the side of the owner. Tell the owner. |
| \`the sign-in failed\` | The approval sign-in of the owner failed. Tell the owner. |
| \`the instance stopped sudo requests\` | The owner turned sudo requests off while the request waited. Stop. |
| \`the node went offline\` | The node lost its link to the hub. The request is gone. Ask again only if the owner agrees. |
| \`the hub restarted\` | The hub restarted. The request is gone. Ask again only if the owner agrees. |
| \`the requester is gone\` | The request ended because the instance that asked was gone. Stop. |
| \`program not found: <name>\` | The program is not on the fixed PATH. Use its absolute path. |
| \`the command is too long: ...\` | The command is over 4096 bytes. Shorten it or put it into a file. |
| \`claude-rc sudo works only on Linux nodes\` | This node is not a Linux node. Root commands are not available here. |
`;

/** The text of the sudo skill as the node deploys it. */
export const SUDO_SKILL = renderSkill(FRONTMATTER, BODY);
