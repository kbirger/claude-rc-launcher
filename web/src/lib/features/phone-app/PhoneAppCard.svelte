<script lang="ts">
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { APP_REDIRECT, APP_RELEASES_URL } from "./constants";
  import { qrPath } from "./qr";

  // The Android app: where to get it, the hub address to scan, and the redirect that the login needs. The page reads
  // the hub address from its own origin, which is the address that the phone opens too.
  let { hubUrl }: { hubUrl: string } = $props();

  const qr = $derived(qrPath(hubUrl));
</script>

<Card.Root data-phone-app>
  <Card.Header>
    <Card.Title>Phone app</Card.Title>
    <Card.Description>
      The Android app approves SSH access from a notification, and unlocks with the phone's screen lock.
    </Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-4">
    <ol class="grid list-decimal gap-2 pl-5 text-sm">
      <li>
        Install the app from the latest release.
        <Button variant="link" class="h-auto p-0" externalHref={APP_RELEASES_URL} target="_blank">
          Download the app
        </Button>
      </li>
      <li>Open it and scan this code, or type the hub address.</li>
      <li>Log in, then confirm the phone in SSH access, under Unlock methods, with the code that the phone shows.</li>
    </ol>
    <figure class="grid justify-items-start gap-2">
      <svg
        class="size-48 rounded-md bg-white text-black"
        viewBox="0 0 {qr.size} {qr.size}"
        shape-rendering="crispEdges"
        role="img"
        aria-label="QR code of {hubUrl}"
        data-hub-qr
      >
        <path d={qr.path} fill="currentColor" />
      </svg>
      <figcaption class="font-mono text-sm [overflow-wrap:anywhere]">{hubUrl}</figcaption>
    </figure>
    <p class="text-sm text-muted-foreground">
      The app logs in through the client of the <code>claude-rc</code> command.
      <code>claude-rc-launcher authentik setup</code>
      adds the redirect that it needs. With another identity provider, add this redirect URI to that client:
      <code class="font-mono [overflow-wrap:anywhere]" data-app-redirect>{APP_REDIRECT}</code>
    </p>
  </Card.Content>
</Card.Root>
