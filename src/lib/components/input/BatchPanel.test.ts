import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import BatchPanel from './BatchPanel.svelte';

const FILES = [
  { id: '1', name: 'one.txt', text: 'hello', outputName: 'one', size: 5 },
] as unknown as import('$lib/stores/batchStore.svelte').BatchFile[];

const PROGRESS = { total: 0, completed: 0, current_item: '', status: 'idle' };

describe('BatchPanel Process All button', () => {
  it('is enabled when files are queued and nothing is running', () => {
    render(BatchPanel, { props: { files: FILES, isProcessing: false, progress: PROGRESS, resultsCount: 0 } });
    expect((screen.getByRole('button', { name: 'Process All' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('is disabled while a batch is being prepared (FE-2)', () => {
    render(BatchPanel, {
      props: { files: FILES, isProcessing: false, starting: true, progress: PROGRESS, resultsCount: 0 },
    });
    expect((screen.getByRole('button', { name: 'Process All' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
