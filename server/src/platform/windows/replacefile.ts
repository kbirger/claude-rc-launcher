// `bun:ffi` loads inside the function only, so this file imports safely on Linux.

const wide = (text: string) => Buffer.from(text + "\0", "utf16le");

/**
 * Puts the file `staged` in place of `path` in one step. `path` keeps its access list and its attributes, which a rename
 * would replace by those of `staged`. Both files are on one volume, and `path` exists. Throws on a Windows error, for
 * example when another program holds the file open. Windows only.
 */
export async function replaceKeepingAccess(staged: string, path: string): Promise<void> {
  const { dlopen, ptr } = await import("bun:ffi");
  const { ReplaceFileW, GetLastError } = dlopen("kernel32.dll", {
    ReplaceFileW: { args: ["ptr", "ptr", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  }).symbols;
  // `ptr` keeps only the address. These buffers stay in local variables until the end, so the garbage collector keeps them.
  const [target, source] = [wide(path), wide(staged)];
  const done = ReplaceFileW(ptr(target), ptr(source), null, 0, null, null);
  const code = done ? 0 : GetLastError();
  if (!done || target.length + source.length === 0)
    throw new Error(`could not replace ${path} (Windows error ${code})`);
}
