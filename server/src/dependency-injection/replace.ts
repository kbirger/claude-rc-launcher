/** The replacement that the caller gave for a part, or the part that `make` creates. A replacement can be undefined. */
export function replaced<Parts, Key extends keyof Parts>(
  replace: Partial<Parts>,
  key: Key,
  make: () => Parts[Key],
): Parts[Key] {
  return key in replace ? (replace[key] as Parts[Key]) : make();
}
