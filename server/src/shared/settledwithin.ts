/** Waits for `work`, but not longer than `limitMs`. The work goes on after that. `work` must not reject. */
export async function settledWithin(work: Promise<void>, limitMs: number): Promise<void> {
  const late = Promise.withResolvers<undefined>();
  // Raw timer: a one-shot time limit of this call, cleared when the call ends. No poll, so no stop().
  const timer = setTimeout(() => {
    late.resolve(undefined);
  }, limitMs);
  await Promise.race([work, late.promise]);
  clearTimeout(timer);
}
