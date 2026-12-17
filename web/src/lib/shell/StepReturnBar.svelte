<script lang="ts">
  import * as Alert from "#lib/components/ui/alert/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { appStepId, appStepReturn, type StepResult } from "../shared/appshell";

  // A browser tab that the Android app opened for a passkey step (spec 2026-12-16, decision 6) carries the app_step
  // cookie. The bar sends the tab back to the app with the step's result. Nothing secret goes with it.
  const stepId = appStepId();

  function back(result: StepResult) {
    if (stepId) location.href = appStepReturn(stepId, result);
  }
</script>

{#if stepId}
  <Alert.Root role="status" class="border-l-[3px] border-l-primary" data-step-return>
    <Alert.Description class="flex flex-wrap items-center justify-between gap-3 text-foreground">
      <span>The phone app opened this tab for a step. Go back to the app when it is done.</span>
      <span class="flex gap-2">
        <Button size="touch" onclick={() => back("done")}>Back to the app</Button>
        <Button variant="outline" size="touch" onclick={() => back("cancelled")}>Cancel</Button>
      </span>
    </Alert.Description>
  </Alert.Root>
{/if}
