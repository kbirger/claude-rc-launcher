<script lang="ts">
  import ArrowUp from "~icons/tabler/arrow-big-up-filled";
  import Github from "~icons/tabler/brand-github-filled";
  import FolderPlus from "~icons/tabler/folder-plus";
  import Refresh from "~icons/tabler/refresh";

  export type ActionIconName = "up" | "new-folder" | "github" | "refresh";

  let { name }: { name: ActionIconName } = $props();

  const icons = { up: ArrowUp, "new-folder": FolderPlus, github: Github, refresh: Refresh };
  const Icon = $derived(icons[name]);
</script>

<Icon width="1.25em" height="1.25em" class="[&_path]:[stroke-width:1.5]" aria-hidden="true" />
