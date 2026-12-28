// `bun:ffi` loads inside the function only, so this file imports safely on Linux.

const wide = (text: string) => Buffer.from(text + "\0", "utf16le");

/** The files of one replacement. All are on one volume. */
export interface Replacement {
  /** The file with the new content. */
  staged: string;
  /** The file to replace. It exists. */
  path: string;
  /** Where the old file goes. Without it, Windows can delete the old file and then fail to move the new one. */
  backup: string;
}

/**
 * Puts the file `staged` in place of `path`. `path` keeps its attributes and the entries of its access list, which a
 * rename would replace by those of `staged`. Windows adds the entries of `staged` to the list, so `staged` must not give
 * access to anyone who should not have it. Throws on a Windows error, for example when another program holds the file open. The old
 * file is then at `path` or at `backup`. Windows only.
 */
export async function replaceKeepingAccess({ staged, path, backup }: Replacement): Promise<void> {
  const { dlopen, ptr } = await import("bun:ffi");
  const { ReplaceFileW, GetLastError } = dlopen("kernel32.dll", {
    ReplaceFileW: { args: ["ptr", "ptr", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  }).symbols;
  // `ptr` keeps only the address. These buffers stay in a local variable until the end, so the garbage collector keeps them.
  const names = [wide(path), wide(staged), wide(backup)];
  const [target, source, old] = names;
  const done = ReplaceFileW(ptr(target), ptr(source), ptr(old), 0, null, null);
  // For the log only: another call in between can change the number.
  const code = done ? 0 : GetLastError();
  if (!done || names.length === 0) throw new Error(`could not replace ${path} (Windows error ${code})`);
}
