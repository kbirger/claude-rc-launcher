// The / key puts the cursor in the session filter. It must not act while the user types, while a dialog is open,
// or when a modifier key is down.
export function isFilterShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "target">,
  doc: Document,
): boolean {
  if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return false;

  const target = event.target;
  if (
    target instanceof Element &&
    target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])")
  )
    return false;

  return !doc.querySelector('[role="dialog"], [role="alertdialog"]');
}
