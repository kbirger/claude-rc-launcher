<script lang="ts">
  // One line of text that never wraps. When the text is wider than the room, it plays this loop:
  // rest at the start (first character at the left edge), slide left at a steady speed until the last character shows at the
  // right edge, rest, slide back to the start. Hover pauses it. For a person who asked for less motion it stays still and
  // the line scrolls by hand. The loop is a Web Animation, because its timing depends on the width of the text.
  type Props = { text: string; class?: string };
  let { text, class: className = "" }: Props = $props();

  // The speed of the slide, in pixels each second, and the rest at each end, in seconds.
  const SPEED = 30;
  const REST = 1;

  let box: HTMLElement | undefined = $state.raw();
  let label: HTMLElement | undefined = $state.raw();
  let overflowing = $state(false);

  $effect(() => {
    if (!box || !label) return undefined;
    const outer = box;
    const inner = label;
    void text;
    let animation: Animation | undefined;

    const measure = () => {
      animation?.cancel();
      animation = undefined;
      const shift = Math.max(0, inner.offsetWidth - outer.clientWidth);
      overflowing = shift > 0;
      if (shift === 0 || typeof inner.animate !== "function") return;
      if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const slide = shift / SPEED;
      const total = slide + 2 * REST + slide;
      const start = REST / total;
      const end = (REST + slide) / total;
      const back = (2 * REST + slide) / total;
      animation = inner.animate(
        [
          { transform: "translateX(0)", offset: 0 },
          { transform: "translateX(0)", offset: start },
          { transform: `translateX(-${shift}px)`, offset: end },
          { transform: `translateX(-${shift}px)`, offset: back },
          { transform: "translateX(0)", offset: 1 },
        ],
        { duration: total * 1000, iterations: Infinity, easing: "linear" },
      );
    };

    const pause = () => animation?.pause();
    const resume = () => animation?.play();
    outer.addEventListener("pointerenter", pause);
    outer.addEventListener("pointerleave", resume);

    measure();
    const watcher = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    watcher?.observe(outer);

    return () => {
      watcher?.disconnect();
      outer.removeEventListener("pointerenter", pause);
      outer.removeEventListener("pointerleave", resume);
      animation?.cancel();
    };
  });
</script>

<div
  bind:this={box}
  class="marquee {className}"
  class:overflowing
  title={text}
  data-marquee
  data-overflowing={overflowing}
>
  <span bind:this={label} class="marquee-text">{text}</span>
</div>

<style>
  .marquee {
    overflow: hidden;
    white-space: nowrap;
    min-width: 0;
  }
  .marquee-text {
    display: inline-block;
  }
  @media (prefers-reduced-motion: reduce) {
    .overflowing {
      overflow-x: auto;
    }
  }
</style>
