import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { helpStore } from '$lib/stores/helpStore.svelte';
import HelpPanel from './HelpPanel.svelte';

const scrollIntoView = vi.fn();
Element.prototype.scrollIntoView = scrollIntoView;

function sectionButton(name: RegExp) {
  return screen.getByRole('button', { name });
}

afterEach(() => {
  helpStore.close();
  flushSync();
  scrollIntoView.mockClear();
  vi.useRealTimers();
});

describe('HelpPanel', () => {
  it('opens on the section a "?" button asked for', () => {
    vi.useFakeTimers();
    render(HelpPanel);
    helpStore.open('voice-clone');
    flushSync();
    vi.runAllTimers();
    expect(sectionButton(/^voice clone$/i)).toHaveAttribute('aria-expanded', 'true');
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('lets that section be collapsed, and other toggles do not scroll back to it', async () => {
    vi.useFakeTimers();
    render(HelpPanel);
    helpStore.open('voice-clone');
    flushSync();
    vi.runAllTimers();
    scrollIntoView.mockClear();

    await fireEvent.click(sectionButton(/^voice clone$/i));
    vi.runAllTimers();
    expect(sectionButton(/^voice clone$/i)).toHaveAttribute('aria-expanded', 'false');

    await fireEvent.click(sectionButton(/keyboard shortcuts/i));
    vi.runAllTimers();
    expect(sectionButton(/keyboard shortcuts/i)).toHaveAttribute('aria-expanded', 'true');
    expect(sectionButton(/^voice clone$/i)).toHaveAttribute('aria-expanded', 'false');
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('is a labelled modal dialog', () => {
    render(HelpPanel);
    helpStore.open();
    flushSync();
    const dialog = screen.getByRole('dialog', { name: 'Help' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
  });

  it('states platform testing and network use honestly', async () => {
    render(HelpPanel);
    helpStore.open('system-requirements');
    flushSync();
    expect(screen.getByText(/This is the platform releases are tested on/)).toBeInTheDocument();
    expect(screen.queryByText(/fully supported/i)).not.toBeInTheDocument();
    await fireEvent.click(sectionButton(/privacy & network use/i));
    expect(screen.getByText(/sends no telemetry/)).toBeInTheDocument();
  });
});
