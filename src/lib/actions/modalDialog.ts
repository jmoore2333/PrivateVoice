/**
 * Make an overlay behave as a modal dialog for keyboard and screen-reader
 * users. Put it on the dialog element, together with role="dialog",
 * aria-modal="true" and aria-labelledby:
 *
 *   <div role="dialog" aria-modal="true" aria-labelledby="x" use:modalDialog={{ onClose }}>
 *
 * - Focus moves into the dialog when it opens, and back to the control that
 *   opened it when it closes.
 * - Tab and Shift+Tab stay inside the dialog. (The page behind is also made
 *   `inert` by the layout, but WebKit before Safari 15.5 ignores `inert`.)
 * - Escape closes only the topmost dialog. A control inside the dialog that
 *   uses Escape itself can claim it with event.preventDefault().
 */

export interface ModalDialogOptions {
  /** Called on Escape. Without it, Escape is left alone. */
  onClose?: () => void;
  /** CSS selector of the element to focus first; defaults to the first focusable one. */
  initialFocus?: string;
}

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(',');

/** Open dialogs, innermost last. */
const openDialogs: HTMLElement[] = [];

function isRendered(el: HTMLElement): boolean {
  return el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0;
}

function focusableIn(node: HTMLElement): HTMLElement[] {
  const all = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !el.closest('[inert]')
  );
  const rendered = all.filter(isRendered);
  // Layout-less environments (tests) report no sizes at all; use everything then.
  return rendered.length > 0 ? rendered : all;
}

export function modalDialog(node: HTMLElement, options: ModalDialogOptions = {}) {
  let current = options;
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  openDialogs.push(node);
  if (!node.hasAttribute('tabindex')) node.setAttribute('tabindex', '-1');

  const isTop = () => openDialogs[openDialogs.length - 1] === node;

  function focusInitial() {
    if (!isTop() || node.contains(document.activeElement)) return;
    const preferred = current.initialFocus
      ? node.querySelector<HTMLElement>(current.initialFocus)
      : null;
    (preferred ?? focusableIn(node)[0] ?? node).focus();
  }

  function onKeydown(event: KeyboardEvent) {
    if (!isTop() || event.defaultPrevented) return;

    if (event.key === 'Escape') {
      if (!current.onClose) return;
      event.preventDefault();
      event.stopPropagation();
      current.onClose();
      return;
    }

    if (event.key !== 'Tab') return;
    const items = focusableIn(node);
    if (items.length === 0) {
      event.preventDefault();
      node.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const inside = active instanceof Node && node.contains(active);
    if (event.shiftKey && (!inside || active === first || active === node)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (!inside || active === last)) {
      event.preventDefault();
      first.focus();
    }
  }

  document.addEventListener('keydown', onKeydown);
  // Children render in the same tick; focus once they exist.
  const focusTimer = setTimeout(focusInitial, 0);

  return {
    update(next: ModalDialogOptions = {}) {
      current = next;
    },
    destroy() {
      clearTimeout(focusTimer);
      document.removeEventListener('keydown', onKeydown);
      const index = openDialogs.lastIndexOf(node);
      if (index !== -1) openDialogs.splice(index, 1);
      // Deferred: the layout drops `inert` from the page in the same update
      // that removes the dialog, and an inert opener cannot take focus.
      if (opener) {
        setTimeout(() => {
          if (opener.isConnected && !opener.closest('[inert]')) opener.focus();
        }, 0);
      }
    },
  };
}
