<script lang="ts">
  import Folder from "~icons/tabler/folder-filled";
  import Git from "~icons/tabler/brand-git";
  import Github from "~icons/tabler/brand-github-filled";
  import type { IconKind } from "./foldericon";

  let { kind }: { kind: IconKind } = $props();

  const icons = { folder: Folder, git: Git, github: Github };
  const titles: Record<IconKind, string | undefined> = {
    folder: undefined,
    git: "Git repository",
    github: "GitHub repository",
  };
  const Icon = $derived(icons[kind]);
</script>

<span class="inline-flex flex-none self-center leading-none" title={titles[kind]} aria-hidden="true">
  <Icon width="1em" height="1em" />
</span>
