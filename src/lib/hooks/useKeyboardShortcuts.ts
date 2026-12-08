import { onMount, onDestroy } from 'svelte';

export interface KeyboardShortcutActions {
  onPlayPause?: () => void;
  onGenerate?: () => void;
  onSave?: () => void;
  onSwitchMode?: (mode: 'custom-voice' | 'voice-clone' | 'voice-design') => void;
  onEscape?: () => void;
  /**
   * True while a modal overlay is open. Every shortcut except Escape is then
   * ignored, so keys typed in a dialog do not act on the page behind it.
   */
  isBlocked?: () => boolean;
}

/** Controls that Space activates by itself; the shortcut must not take it from them. */
const SPACE_OWNERS = [
  'button',
  'a[href]',
  'select',
  'summary',
  'audio',
  'video',
  '[role="button"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="slider"]',
].join(',');

function isTextEntry(target: HTMLElement): boolean {
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  );
}

/** The keydown handler, separate from the hook so it can be tested directly. */
export function createShortcutHandler(actions: KeyboardShortcutActions) {
  return function handleKeyDown(e: KeyboardEvent) {
    // A control (or a dialog) already handled this key.
    if (e.defaultPrevented) return;

    const target = (e.target instanceof HTMLElement ? e.target : document.body) as HTMLElement;

    // Escape - close panels; works even while an overlay is open.
    if (e.key === 'Escape') {
      e.preventDefault();
      actions.onEscape?.();
      return;
    }

    if (actions.isBlocked?.()) return;

    // Space - play/pause, unless focus is on something Space operates.
    if (e.key === ' ') {
      if (isTextEntry(target) || target.closest(SPACE_OWNERS)) return;
      e.preventDefault();
      actions.onPlayPause?.();
      return;
    }

    const isMeta = e.metaKey || e.ctrlKey;
    if (!isMeta) return;

    // Cmd+Enter - Generate
    if (e.key === 'Enter') {
      e.preventDefault();
      actions.onGenerate?.();
      return;
    }

    // Cmd+S - Save
    if (e.key === 's') {
      e.preventDefault();
      actions.onSave?.();
      return;
    }

    // Cmd+1/2/3 - Switch modes
    const modes = { '1': 'custom-voice', '2': 'voice-clone', '3': 'voice-design' } as const;
    const mode = modes[e.key as keyof typeof modes];
    if (mode) {
      e.preventDefault();
      actions.onSwitchMode?.(mode);
    }
  };
}

export function useKeyboardShortcuts(actions: KeyboardShortcutActions) {
  const handleKeyDown = createShortcutHandler(actions);

  onMount(() => {
    window.addEventListener('keydown', handleKeyDown);
  });

  onDestroy(() => {
    window.removeEventListener('keydown', handleKeyDown);
  });
}
