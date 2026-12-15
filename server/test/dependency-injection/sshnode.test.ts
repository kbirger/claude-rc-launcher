import { describe, expect, test } from "bun:test";
import { withSigners } from "../../src/dependency-injection/sshnode";
import type { NodeSsh, NodeSshOptions } from "../../src/ssh/node/types";
import type { ElevateSigners, SudoNodeOptions } from "../../src/sudo";

const signers: ElevateSigners = {
  list: () => Promise.resolve({ kind: "none", reason: "not set up" }),
  apply: () => Promise.resolve({ result: "applied" }),
};
const options = {} as NodeSshOptions;
const sudo = { broker: {}, events: {} } as unknown as SudoNodeOptions;

describe("withSigners", () => {
  test("a driver without signers gives its own ssh factory back", () => {
    const ssh = () => ({}) as NodeSsh;

    expect(withSigners({ ssh })).toBe(ssh);
  });

  test("a node without sudo routes stays without them", () => {
    const node = { sshUsable: () => Promise.resolve(true) } as unknown as NodeSsh;
    const factory = withSigners({ ssh: () => node, elevateSigners: () => signers });

    expect(factory(options)).toBe(node);
    expect(factory(options).sudo).toBeUndefined();
  });

  test("the signers of the driver join the sudo options and the rest stays", () => {
    const node = { sudo, sshUsable: () => Promise.resolve(true) } as unknown as NodeSsh;
    const result = withSigners({ ssh: () => node, elevateSigners: () => signers })(options);

    expect(result.sudo?.signers).toBe(signers);
    expect(result.sudo?.broker).toBe(sudo.broker);
    expect(result.sshUsable).toBe(node.sshUsable);
    expect(node.sudo?.signers).toBeUndefined();
  });
});
