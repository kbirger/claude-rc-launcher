import type { TestResult } from "./api";

const devices = (count: number) => (count === 1 ? "1 device" : `${count} devices`);

const REPAIR = "turn notifications off and on again on that device";

/** What the page says after a test. Accepted by a push service does not mean that the device showed it. */
export function testText({ sent, failed }: TestResult): string {
  if (sent + failed === 0) return "No device of yours is registered. Turn notifications off and on again.";
  if (sent === 0)
    return `The push service refused ${devices(failed)}, and no test was sent. Turn notifications off and on again.`;
  const refused = failed > 0 ? ` The push service refused ${devices(failed)}.` : "";
  return `Sent to ${devices(sent)} of yours.${refused} If one shows nothing within a minute, ${REPAIR}.`;
}
