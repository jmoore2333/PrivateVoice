import { describe, it, expect, vi, afterEach } from 'vitest';
import { modalDialog } from './modalDialog';

function makeDialog(html: string) {
  const node = document.createElement('div');
  node.innerHTML = html;
  document.body.appendChild(node);
  return node;
}

function key(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('modalDialog', () => {
  it('moves focus in on open and back to the opener on close', () => {
    vi.useFakeTimers();
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();

    const dialog = makeDialog('<button id="a">A</button><button id="b">B</button>');
    const action = modalDialog(dialog, {});
    vi.runAllTimers();
    expect(document.activeElement?.id).toBe('a');

    action.destroy();
    vi.runAllTimers();
    expect(document.activeElement).toBe(opener);
  });

  it('keeps Tab and Shift+Tab inside the dialog', () => {
    vi.useFakeTimers();
    const dialog = makeDialog('<button id="a">A</button><input id="b" /><button id="c">C</button>');
    const action = modalDialog(dialog, {});
    vi.runAllTimers();

    (dialog.querySelector('#c') as HTMLElement).focus();
    const forward = key(document.activeElement!, 'Tab');
    expect(forward.defaultPrevented).toBe(true);
    expect(document.activeElement?.id).toBe('a');

    const back = key(document.activeElement!, 'Tab', { shiftKey: true });
    expect(back.defaultPrevented).toBe(true);
    expect(document.activeElement?.id).toBe('c');
    action.destroy();
  });

  it('closes only the topmost dialog on Escape', () => {
    vi.useFakeTimers();
    const outerClose = vi.fn();
    const innerClose = vi.fn();
    const outer = makeDialog('<button>outer</button>');
    const inner = makeDialog('<input id="name" />');
    const outerAction = modalDialog(outer, { onClose: outerClose });
    const innerAction = modalDialog(inner, { onClose: innerClose });
    vi.runAllTimers();

    const event = key(inner.querySelector('#name')!, 'Escape');
    expect(innerClose).toHaveBeenCalledTimes(1);
    expect(outerClose).not.toHaveBeenCalled();
    // Claimed, so the global shortcut handler leaves it alone.
    expect(event.defaultPrevented).toBe(true);

    innerAction.destroy();
    key(outer.querySelector('button')!, 'Escape');
    expect(outerClose).toHaveBeenCalledTimes(1);
    outerAction.destroy();
  });

  it('leaves Escape to a control that claimed it', () => {
    const onClose = vi.fn();
    const dialog = makeDialog('<input id="combo" />');
    const action = modalDialog(dialog, { onClose });
    const input = dialog.querySelector('#combo')!;
    input.addEventListener('keydown', (e) => e.preventDefault());
    key(input, 'Escape');
    expect(onClose).not.toHaveBeenCalled();
    action.destroy();
  });
});
