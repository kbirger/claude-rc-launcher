import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { link, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listIn, openDownload, previewIn, PREVIEW_LIMIT, resolveIn } from "../../src/sessions/files";
import { HostPlatform } from "../../src/shared/HostPlatform";
import { PathError } from "../../src/shared/paths";
import { defined } from "../support";

const win = process.platform === "win32";
const linux = process.platform === "linux";
const refused: (number | string)[] = [400, 403];
let base: string;
let root: string;
let outside: string;

async function status(promise: Promise<unknown>): Promise<number | string> {
  try {
    await promise;
    return "ok";
  } catch (error) {
    if (error instanceof PathError) return error.status;
    throw error;
  }
}

function mkfifo(item: string) {
  const syncSubprocess = Bun.spawnSync(["mkfifo", item]);
  if (syncSubprocess.exitCode !== 0) throw new Error("mkfifo failed");
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<{ bytes: Uint8Array; chunks: number }> {
  const parts: Uint8Array[] = [];
  for await (const uint8Array of stream) parts.push(uint8Array);
  return { bytes: Buffer.concat(parts), chunks: parts.length };
}

async function fdCount(): Promise<number> {
  return (await readdir("/proc/self/fd")).length;
}

/** close() starts an async close, so wait up to 500 ms for the open-file count to reach `n`. */
async function fdsReach(count: number): Promise<number> {
  for (let index = 0; index < 50; index++) {
    const item = await fdCount();
    if (item === count) return item;
    await Bun.sleep(10);
  }

  return fdCount();
}

/** Off Linux there is no fd count; give an async close time to finish before a file is removed. */
async function settle(): Promise<void> {
  if (!linux) await Bun.sleep(50);
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "sessionfs-")));
  root = join(base, "root");
  outside = join(base, "outside");
  await mkdir(join(root, "sub", "deep"), { recursive: true });
  await mkdir(join(root, "Beta"));
  await mkdir(join(root, ".hidden-dir"));
  await writeFile(join(root, ".hidden-dir", "x.txt"), "x");
  await writeFile(join(root, "a.txt"), "hello");
  await writeFile(join(root, "Zed.md"), "# z");
  await writeFile(join(root, "b.bin"), "b");
  await writeFile(join(root, ".env"), "SECRET=1");
  await writeFile(join(root, "sub", "f.txt"), "inside sub");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "secret.txt"), "top secret");
  await writeFile(join(outside, "f.txt"), "outside f");
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("resolveIn", () => {
  test("resolveIn refuses .. segments and absolute paths", async () => {
    for (const rel of ["..", "../outside/secret.txt", "sub/../../outside/secret.txt", "sub/..", "a/../a.txt"]) {
      expect(refused).toContain(await status(resolveIn(root, rel)));
    }

    expect(refused).toContain(await status(resolveIn(root, join(outside, "secret.txt"))));
    expect(refused).toContain(await status(resolveIn(root, "/etc/passwd")));
    expect(refused).toContain(await status(resolveIn(root, "\\\\server\\share\\x")));
    expect(refused).toContain(await status(resolveIn(root, "C:\\Windows\\win.ini")));
    if (win) expect(refused).toContain(await status(resolveIn(root, "..\\outside\\secret.txt")));
  });
  test("resolveIn refuses bad characters and non-strings", async () => {
    expect(await status(resolveIn(root, "a.txt\u0000"))).toBe(400);
    expect(await status(resolveIn(root, "a\n.txt"))).toBe(400);
    expect(await status(resolveIn(root, 5 as unknown as string))).toBe(400);
    if (win) expect(await status(resolveIn(root, "a.txt::$DATA"))).toBe(400);
  });
  test("resolveIn returns the real path, the root for an empty path, and 404 for a missing one", async () => {
    expect(await resolveIn(root, "a.txt")).toBe(join(root, "a.txt"));
    expect(await resolveIn(root, "./sub//f.txt")).toBe(join(root, "sub", "f.txt"));
    expect(await resolveIn(root, "")).toBe(root);
    expect(await status(resolveIn(root, "nope.txt"))).toBe(404);
    expect(await status(resolveIn(root, "a.txt/x"))).toBe(404);
    expect(await status(resolveIn(join(base, "no-root"), "a.txt"))).toBe(404);
  });
  test.skipIf(win)("resolveIn refuses a symlink that points outside the root", async () => {
    await symlink(join(outside, "secret.txt"), join(root, "out-link"));
    await symlink(outside, join(root, "out-dir"));
    await symlink(join(outside, "missing"), join(root, "out-dangling"));

    try {
      expect(await status(resolveIn(root, "out-link"))).toBe(403);
      expect(await status(resolveIn(root, "out-dir"))).toBe(403);
      expect(await status(resolveIn(root, "out-dir/secret.txt"))).toBe(403);
      expect(await status(resolveIn(root, "out-dangling"))).toBe(404);
      expect(await status(previewIn(root, "out-link"))).toBe(403);
      expect(await status(openDownload(root, "out-dir/secret.txt"))).toBe(403);
      expect(await status(listIn(root, "out-dir", true))).toBe(403);
    } finally {
      await rm(join(root, "out-link"));
      await rm(join(root, "out-dir"));
      await rm(join(root, "out-dangling"));
    }
  });
  test.skipIf(win)("resolveIn allows a symlink that points inside the root", async () => {
    await symlink(join(root, "sub", "f.txt"), join(root, "in-link"));
    await symlink("sub", join(root, "in-dir"));

    try {
      expect(await resolveIn(root, "in-link")).toBe(join(root, "sub", "f.txt"));
      expect(await resolveIn(root, "in-dir/f.txt")).toBe(join(root, "sub", "f.txt"));
      const preview = await previewIn(root, "in-link");
      expect(preview).toEqual({ name: "in-link", size: 10, kind: "text", text: "inside sub" });
    } finally {
      await rm(join(root, "in-link"));
      await rm(join(root, "in-dir"));
    }
  });
  test.skipIf(win)("a root that is itself a symlink works", async () => {
    await symlink(root, join(base, "root-link"));

    try {
      expect(await resolveIn(join(base, "root-link"), "a.txt")).toBe(join(root, "a.txt"));
    } finally {
      await rm(join(base, "root-link"));
    }
  });
  test.skipIf(win)("with exactRoot, a root that is a link is 404; without it the same root works", async () => {
    await symlink(root, join(base, "exact-link"));

    try {
      const file = join(base, "exact-link");
      expect(await status(listIn(file, "", false, { exactRoot: true }))).toBe(404);
      expect(await status(previewIn(file, "a.txt", { exactRoot: true }))).toBe(404);
      expect(await status(openDownload(file, "a.txt", { exactRoot: true }))).toBe(404);
      expect((await previewIn(file, "a.txt")).text).toBe("hello");
      expect((await previewIn(root, "a.txt", { exactRoot: true })).text).toBe("hello");
      expect((await listIn(root, "", false, { exactRoot: true })).entries.length).toBeGreaterThan(0);
    } finally {
      await rm(join(base, "exact-link"));
    }
  });
  test.skipIf(win)("a root that is a link to the filesystem root is 404", async () => {
    await symlink("/", join(base, "slash-link"));

    try {
      expect(await status(listIn(join(base, "slash-link"), "etc", false))).toBe(404);
      expect(await status(previewIn(join(base, "slash-link"), "etc/hostname"))).toBe(404);
      expect(await status(openDownload(join(base, "slash-link"), "etc/hostname"))).toBe(404);
    } finally {
      await rm(join(base, "slash-link"));
    }
  });
});

