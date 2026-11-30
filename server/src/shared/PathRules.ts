import { posix, win32 } from "node:path";

export type PathFamily = "win32" | "posix";

/**
 * The path rules of one operating system family. A rule depends on whose path it is, so the rules are picked by
 * platform name and never read the host. Use `PathRules.for(name)` to get one of two shared instances.
 */
export class PathRules {
  private static readonly WIN32 = new PathRules("win32");
  private static readonly POSIX = new PathRules("posix");

  /** The win32 rules for "win32" and the posix rules for any other name. */
  static for(platform: string): PathRules {
    return platform === "win32" ? PathRules.WIN32 : PathRules.POSIX;
  }

  readonly family: PathFamily;
  readonly sep: "\\" | "/";
  private readonly api: typeof posix;

  private constructor(family: PathFamily) {
    this.family = family;
    this.api = family === "win32" ? win32 : posix;
    this.sep = family === "win32" ? "\\" : "/";
    Object.freeze(this);
  }

  resolve(...parts: string[]): string {
    return this.api.resolve(...parts);
  }

  join(...parts: string[]): string {
    return this.api.join(...parts);
  }

  dirname(path: string): string {
    return this.api.dirname(path);
  }

  basename(path: string): string {
    return this.api.basename(path);
  }

  isAbsolute(path: string): boolean {
    return this.api.isAbsolute(path);
  }

  /** The comparison key of a path: lower case under win32, unchanged under posix. */
  fold(path: string): string {
    return this.family === "win32" ? path.toLowerCase() : path;
  }

  same(left: string, right: string): boolean {
    return this.fold(left) === this.fold(right);
  }

  /** True when `target` is `root` or inside it. Both are resolved paths. An empty target is within no root. */
  within(target: string, root: string): boolean {
    if (target === "") return false;
    const foldedTarget = this.fold(target);
    const foldedRoot = this.fold(root);
    if (foldedTarget === foldedRoot) return true;
    const prefix = foldedRoot.endsWith(this.sep) ? foldedRoot : foldedRoot + this.sep;
    // A root that ends in a separator still holds itself.
    return foldedTarget + this.sep === prefix || foldedTarget.startsWith(prefix);
  }

  /** The names of a relative path. win32 splits on both separators, posix on "/" only. */
  split(rel: string): string[] {
    return rel.split(this.family === "win32" ? /[\\/]/ : "/");
  }
}
