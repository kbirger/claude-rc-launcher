<script lang="ts">
  import { onMount } from "svelte";
  import { MascotStage } from "./mascot/stage";

  // The pixel crab from animation.html. It floats while nothing happens, bounces once when an update starts, then
  // twirls around its vertical axis until the update ends, and settles facing front again. When `celebrate` turns on
  // (an update just finished well) it throws its claws up, hops and sprays confetti.
  // When an update fails (`failed`), the crab settles on its legs, sags and fades to the error colour; it stays that
  // way until the next update starts or `failed` turns off.
  // The motion and the drawing are in ./mascot. This component only connects them to the props and the canvas.
  let {
    active = false,
    celebrate = false,
    failed = false,
  }: { active?: boolean; celebrate?: boolean; failed?: boolean } = $props();

  let canvas: HTMLCanvasElement;
  const stage = new MascotStage();

  // The bounce starts when `active` turns on; the settle starts when it turns off.
  $effect(() => {
    stage.setActive(active);
  });

  // The celebration starts when `celebrate` turns on. A crab that is still turning slows down first.
  $effect(() => {
    stage.setCelebrate(celebrate, active);
  });

  onMount(() => {
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    const target = { canvas, ctx };
    const draw = (dt: number, still: boolean) => stage.frame(target, dt, still, { active, failed });
    // Someone who asked for less motion gets the crab standing still.
    const calm = matchMedia("(prefers-reduced-motion: reduce)");
    let raf = 0;
    let last = performance.now();

    const loop = (now: number) => {
      draw(Math.min((now - last) / 1000, 0.035), false);
      last = now;
      raf = requestAnimationFrame(loop);
    };

    const start = () => {
      cancelAnimationFrame(raf);

      if (calm.matches) draw(0, true);
      else {
        last = performance.now();
        raf = requestAnimationFrame(loop);
      }
    };

    start();
    calm.addEventListener("change", start);
    const resized = new ResizeObserver(() => calm.matches && draw(0, true));
    resized.observe(canvas);

    return () => {
      cancelAnimationFrame(raf);
      calm.removeEventListener("change", start);
      resized.disconnect();
    };
  });
</script>

<canvas bind:this={canvas} class="-my-4 block aspect-[4/3] w-60 max-w-full" aria-hidden="true"></canvas>
