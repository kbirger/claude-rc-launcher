const STEP_BYTES = 16 * 1024 * 1024;
const STEP_PART = 0.05;

/** True when the memory moved by at least `stepBytes` (16 MiB) and `part` (5 percent), or appeared or went away. */
export function memoryMoved(
  old: number | undefined,
  next: number | undefined,
  stepBytes = STEP_BYTES,
  part = STEP_PART,
): boolean {
  if (old === undefined || next === undefined) return old !== next;
  const move = Math.abs(next - old);
  return move >= stepBytes && move >= old * part;
}
