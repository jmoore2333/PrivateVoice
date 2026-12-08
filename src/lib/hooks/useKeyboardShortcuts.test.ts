import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createShortcutHandler, type KeyboardShortcutActions } from './useKeyboardShortcuts';

function press(target: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

describe('keyboard shortcuts', () => {
  let actions: Required<Omit<KeyboardShortcutActions, 'isBlocked'>> & { isBlocked: () => boolean };
  let handler: (e: KeyboardEvent) => void;
  let blocked = false;

  beforeEach(() => {
    blocked = false;
    actions = {
      onPlayPause: vi.fn(),
      onGenerate: vi.fn(),
      onSave: vi.fn(),
      onSwitchMode: vi.fn(),
      onEscape: vi.fn(),
      isBlocked: () => blocked,
    };
    handler = createShortcutHandler(actions);
    window.addEventListener('keydown', handler);
  });

  afterEach(() => {
    window.removeEventListener('keydown', handler);
    document.body.innerHTML = '';
  });

  it('Space plays and pauses when focus is on the page', () => {
    const event = press(document.body, ' ');
    expect(actions.onPlayPause).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it.each([
    ['a button', '<button id="t">Go</button>'],
    ['a switch', '<div role="switch" tabindex="0" id="t"></div>'],
    ['a summary', '<details><summary id="t">More</summary></details>'],
    ['a link', '<a href="#x" id="t">x</a>'],
    ['a control inside a button', '<button><span id="t">icon</span></button>'],
  ])('Space is left to %s', (_label, html) => {
    document.body.innerHTML = html;
    const event = press(document.getElementById('t')!, ' ');
    expect(actions.onPlayPause).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('Space types in text fields', () => {
    document.body.innerHTML = '<textarea id="t"></textarea>';
    press(document.getElementById('t')!, ' ');
    expect(actions.onPlayPause).not.toHaveBeenCalled();
  });

  it('ignores keys a control already handled', () => {
    document.body.innerHTML = '<input id="t" />';
    const input = document.getElementById('t')!;
    input.addEventListener('keydown', (e) => e.preventDefault());
    press(input, 'Escape');
    expect(actions.onEscape).not.toHaveBeenCalled();
  });

  it('only Escape works while an overlay is open', () => {
    blocked = true;
    press(document.body, 'Enter', { metaKey: true });
    press(document.body, ' ');
    press(document.body, '2', { metaKey: true });
    expect(actions.onGenerate).not.toHaveBeenCalled();
    expect(actions.onPlayPause).not.toHaveBeenCalled();
    expect(actions.onSwitchMode).not.toHaveBeenCalled();

    press(document.body, 'Escape');
    expect(actions.onEscape).toHaveBeenCalledTimes(1);
  });

  it('Cmd+Enter generates and Cmd+2 switches mode', () => {
    press(document.body, 'Enter', { metaKey: true });
    press(document.body, '2', { ctrlKey: true });
    expect(actions.onGenerate).toHaveBeenCalledTimes(1);
    expect(actions.onSwitchMode).toHaveBeenCalledWith('voice-clone');
  });
});