describe("listIn", () => {
  test("listIn hides dot names unless showHidden is true", async () => {
    const listing = await listIn(root, "", false);
    expect(listing.entries.map((entry) => entry.name)).not.toContain(".env");
    expect(listing.entries.map((entry) => entry.name)).not.toContain(".hidden-dir");
    const item = await listIn(root, "", true);
    expect(item.entries.map((entry) => entry.name)).toContain(".env");
    expect(item.entries.map((entry) => entry.name)).toContain(".hidden-dir");
    expect(await status(listIn(root, ".hidden-dir", false))).toBe(404);
    expect((await listIn(root, ".hidden-dir", true)).entries.map((entry) => entry.name)).toEqual(["x.txt"]);
  });
  test("listIn sorts folders first", async () => {
    const listing = await listIn(root, "", false);
    expect(listing.entries.map((value) => value.name)).toEqual(["Beta", "sub", "a.txt", "b.bin", "Zed.md"]);
    const entry = defined(listing.entries.find((value) => value.name === "a.txt"));
    expect(entry.kind).toBe("file");
    expect(entry.size).toBe(5);
    expect(new Date(entry.mtime).toISOString()).toBe(entry.mtime);
    const item = defined(listing.entries.find((value) => value.name === "sub"));
    expect(item.kind).toBe("dir");
    expect(item.size).toBeUndefined();
  });
  test("listIn returns relative path and parent", async () => {
    expect(await listIn(root, "", false)).toMatchObject({ path: "", parent: null });
    expect(await listIn(root, "sub", false)).toMatchObject({ path: "sub", parent: "" });
    expect(await listIn(root, "sub/deep/", false)).toMatchObject({ path: "sub/deep", parent: "sub", entries: [] });
  });
  test("listIn refuses a file and a missing path", async () => {
    expect(await status(listIn(root, "a.txt", false))).toBe(400);
    expect(await status(listIn(root, "nope", false))).toBe(404);
    expect(refused).toContain(await status(listIn(root, "..", false)));
  });
  test.skipIf(win)(
    "listIn marks a fifo as other",
    async () => {
      mkfifo(join(root, "sub", "pipe"));

      try {
        const listing = await listIn(root, "sub", false);
        const entry = defined(listing.entries.find((item) => item.name === "pipe"));
        expect(entry.kind).toBe("other");
        expect(entry.size).toBeUndefined();
      } finally {
        await rm(join(root, "sub", "pipe"));
      }
    },
    1000,
  );
  test.skipIf(!linux)("listIn refuses a folder swapped for a link that leaves the root after the check", async () => {
    const toDirLink = async () => {
      await rename(join(root, "sub"), join(root, "sub.old"));
      await symlink(outside, join(root, "sub"));
    };

    const before = await fdCount();

    try {
      expect(await status(listIn(root, "sub", false, { beforeOpen: toDirLink }))).toBe(403);
      expect(await fdsReach(before)).toBe(before);
    } finally {
      await rm(join(root, "sub"), { force: true });
      await rename(join(root, "sub.old"), join(root, "sub"));
    }
  });
  test.skipIf(!linux)(
    "listIn refuses a parent folder swapped for a link that leaves the root after the check",
    async () => {
      const toDirLink = async () => {
        await rename(join(root, "sub"), join(root, "sub.old"));
        await mkdir(join(outside, "deep"), { recursive: true });
        await symlink(outside, join(root, "sub"));
      };

      try {
        expect(await status(listIn(root, "sub/deep", false, { beforeOpen: toDirLink }))).toBe(403);
      } finally {
        await rm(join(root, "sub"), { force: true });
        await rename(join(root, "sub.old"), join(root, "sub"));
        await rm(join(outside, "deep"), { recursive: true, force: true });
      }
    },
  );
  test.skipIf(win)("listIn omits links that leave the root and follows links inside it", async () => {
    await symlink(join(outside, "secret.txt"), join(root, "sub", "out-link"));
    await symlink(join(root, "sub", "deep"), join(root, "sub", "in-dir"));
    await symlink(join(root, "a.txt"), join(root, "sub", "in-file"));

    try {
      const listing = await listIn(root, "sub", false);
      expect(listing.entries.map((entry) => [entry.name, entry.kind])).toEqual([
        ["deep", "dir"],
        ["in-dir", "dir"],
        ["f.txt", "file"],
        ["in-file", "file"],
      ]);
      expect(defined(listing.entries.find((entry) => entry.name === "in-file")).size).toBe(5);
    } finally {
      await rm(join(root, "sub", "out-link"));
      await rm(join(root, "sub", "in-dir"));
      await rm(join(root, "sub", "in-file"));
    }
  });
});

