// The claude.ai address of a session. A Remote Control connection id looks like `cse_<suffix>`, and claude.ai names the
// same session `session_<suffix>`. Only 10 to 64 letters or digits after the prefix count: anything else gives no address.
const BRIDGE_ID = /^(?:session|cse)_([A-Za-z0-9]{10,64})$/;

export function claudeUrlOf(bridgeId: string | undefined): string | undefined {
  const suffix = bridgeId === undefined ? undefined : BRIDGE_ID.exec(bridgeId)?.[1];
  return suffix ? `https://claude.ai/code/session_${suffix}` : undefined;
}
