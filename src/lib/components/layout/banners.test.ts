import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import ModelLoadBanner from './ModelLoadBanner.svelte';
import EngineStoppedBanner from './EngineStoppedBanner.svelte';

const GB = 1024 ** 3;

describe('ModelLoadBanner', () => {
  it('shows bytes, rate and time left while a model downloads', () => {
    render(ModelLoadBanner, {
      props: {
        modelLabel: '1.7B Custom',
        download: {
          status: 'downloading',
          fileName: 'model.safetensors',
          done: 1 * GB,
          total: 3 * GB,
          exactBytes: true,
          bytesPerSecond: 10 * 1024 * 1024,
          etaSeconds: 205,
        },
      },
    });
    expect(screen.getByText('Downloading 1.7B Custom')).toBeInTheDocument();
    const stats = screen.getByTestId('model-download-stats');
    expect(stats.textContent).toContain('1.00 GB of 3.00 GB');
    expect(stats.textContent).toContain('10 MB/s');
    expect(stats.textContent).toContain('about 3 min left');
  });

  it('shows only a percentage when the server reports no byte counts', () => {
    render(ModelLoadBanner, {
      props: {
        modelLabel: '0.6B Custom',
        download: {
          status: 'downloading',
          fileName: '',
          done: 1,
          total: 4,
          exactBytes: false,
          bytesPerSecond: 0,
          etaSeconds: 0,
        },
      },
    });
    expect(screen.getByTestId('model-download-stats').textContent?.trim()).toBe('25%');
  });

  it('says Loading, with no bar, when nothing is downloading', () => {
    render(ModelLoadBanner, { props: { modelLabel: '0.6B Custom', download: null } });
    expect(screen.getByText('Loading 0.6B Custom...')).toBeInTheDocument();
    expect(screen.queryByTestId('model-download-stats')).not.toBeInTheDocument();
  });
});

describe('EngineStoppedBanner', () => {
  it('names the exit code and restarts on request', async () => {
    const onRestart = vi.fn();
    render(EngineStoppedBanner, { props: { code: 137, onRestart } });
    expect(screen.getByRole('alert').textContent).toContain(
      'The speech engine stopped unexpectedly (exit code 137).'
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Restart engine' }));
    expect(onRestart).toHaveBeenCalledTimes(1);
  });

  it('handles a missing exit code and disables Restart while restarting', () => {
    render(EngineStoppedBanner, { props: { code: null, restarting: true } });
    expect(screen.getByRole('alert').textContent).toContain('The speech engine stopped unexpectedly.');
    expect(screen.getByRole('button', { name: 'Restarting...' })).toBeDisabled();
  });
});