describe("previewIn", () => {
  test("previewIn returns text up to the limit and sets truncated", async () => {
    const small = await previewIn(root, "a.txt");
    expect(small).toEqual({ name: "a.txt", size: 5, kind: "text", text: "hello" });
    await writeFile(join(root, "big.txt"), "a".repeat(PREVIEW_LIMIT + 100));
    await writeFile(join(root, "exact.txt"), "b".repeat(PREVIEW_LIMIT));

    try {
      const big = await previewIn(root, "big.txt");
      expect(big.kind).toBe("text");
      expect(big.size).toBe(PREVIEW_LIMIT + 100);
      expect(big.truncated).toBe(true);
      expect(defined(big.text).length).toBe(PREVIEW_LIMIT);
      const exact = await previewIn(root, "exact.txt");
      expect(exact.truncated).toBeUndefined();
      expect(defined(exact.text).length).toBe(PREVIEW_LIMIT);
    } finally {
      await rm(join(root, "big.txt"));
      await rm(join(root, "exact.txt"));
    }
  });
  test("previewIn keeps a text file text when the limit cuts a multi-byte character", async () => {
    // "é" is 2 bytes; one leading byte puts a character across the limit.
    const body = Buffer.concat([Buffer.from("x"), Buffer.from("é".repeat(PREVIEW_LIMIT / 2 + 10))]);
    await writeFile(join(root, "utf.txt"), body);

    try {
      const preview = await previewIn(root, "utf.txt");
      expect(preview.kind).toBe("text");
      expect(preview.truncated).toBe(true);
      expect(Buffer.byteLength(defined(preview.text))).toBe(PREVIEW_LIMIT - 1);
    } finally {
      await rm(join(root, "utf.txt"));
    }
  });
  test("previewIn returns binary for a file of \\x01 bytes, but text with tabs, form feeds and ESC", async () => {
    await writeFile(join(root, "ctl.dat"), Buffer.alloc(PREVIEW_LIMIT, 0x01));
    // Under 10 percent odd controls stays text.
    const few = Buffer.alloc(1000, 0x61);
    for (let index = 0; index < 90; index++) few[index * 10] = 0x01;
    await writeFile(join(root, "few.txt"), few);
    await writeFile(join(root, "esc.txt"), "\t\f\x1b[1mbold\x1b[0m\r\n".repeat(200));

    try {
      expect(await previewIn(root, "ctl.dat")).toEqual({ name: "ctl.dat", size: PREVIEW_LIMIT, kind: "binary" });
      expect((await previewIn(root, "few.txt")).kind).toBe("text");
      expect((await previewIn(root, "esc.txt")).kind).toBe("text");
    } finally {
      await rm(join(root, "ctl.dat"));
      await rm(join(root, "few.txt"));
      await rm(join(root, "esc.txt"));
    }
  });
  test("previewIn cuts a file of quotes so that its JSON stays under 900000 bytes", async () => {
    await writeFile(join(root, "quotes.txt"), '"'.repeat(PREVIEW_LIMIT));

    try {
      const preview = await previewIn(root, "quotes.txt");
      expect(preview.kind).toBe("text");
      expect(preview.truncated).toBe(true);
      const bytes = Buffer.byteLength(JSON.stringify(preview));
      expect(bytes).toBeLessThan(900_000);
      expect(bytes).toBeGreaterThan(899_000);
      expect(defined(preview.text).length).toBeLessThan(PREVIEW_LIMIT);
      expect(/^"+$/.test(defined(preview.text))).toBe(true);
    } finally {
      await rm(join(root, "quotes.txt"));
    }
  });
  test("previewIn returns binary when the first 8 KB has a zero byte", async () => {
    const buf = Buffer.alloc(9000, 0x61);
    buf[8000] = 0;
    await writeFile(join(root, "zero.dat"), buf);
    const late = Buffer.alloc(9000, 0x61);
    late[8500] = 0;
    await writeFile(join(root, "late.dat"), late);

    try {
      expect(await previewIn(root, "zero.dat")).toEqual({ name: "zero.dat", size: 9000, kind: "binary" });
      // A zero byte after the first 8 KB is valid UTF-8, so the file stays text.
      expect((await previewIn(root, "late.dat")).kind).toBe("text");
    } finally {
      await rm(join(root, "zero.dat"));
      await rm(join(root, "late.dat"));
    }
  });
  test("previewIn returns binary for invalid UTF-8", async () => {
    await writeFile(join(root, "bad.txt"), Buffer.from([0x68, 0x69, 0xff, 0xfe, 0x41]));
    await writeFile(join(root, "cut.txt"), Buffer.from([0x68, 0xc3]));

    try {
      expect(await previewIn(root, "bad.txt")).toEqual({ name: "bad.txt", size: 5, kind: "binary" });
      // An incomplete character at the real end of a file is invalid, not trimmed.
      expect((await previewIn(root, "cut.txt")).kind).toBe("binary");
    } finally {
      await rm(join(root, "bad.txt"));
      await rm(join(root, "cut.txt"));
    }
  });
  test("previewIn returns empty text for an empty file", async () => {
    await writeFile(join(root, "empty.txt"), "");

    try {
      expect(await previewIn(root, "empty.txt")).toEqual({ name: "empty.txt", size: 0, kind: "text", text: "" });
    } finally {
      await rm(join(root, "empty.txt"));
    }
  });
  test("previewIn refuses a folder and the root", async () => {
    expect(await status(previewIn(root, "sub"))).toBe(400);
    expect(await status(previewIn(root, ""))).toBe(400);
  });
  test.skipIf(win)(
    "previewIn refuses a fifo with 400 without blocking",
    async () => {
      mkfifo(join(root, "fifo"));

      try {
        expect(await status(previewIn(root, "fifo"))).toBe(400);
        expect(await status(openDownload(root, "fifo"))).toBe(400);
      } finally {
        await rm(join(root, "fifo"));
      }
    },
    1000,
  );
  test.skipIf(win)(
    "a fifo swapped in after the check is refused without blocking",
    async () => {
      const swap = async (real: string) => {
        await rm(real);
        mkfifo(real);
      };

      await writeFile(join(root, "will-fifo"), "x");

      try {
        expect(await status(previewIn(root, "will-fifo", { beforeOpen: swap }))).toBe(400);
      } finally {
        await rm(join(root, "will-fifo"), { force: true });
      }
    },
    1000,
  );
});

describe("openDownload", () => {
  test("openDownload streams a file in chunks and close() releases the handle", async () => {
    const size = 1024 * 1024 + 123;
    const data = Buffer.alloc(size);
    for (let index = 0; index < size; index++) data[index] = index % 251;
    await writeFile(join(root, "large.bin"), data);

    try {
      const before = linux ? await fdCount() : 0;
      const download = await openDownload(root, "large.bin");
      expect(download.name).toBe("large.bin");
      expect(download.size).toBe(size);
      if (linux) expect(await fdCount()).toBe(before + 1);
      const { bytes, chunks } = await readAll(download.stream);
      expect(chunks).toBeGreaterThan(1);
      expect(Buffer.compare(Buffer.from(bytes), data)).toBe(0);
      if (linux) expect(await fdsReach(before)).toBe(before); // closed at end of stream
      download.close(); // idempotent

      const entry = await openDownload(root, "large.bin");
      if (linux) expect(await fdCount()).toBe(before + 1);
      entry.close();
      if (linux) expect(await fdsReach(before)).toBe(before);
      entry.close();

      const item = await openDownload(root, "large.bin");
      const reader = item.stream.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      await reader.cancel();
      if (linux) expect(await fdsReach(before)).toBe(before);
      item.close();
    } finally {
      await settle();
      await rm(join(root, "large.bin"));
    }
  });
  test("openDownload streams an empty file", async () => {
    await writeFile(join(root, "empty.bin"), "");

    try {
      const download = await openDownload(root, "empty.bin");
      expect(download.size).toBe(0);
      expect((await readAll(download.stream)).bytes.length).toBe(0);
      download.close();
    } finally {
      await settle();
      await rm(join(root, "empty.bin"));
    }
  });
  test("openDownload refuses a folder and a missing file", async () => {
    expect(await status(openDownload(root, "sub"))).toBe(400);
    expect(await status(openDownload(root, "nope"))).toBe(404);
  });
  test.skipIf(win)("openDownload refuses a path whose real path left the root after the check", async () => {
    await writeFile(join(root, "swap.txt"), "fine");
    const before = linux ? await fdCount() : 0;

    try {
      // The final name becomes a symlink that leaves the root.
      const toLink = async (real: string) => {
        await rename(real, real + ".old");
        await symlink(join(outside, "secret.txt"), real);
      };

      expect(await status(openDownload(root, "swap.txt", { beforeOpen: toLink }))).toBe(403);
      await rm(join(root, "swap.txt"));
      await rename(join(root, "swap.txt.old"), join(root, "swap.txt"));

      // The final name becomes a hard link to an outside file: a different file than was checked.
      const toHardLink = async (real: string) => {
        await rename(real, real + ".old");
        await link(join(outside, "secret.txt"), real);
      };

      expect(await status(openDownload(root, "swap.txt", { beforeOpen: toHardLink }))).toBe(403);
      await rm(join(root, "swap.txt"));
      await rename(join(root, "swap.txt.old"), join(root, "swap.txt"));

      // A parent folder becomes a symlink that leaves the root.
      const toDirLink = async () => {
        await rename(join(root, "sub"), join(root, "sub.old"));
        await symlink(outside, join(root, "sub"));
      };

      expect(await status(openDownload(root, "sub/f.txt", { beforeOpen: toDirLink }))).toBe(403);
      expect(await status(previewIn(root, "sub/f.txt", { beforeOpen: async () => {} }))).toBe(403);
      await rm(join(root, "sub"));
      await rename(join(root, "sub.old"), join(root, "sub"));
      if (linux) expect(await fdsReach(before)).toBe(before); // refused handles are closed
    } finally {
      await rm(join(root, "swap.txt.old"), { force: true });
      await rm(join(root, "swap.txt"), { force: true });
    }
  });
  test.skipIf(win)(
    "openDownload refuses a path that leads to another place after the open, even for the same file inside the root",
    async () => {
      // Same file (a hard link), still inside the root: only the realpath check after the open sees the change.
      await mkdir(join(root, "other"));
      await writeFile(join(root, "sub", "hl2.txt"), "shared");
      await link(join(root, "sub", "hl2.txt"), join(root, "other", "hl2.txt"));

      const toDirLink = async () => {
        await rename(join(root, "sub"), join(root, "sub.old"));
        await symlink(join(root, "other"), join(root, "sub"));
      };

      try {
        expect(await status(openDownload(root, "sub/hl2.txt", { beforeOpen: toDirLink }))).toBe(403);
      } finally {
        await rm(join(root, "sub"), { force: true });
        await rename(join(root, "sub.old"), join(root, "sub"));
        await rm(join(root, "sub", "hl2.txt"));
        await rm(join(root, "other"), { recursive: true });
      }
    },
  );
  test.skipIf(!linux)(
    "openDownload refuses a handle opened through a path outside the root, even for the same file",
    async () => {
      // A hard link outside the root names the same file, so dev and ino match; only the opened path shows the escape.
      await writeFile(join(root, "sub", "hl.txt"), "shared");
      await link(join(root, "sub", "hl.txt"), join(outside, "hl.txt"));

      const toDirLink = async () => {
        await rename(join(root, "sub"), join(root, "sub.old"));
        await symlink(outside, join(root, "sub"));
      };

      try {
        expect(await status(openDownload(root, "sub/hl.txt", { beforeOpen: toDirLink }))).toBe(403);
      } finally {
        await rm(join(root, "sub"), { force: true });
        await rename(join(root, "sub.old"), join(root, "sub"));
        await rm(join(root, "sub", "hl.txt"));
        await rm(join(outside, "hl.txt"));
      }
    },
  );
});

describe("hard links for a touched file outside the session folder (exactPath)", () => {
  // A hard link names the same file under another name, so it could name a file that was never touched.
  test("a file with a second hard link is 404 by exactPath, and still served by a plain path", async () => {
    await writeFile(join(outside, "one.txt"), "one");
    await link(join(outside, "one.txt"), join(outside, "two.txt"));

    try {
      for (const name of ["one.txt", "two.txt"]) {
        expect(await status(previewIn(outside, name, { exactRoot: true, exactPath: true }))).toBe(404);
        expect(await status(openDownload(outside, name, { exactRoot: true, exactPath: true }))).toBe(404);
      }

      expect(await status(previewIn(outside, "one.txt", { exactRoot: true }))).toBe("ok");
    } finally {
      await rm(join(outside, "two.txt"));
      await rm(join(outside, "one.txt"));
    }
  });

  test("a hard link made between the check and the open is 404", async () => {
    await writeFile(join(outside, "race.txt"), "race");

    try {
      const hooks = {
        exactRoot: true,
        exactPath: true,
        beforeOpen: async () => link(join(outside, "race.txt"), join(outside, "race2.txt")),
      };
      expect(await status(openDownload(outside, "race.txt", hooks))).toBe(404);
      await rm(join(outside, "race2.txt"));
      expect(await status(previewIn(outside, "race.txt", hooks))).toBe(404);
      await rm(join(outside, "race2.txt"));
      expect(await status(previewIn(outside, "race.txt", { exactRoot: true, exactPath: true }))).toBe("ok");
    } finally {
      await rm(join(outside, "race.txt"));
    }
  });
});

describe("the host decides how the opened handle is checked", () => {
  test("openDownload gives the fd of the opened file to host.fdPath", async () => {
    const seen: number[] = [];

    const host = HostPlatform.of("linux").with({
      fdPath: (fd) => {
        seen.push(fd);
        return Promise.resolve(join(root, "a.txt"));
      },
    });

    const download = await openDownload(root, "a.txt", { host });
    download.close();
    expect(seen.length).toBe(1);
    expect(seen[0]).toBeGreaterThan(2);
  });
  test("openDownload refuses with 403 when host.fdPath names a place outside the root", async () => {
    const host = HostPlatform.of("linux").with({ fdPath: () => Promise.resolve(join(outside, "secret.txt")) });
    expect(await status(openDownload(root, "a.txt", { host }))).toBe(403);
  });
  test("openDownload does not check the handle when the host has no fdPath", async () => {
    const host = HostPlatform.of("darwin");
    const download = await openDownload(root, "a.txt", { host });
    download.close();
  });
  test.skipIf(!linux)("listIn gives the fd of the opened folder to host.fdPath", async () => {
    const seen: number[] = [];

    const host = HostPlatform.of("linux").with({
      fdPath: (fd) => {
        seen.push(fd);
        return Promise.resolve(root);
      },
    });

    await listIn(root, "", false, { host });
    expect(seen.length).toBe(1);
  });
  test.skipIf(!linux)("listIn refuses with 403 when host.fdPath names a place outside the root", async () => {
    const host = HostPlatform.of("linux").with({ fdPath: () => Promise.resolve(outside) });
    expect(await status(listIn(root, "", false, { host }))).toBe(403);
  });
  test("listIn reads by path when the host has no fdPath", async () => {
    const host = HostPlatform.of("darwin");
    expect((await listIn(root, "", false, { host })).entries.length).toBeGreaterThan(0);
  });
});

/** The status and the message of a refusal, or the word "ok". */
async function refusal(promise: Promise<unknown>): Promise<[number | string, string]> {
  try {
    await promise;
    return ["ok", ""];
  } catch (error) {
    if (error instanceof PathError) return [error.status, error.message];
    throw error;
  }
}

describe("every refusal of a file open, with its status and message", () => {
  const OUTSIDE = "path outside the session folder";
  const opens = {
    previewIn: (path: string, hooks?: Parameters<typeof previewIn>[2]) => previewIn(root, path, hooks),
    openDownload: async (path: string, hooks?: Parameters<typeof openDownload>[2]) => {
      const download = await openDownload(root, path, hooks);
      download.close();
      return download;
    },
  };

  for (const [label, open] of Object.entries(opens)) {
    describe(label, () => {
      test("a path that is not a string, has a control character or is not relative is 400", async () => {
        expect(await refusal(open(5 as unknown as string))).toEqual([400, "path required"]);
        expect(await refusal(open("a\u0000.txt"))).toEqual([400, "invalid characters in path"]);
        expect(await refusal(open("a\u007f.txt"))).toEqual([400, "invalid characters in path"]);
        expect(await refusal(open("/etc/passwd"))).toEqual([400, "path must be relative"]);
        expect(await refusal(open("\\share\\x"))).toEqual([400, "path must be relative"]);
        expect(await refusal(open("C:x"))).toEqual([400, "path must be relative"]);
      });

      test("a .. segment is 403, also when it would stay in the root", async () => {
        expect(await refusal(open("../outside/secret.txt"))).toEqual([403, OUTSIDE]);
        expect(await refusal(open("sub/../a.txt"))).toEqual([403, OUTSIDE]);
      });

      test("a missing file, a missing parent and a file used as a folder are 404", async () => {
        expect(await refusal(open("nope.txt"))).toEqual([404, "path not found"]);
        expect(await refusal(open("nope/a.txt"))).toEqual([404, "path not found"]);
        expect(await refusal(open("a.txt/x"))).toEqual([404, "path not found"]);
      });

      test("a folder and the root are 400 not a file", async () => {
        expect(await refusal(open("sub"))).toEqual([400, "not a file"]);
        expect(await refusal(open(""))).toEqual([400, "not a file"]);
        expect(await refusal(open("."))).toEqual([400, "not a file"]);
      });

      test("a root that is missing is 404, and a root that is the filesystem root is 404", async () => {
        expect(await refusal(previewIn(join(base, "no-root"), "a.txt"))).toEqual([404, "path not found"]);
        expect(await refusal(previewIn("/", "etc/hostname"))).toEqual([404, "session folder not found"]);
      });

      test.skipIf(win)("a socket is 400 not a file", async () => {
        const path = join(root, "sock");
        const server = Bun.listen({ unix: path, socket: { data: () => undefined } });

        try {
          expect(await refusal(open("sock"))).toEqual([400, "not a file"]);
        } finally {
          server.stop(true);
          await rm(path, { force: true });
        }
      });

      test.skipIf(win)("a symlink inside the root is served, one that leaves it is 403", async () => {
        await symlink(join(root, "a.txt"), join(root, "ok-link"));
        await symlink(join(outside, "secret.txt"), join(root, "bad-link"));

        try {
          expect((await refusal(open("ok-link")))[0]).toBe("ok");
          expect(await refusal(open("bad-link"))).toEqual([403, OUTSIDE]);
        } finally {
          await rm(join(root, "ok-link"));
          await rm(join(root, "bad-link"));
        }
      });

      test.skipIf(win)("with exactPath any link below the root is 403, also one that stays inside", async () => {
        await symlink(join(root, "sub", "f.txt"), join(root, "in-link"));
        await symlink("sub", join(root, "in-dir"));

        try {
          const hooks = { exactRoot: true, exactPath: true };
          expect(await refusal(open("in-link", hooks))).toEqual([403, OUTSIDE]);
          expect(await refusal(open("in-dir/f.txt", hooks))).toEqual([403, OUTSIDE]);
          expect((await refusal(open("sub/f.txt", hooks)))[0]).toBe("ok");
        } finally {
          await rm(join(root, "in-link"));
          await rm(join(root, "in-dir"));
        }
      });

      test.skipIf(win)("a file removed between the check and the open is 404", async () => {
        await writeFile(join(root, "vanish.txt"), "x");
        const hooks = { beforeOpen: (real: string) => rm(real) };

        try {
          expect(await refusal(open("vanish.txt", hooks))).toEqual([404, "path not found"]);
        } finally {
          await rm(join(root, "vanish.txt"), { force: true });
        }
      });

      test.skipIf(win)("a file replaced by a folder between the check and the open is 400 not a file", async () => {
        await writeFile(join(root, "tofolder"), "x");
        const hooks = {
          beforeOpen: async (real: string) => {
            await rm(real);
            await mkdir(real);
          },
        };

        try {
          const [status, message] = await refusal(open("tofolder", hooks));
          expect([status, message]).toEqual([400, "not a file"]);
        } finally {
          await rm(join(root, "tofolder"), { recursive: true, force: true });
        }
      });

      test("a failing fdPath is 403, and the handle is closed", async () => {
        const host = HostPlatform.of("linux").with({ fdPath: () => Promise.reject(new Error("no /proc")) });
        const before = linux ? await fdCount() : 0;
        expect(await refusal(open("a.txt", { host }))).toEqual([403, "cannot verify the opened file"]);
        if (linux) expect(await fdsReach(before)).toBe(before);
      });

      test("an fdPath outside the root is 403, and one inside is served", async () => {
        const outsidePath = HostPlatform.of("linux").with({ fdPath: () => Promise.resolve(join(outside, "x")) });
        expect(await refusal(open("a.txt", { host: outsidePath }))).toEqual([403, OUTSIDE]);
        const insidePath = HostPlatform.of("linux").with({ fdPath: () => Promise.resolve(join(root, "a.txt")) });
        expect((await refusal(open("a.txt", { host: insidePath })))[0]).toBe("ok");
      });
    });
  }

  test("the result names the last segment and gives the size seen at open", async () => {
    const preview = await previewIn(root, "./sub//f.txt");
    expect(preview).toEqual({ name: "f.txt", size: 10, kind: "text", text: "inside sub" });
    const download = await openDownload(root, "sub/f.txt");
    download.close();
    expect([download.name, download.size]).toEqual(["f.txt", 10]);
  });

  test("a refused open does not call beforeOpen, and an allowed one calls it once with the real path", async () => {
    const seen: string[] = [];
    const hooks = { beforeOpen: (real: string) => Promise.resolve(void seen.push(real)) };
    await refusal(previewIn(root, "nope.txt", hooks));
    await refusal(previewIn(root, "sub", hooks));
    expect(seen).toEqual([]);
    await previewIn(root, "a.txt", hooks);
    expect(seen).toEqual([join(root, "a.txt")]);
  });
});

describe("listIn edge cases", () => {
  test.skipIf(win)("names that differ only by case sort by the lower case name, then by the exact name", async () => {
    const dir = join(root, "case");
    await mkdir(dir);

    try {
      for (const name of ["b", "B", "a", "A", "c"]) await writeFile(join(dir, name), "x");
      const names = (await listIn(root, "case", false)).entries.map((entry) => entry.name);
      expect(names).toEqual(["A", "a", "B", "b", "c"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(win)("a dangling link and a link to a missing folder are left out", async () => {
    await symlink(join(root, "missing"), join(root, "sub", "dangling"));

    try {
      const names = (await listIn(root, "sub", false)).entries.map((entry) => entry.name);
      expect(names).not.toContain("dangling");
      expect(names).toContain("f.txt");
    } finally {
      await rm(join(root, "sub", "dangling"));
    }
  });

  test("a hidden segment anywhere in the path is 404 unless hidden names are shown", async () => {
    await mkdir(join(root, ".hidden-dir", "inner"), { recursive: true });

    try {
      expect(await refusal(listIn(root, ".hidden-dir/inner", false))).toEqual([404, "path not found"]);
      expect((await refusal(listIn(root, ".hidden-dir/inner", true)))[0]).toBe("ok");
    } finally {
      await rm(join(root, ".hidden-dir", "inner"), { recursive: true });
    }
  });

  test("a file is 400 not a directory, and a bad path gives the same refusal as an open", async () => {
    expect(await refusal(listIn(root, "a.txt", false))).toEqual([400, "not a directory"]);
    expect(await refusal(listIn(root, "../x", false))).toEqual([403, "path outside the session folder"]);
    expect(await refusal(listIn(root, "nope", false))).toEqual([404, "path not found"]);
    expect(await refusal(listIn(root, "a\u0000", false))).toEqual([400, "invalid characters in path"]);
  });

  test("beforeOpen sees the real folder before it is read", async () => {
    const seen: string[] = [];
    await listIn(root, "sub", false, { beforeOpen: (real) => Promise.resolve(void seen.push(real)) });
    expect(seen).toEqual([join(root, "sub")]);
  });

  test("an entry that disappears while the folder is read is left out", async () => {
    await mkdir(join(root, "gone"));
    await writeFile(join(root, "gone", "stay.txt"), "x");
    await writeFile(join(root, "gone", "leave.txt"), "x");

    try {
      const hooks = { beforeOpen: () => rm(join(root, "gone", "leave.txt")) };
      const listing = await listIn(root, "gone", false, hooks);
      expect(listing.entries.map((entry) => entry.name)).toEqual(["stay.txt"]);
    } finally {
      await rm(join(root, "gone"), { recursive: true, force: true });
    }
  });
});
