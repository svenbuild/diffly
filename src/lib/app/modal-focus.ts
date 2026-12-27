/**
 * For a dialog above the page: takes the focus, so that no key changes what is under it, and gives it back at the end.
 * The dialog itself has the focus first, because Enter on one of its buttons could throw text away.
 */
export function modalFocus(node: HTMLElement) {
  let previous = document.activeElement
  while (previous?.shadowRoot?.activeElement) previous = previous.shadowRoot.activeElement

  // Also for Tab behind the last button, and for a file under the dialog that has just been loaded.
  const keepInside = ({ target }: FocusEvent) => {
    if (target instanceof Node && !node.contains(target)) node.focus()
  }
  document.addEventListener('focusin', keepInside)
  node.focus()

  return {
    destroy() {
      document.removeEventListener('focusin', keepInside)
      const { activeElement } = document
      if (previous instanceof HTMLElement && (activeElement === document.body || node.contains(activeElement))) previous.focus({ preventScroll: true })
    },
  }
}
