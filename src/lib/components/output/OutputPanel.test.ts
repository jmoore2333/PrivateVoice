import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import OutputPanel from './OutputPanel.svelte';

describe('OutputPanel', () => {
  it('shows empty state when no audio', () => {
    render(OutputPanel, { props: {} });
    expect(screen.getByText(/generate audio to preview/i)).toBeInTheDocument();
  });

  it('shows generating state with elapsed time', () => {
    render(OutputPanel, {
      props: {
        isGenerating: true,
        elapsedTime: 5.2,
        generatingText: 'Hello world'
      }
    });
    expect(screen.getByText(/generating/i)).toBeInTheDocument();
    expect(screen.getByText('5.2s')).toBeInTheDocument();
  });

  it('shows action buttons when audio available', () => {
    render(OutputPanel, {
      props: { audioUrl: 'blob:test' }
    });
    expect(screen.getByText('Regenerate')).toBeInTheDocument();
    expect(screen.getByText('Save')).toBeInTheDocument();
    expect(screen.getByText('Export')).toBeInTheDocument();
  });

  it('shows Stopping while a cancel is pending and disables the button', () => {
    render(OutputPanel, {
      props: { isGenerating: true, isCancelling: true, elapsedTime: 3, onCancel: vi.fn() }
    });
    // (jsdom dispatches clicks to disabled buttons, so only the state is checked;
    // ttsStore.abortGeneration also ignores a second cancel.)
    expect(screen.getByRole('button', { name: 'Stopping...' })).toBeDisabled();
    expect(screen.getByText(/waiting for the engine to stop/i)).toBeInTheDocument();
  });

  it('offers Cancel while generating', async () => {
    const onCancel = vi.fn();
    render(OutputPanel, { props: { isGenerating: true, onCancel } });
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
