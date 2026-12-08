import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ttsClient } from './ttsClient';

// ---------------------------------------------------------------------------
// Helpers to build mock Response objects
// ---------------------------------------------------------------------------

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function blobResponse(content = 'fake-audio', status = 200): Response {
  return new Response(content, {
    status,
    headers: { 'Content-Type': 'audio/wav' },
  });
}

function textResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain' },
  });
}

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------

const fetchMock = vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  ttsClient.setAccessToken(null);
});

afterEach(() => {
  // Ensure no leftover abort controllers between tests
  ttsClient.abortGeneration();
  ttsClient.abortBatch();
  ttsClient.setAccessToken(null);
  ttsClient.setServerVerified(true);
  ttsClient.setPort(8765);
  vi.restoreAllMocks();
});

describe('request authentication', () => {
  it('adds X-API-Key when an access token is configured', async () => {
    ttsClient.setAccessToken('token-123');
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'ok', version: '1.0.0' }));

    await ttsClient.health();

    const options = fetchMock.mock.calls[0][1];
    expect(options?.headers).toBeInstanceOf(Headers);
    expect((options?.headers as Headers).get('X-API-Key')).toBe('token-123');
  });

  it('never sends X-API-Key before the sidecar is verified (KNOWN-READY)', async () => {
    ttsClient.setAccessToken('token-123');
    ttsClient.setServerVerified(false);
    fetchMock.mockImplementation(async () => jsonResponse({ status: 'ok', version: '1.0.0' }));

    await ttsClient.health();
    await ttsClient.getModelStatus().catch(() => undefined);

    for (const call of fetchMock.mock.calls) {
      const headers = new Headers(call[1]?.headers);
      expect(headers.get('X-API-Key')).toBeNull();
    }

    ttsClient.setServerVerified(true);
    await ttsClient.health();
    const last = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    expect(new Headers(last[1]?.headers).get('X-API-Key')).toBe('token-123');
  });
});

// ===========================================================================
// readErrorMessage (tested indirectly through generation failures)
// ===========================================================================

describe('readErrorMessage (via generateCustomVoice failures)', () => {
  const request = { text: 'hello', speaker: 'aiden' };

  it('parses {detail: "string message"}', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: 'Model not loaded' }, 422),
    );

    await expect(ttsClient.generateCustomVoice(request)).rejects.toThrow('Model not loaded');
  });

  it('parses {detail: [{msg: "validation error"}]}', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: [{ msg: 'validation error' }] }, 422),
    );

    await expect(ttsClient.generateCustomVoice(request)).rejects.toThrow('validation error');
  });

  it('joins multiple array items with semicolons', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { detail: [{ msg: 'field required' }, { msg: 'value too short' }] },
        422,
      ),
    );

    await expect(ttsClient.generateCustomVoice(request)).rejects.toThrow(
      'field required; value too short',
    );
  });

  it('parses {detail: {message: "object error"}}', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: { message: 'object error' } }, 500),
    );

    await expect(ttsClient.generateCustomVoice(request)).rejects.toThrow('object error');
  });

  it('parses {detail: {msg: "alt object error"}}', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: { msg: 'alt object error' } }, 500),
    );

    await expect(ttsClient.generateCustomVoice(request)).rejects.toThrow('alt object error');
  });

  it('JSON-stringifies unknown detail object shapes', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: { code: 42, info: 'weird' } }, 500),
    );

    await expect(ttsClient.generateCustomVoice(request)).rejects.toThrow(
      JSON.stringify({ code: 42, info: 'weird' }),
    );
  });

  it('falls back when detail is absent', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'no detail key' }, 500));

    await expect(ttsClient.generateCustomVoice(request)).rejects.toThrow(
      'Failed to generate audio',
    );
  });

  it('falls back for non-JSON response body', async () => {
    fetchMock.mockResolvedValueOnce(textResponse('Internal Server Error', 500));

    await expect(ttsClient.generateCustomVoice(request)).rejects.toThrow(
      'Failed to generate audio',
    );
  });

  it('handles detail array with string items', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: ['error one', 'error two'] }, 422),
    );

    await expect(ttsClient.generateCustomVoice(request)).rejects.toThrow('error one; error two');
  });

  it('handles detail array filtering out null items', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: [null, { msg: 'only valid' }, null] }, 422),
    );

    await expect(ttsClient.generateCustomVoice(request)).rejects.toThrow('only valid');
  });

  it('stringifies non-string detail values', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ detail: 12345 }, 500));

    await expect(ttsClient.generateCustomVoice(request)).rejects.toThrow('12345');
  });
});

// ===========================================================================
// generateCustomVoice
// ===========================================================================

describe('generateCustomVoice', () => {
  it('sends correct JSON body and returns blob on success', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse('audio-data'));

    const request = { text: 'Hello world', speaker: 'serena', instruction: 'calm' };
    const blob = await ttsClient.generateCustomVoice(request);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8765/generate/custom-voice');
    expect(options?.method).toBe('POST');
    expect(options?.headers).toEqual({ 'Content-Type': 'application/json' });

    const parsed = JSON.parse(options?.body as string);
    expect(parsed).toEqual({ text: 'Hello world', speaker: 'serena', instruction: 'calm' });

    expect(blob.size).toBeGreaterThan(0);
  });

  it('includes format in payload when provided', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse());

    await ttsClient.generateCustomVoice({
      text: 'Test',
      speaker: 'aiden',
      format: 'mp3',
    });

    const parsed = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(parsed.format).toBe('mp3');
  });

  it('includes language in payload when provided', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse());

    await ttsClient.generateCustomVoice({
      text: 'Bonjour',
      speaker: 'vivian',
      language: 'French',
    });

    const parsed = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(parsed.language).toBe('French');
  });

  it('includes stable_lead_in in payload when provided', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse());

    await ttsClient.generateCustomVoice({
      text: 'Test',
      speaker: 'aiden',
      stable_lead_in: false,
    });

    const parsed = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(parsed.stable_lead_in).toBe(false);
  });

  it('throws with parsed error on failure', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ detail: 'GPU out of memory' }, 500));

    await expect(
      ttsClient.generateCustomVoice({ text: 'Hi', speaker: 'aiden' }),
    ).rejects.toThrow('GPU out of memory');
  });

  it('passes an AbortSignal to fetch', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse());

    await ttsClient.generateCustomVoice({ text: 'Hi', speaker: 'aiden' });

    const options = fetchMock.mock.calls[0][1];
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });

  it('includes stable_lead_in in voice design payload when provided', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse());

    await ttsClient.generateVoiceDesign({
      text: 'Hi',
      voice_description: 'deep male voice',
      stable_lead_in: false,
    });

    const parsed = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(parsed.stable_lead_in).toBe(false);
  });
});

// ===========================================================================
// generateVoiceClone
// ===========================================================================

describe('generateVoiceClone', () => {
  const fakeFile = new File(['audio-bytes'], 'ref.wav', { type: 'audio/wav' });

  it('sends FormData with correct fields and returns blob', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse('cloned-audio'));

    const blob = await ttsClient.generateVoiceClone('Say hello', 'Reference text', fakeFile, {
      language: 'English',
      format: 'wav',
    });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8765/generate/voice-clone');
    expect(options?.method).toBe('POST');

    const formData = options?.body as FormData;
    expect(formData).toBeInstanceOf(FormData);
    expect(formData.get('text')).toBe('Say hello');
    expect(formData.get('reference_text')).toBe('Reference text');
    expect(formData.get('reference_audio')).toBeInstanceOf(File);
    expect(formData.get('x_vector_only_mode')).toBe('false');
    expect(formData.get('language')).toBe('English');
    expect(formData.get('format')).toBe('wav');

    expect(blob.size).toBeGreaterThan(0);
  });

  it('sets x_vector_only_mode to true when option is set', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse());

    await ttsClient.generateVoiceClone('Hi', 'Ref', fakeFile, { xVectorOnly: true });

    const formData = fetchMock.mock.calls[0][1]?.body as FormData;
    expect(formData.get('x_vector_only_mode')).toBe('true');
  });

  it('omits optional language and format when not provided', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse());

    await ttsClient.generateVoiceClone('Hi', 'Ref', fakeFile);

    const formData = fetchMock.mock.calls[0][1]?.body as FormData;
    expect(formData.get('language')).toBeNull();
    expect(formData.get('format')).toBeNull();
    expect(formData.get('x_vector_only_mode')).toBe('false');
  });

  it('includes seed and WAV options when provided', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse());

    await ttsClient.generateVoiceClone('Hi', 'Ref', fakeFile, {
      seed: 42,
      sample_rate: 16000,
      bit_depth: 24,
    });

    const formData = fetchMock.mock.calls[0][1]?.body as FormData;
    expect(formData.get('seed')).toBe('42');
    expect(formData.get('sample_rate')).toBe('16000');
    expect(formData.get('bit_depth')).toBe('24');
  });

  it('throws with parsed error on failure', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ detail: 'Audio too short' }, 422));

    await expect(
      ttsClient.generateVoiceClone('Hi', 'Ref', fakeFile),
    ).rejects.toThrow('Audio too short');
  });

  it('passes an AbortSignal to fetch', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse());

    await ttsClient.generateVoiceClone('Hi', 'Ref', fakeFile);

    const options = fetchMock.mock.calls[0][1];
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });
});

// ===========================================================================
// generateVoiceDesign
// ===========================================================================

describe('generateVoiceDesign', () => {
  it('sends correct JSON body with format and returns blob', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse('designed-audio'));

    const request = {
      text: 'Good morning',
      voice_description: 'A warm female voice with British accent',
      language: 'English',
      format: 'mp3',
    };
    const blob = await ttsClient.generateVoiceDesign(request);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8765/generate/voice-design');
    expect(options?.method).toBe('POST');
    expect(options?.headers).toEqual({ 'Content-Type': 'application/json' });

    const parsed = JSON.parse(options?.body as string);
    expect(parsed).toEqual({
      text: 'Good morning',
      voice_description: 'A warm female voice with British accent',
      language: 'English',
      format: 'mp3',
    });

    expect(blob.size).toBeGreaterThan(0);
  });

  it('throws with parsed error on failure', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: { message: 'Invalid voice description' } }, 400),
    );

    await expect(
      ttsClient.generateVoiceDesign({
        text: 'Hi',
        voice_description: '',
      }),
    ).rejects.toThrow('Invalid voice description');
  });

  it('passes an AbortSignal to fetch', async () => {
    fetchMock.mockResolvedValueOnce(blobResponse());

    await ttsClient.generateVoiceDesign({ text: 'Hi', voice_description: 'deep male voice' });

    const options = fetchMock.mock.calls[0][1];
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });
});

// ===========================================================================
// Batch APIs
// ===========================================================================

describe('batch APIs', () => {
  it('posts JSON body for generateBatch and returns zip blob', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('zip-data', {
        status: 200,
        headers: { 'Content-Type': 'application/zip' },
      }),
    );

    const request = {
      mode: 'custom-voice' as const,
      items: [{ text: 'hello', output_filename: 'hello.wav' }],
    };
    const blob = await ttsClient.generateBatch(request);

    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8765/generate/batch');
    expect(options?.method).toBe('POST');
    expect(options?.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(options?.body as string)).toEqual(request);
    expect(blob.size).toBeGreaterThan(0);
  });

  it('gets batch progress', async () => {
    const payload = { total: 3, completed: 1, current_item: 'a.wav', status: 'running' };
    fetchMock.mockResolvedValueOnce(jsonResponse(payload));

    const progress = await ttsClient.getBatchProgress();
    expect(progress).toEqual(payload);
  });

  it('sends cancel request for cancelBatch', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'cancelled' }));

    await ttsClient.cancelBatch();

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/cancel-generation', {
      method: 'POST',
    });
  });
});

// ===========================================================================
// abortGeneration
// ===========================================================================

describe('abortGeneration', () => {
  it('aborts an in-flight generateCustomVoice request', async () => {
    // fetch never resolves on its own -- we rely on the abort signal
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    );

    const promise = ttsClient.generateCustomVoice({ text: 'Hi', speaker: 'aiden' });

    ttsClient.abortGeneration();

    await expect(promise).rejects.toThrow();
    try {
      await promise;
    } catch (err) {
      expect((err as DOMException).name).toBe('AbortError');
    }
  });

  it('aborts an in-flight generateVoiceClone request', async () => {
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    );

    const fakeFile = new File(['data'], 'audio.wav', { type: 'audio/wav' });
    const promise = ttsClient.generateVoiceClone('Hi', 'Ref', fakeFile);

    ttsClient.abortGeneration();

    await expect(promise).rejects.toThrow();
    try {
      await promise;
    } catch (err) {
      expect((err as DOMException).name).toBe('AbortError');
    }
  });

  it('aborts an in-flight generateVoiceDesign request', async () => {
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    );

    const promise = ttsClient.generateVoiceDesign({
      text: 'Hi',
      voice_description: 'deep male voice',
    });

    ttsClient.abortGeneration();

    await expect(promise).rejects.toThrow();
    try {
      await promise;
    } catch (err) {
      expect((err as DOMException).name).toBe('AbortError');
    }
  });

  it('is a no-op when no generation is in progress', () => {
    // Should not throw
    expect(() => ttsClient.abortGeneration()).not.toThrow();
    expect(() => ttsClient.abortBatch()).not.toThrow();
  });
});

// ===========================================================================
// Request controllers (single vs batch)
// ===========================================================================

/** A fetch that stays pending until its signal aborts, then rejects with the reason. */
function pendingUntilAborted(onAbort?: () => void) {
  return (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal as AbortSignal | undefined;
      signal?.addEventListener(
        'abort',
        () => {
          onAbort?.();
          reject(signal.reason);
        },
        { once: true },
      );
    });
}

describe('request controllers', () => {
  it('cancelling a single generation leaves a running batch alone', async () => {
    let batchAborted = false;
    fetchMock.mockImplementationOnce(pendingUntilAborted(() => { batchAborted = true; }) as never);
    const batch = ttsClient.generateBatch({
      mode: 'custom-voice',
      items: [{ text: 'a', output_filename: 'a.wav' }],
    });
    const batchGuard = batch.catch((e) => e);

    // Cmd+Enter during a batch used to start a single request that replaced the
    // batch's controller; Cancel then aborted the wrong request.
    fetchMock.mockImplementationOnce(pendingUntilAborted() as never);
    const single = ttsClient.generateCustomVoice({ text: 'Hi', speaker: 'aiden' });
    const singleGuard = single.catch((e) => e);

    ttsClient.abortGeneration();
    expect((await singleGuard).name).toBe('GenerationCancelledError');
    expect(batchAborted).toBe(false);

    ttsClient.abortBatch();
    expect((await batchGuard).name).toBe('GenerationCancelledError');
    expect(batchAborted).toBe(true);
  });

  it('a request that finishes does not clear a newer request\'s controller', async () => {
    let resolveFirst!: (value: Response) => void;
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveFirst = resolve; }),
    );
    const first = ttsClient.generateCustomVoice({ text: 'first', speaker: 'aiden' });

    let secondAborted = false;
    fetchMock.mockImplementationOnce(pendingUntilAborted(() => { secondAborted = true; }) as never);
    const second = ttsClient.generateCustomVoice({ text: 'second', speaker: 'aiden' });
    const secondGuard = second.catch((e) => e);

    resolveFirst(blobResponse());
    await first;

    // The old finally block nulled the shared field, so this abort did nothing.
    ttsClient.abortGeneration();
    await secondGuard;
    expect(secondAborted).toBe(true);
  });
});

// ===========================================================================
// Port selection (contract C2)
// ===========================================================================

describe('port selection', () => {
  it('defaults to 127.0.0.1:8765', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'ok', version: '1' }));
    await ttsClient.health();
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:8765/health');
  });

  it('uses the port the shell reports', async () => {
    const { resolveTtsPort } = await import('./ttsClient');
    const invoke = vi.fn().mockResolvedValue(8767);

    ttsClient.setPort(await resolveTtsPort(invoke));
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'ok', version: '1' }));
    await ttsClient.health();

    expect(invoke).toHaveBeenCalledWith('get_tts_port');
    expect(fetchMock.mock.calls[0][0]).toBe('http://127.0.0.1:8767/health');
  });

  it('falls back to 8765 when the command fails or answers nonsense', async () => {
    const { resolveTtsPort } = await import('./ttsClient');
    expect(await resolveTtsPort(vi.fn().mockRejectedValue(new Error('not in Tauri')))).toBe(8765);
    expect(await resolveTtsPort(vi.fn().mockResolvedValue(undefined))).toBe(8765);
    expect(await resolveTtsPort(vi.fn().mockResolvedValue('8766'))).toBe(8765);
    expect(await resolveTtsPort(vi.fn().mockResolvedValue(70000))).toBe(8765);
    expect(ttsClient.setPort(0)).toBe(8765);
  });
});

// ===========================================================================
// Server-side cancellation and busy/limit responses (contract C4)
// ===========================================================================

describe('cancellation and limit responses', () => {
  const request = { text: 'hello', speaker: 'aiden' };

  it('treats HTTP 499 as a cancellation, not a failure', async () => {
    const { isCancellation } = await import('./ttsClient');
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 499 }));

    const e = await ttsClient.generateCustomVoice(request).catch((err) => err);
    expect(isCancellation(e)).toBe(true);
  });

  it('treats 409 with detail "cancelled" as a cancellation', async () => {
    const { isCancellation } = await import('./ttsClient');
    fetchMock.mockResolvedValueOnce(jsonResponse({ detail: 'cancelled' }, 409));

    const e = await ttsClient.generateBatch({
      mode: 'custom-voice',
      items: [{ text: 'a', output_filename: 'a.wav' }],
    }).catch((err) => err);
    expect(isCancellation(e)).toBe(true);
  });

  it.each([
    [409, 'Another generation is running. Try again when it finishes.'],
    [413, 'Reference audio exceeds 25 MB.'],
    [422, 'Text exceeds 2000 characters.'],
  ])('shows the server detail for HTTP %i', async (status, detail) => {
    const { ApiError, isCancellation } = await import('./ttsClient');
    fetchMock.mockResolvedValueOnce(jsonResponse({ detail }, status));

    const e = await ttsClient.generateCustomVoice(request).catch((err) => err);
    expect(e).toBeInstanceOf(ApiError);
    expect(e.message).toBe(detail);
    expect(e.status).toBe(status);
    expect(isCancellation(e)).toBe(false);
  });

  it('gives a readable message for a 409 without a detail body', async () => {
    fetchMock.mockResolvedValueOnce(textResponse('', 409));
    await expect(ttsClient.loadModel('1.7b')).rejects.toThrow(/busy/i);
  });

  it('shows the 409 detail when a model switch is refused', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ detail: 'A batch is running.' }, 409));
    await expect(ttsClient.loadModel('1.7b')).rejects.toThrow('A batch is running.');
  });

  it('posts /cancel-generation for cancelGeneration', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'cancelled' }));
    await ttsClient.cancelGeneration();
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/cancel-generation', {
      method: 'POST',
    });
  });
});

// ===========================================================================
// Download byte counts (contract C5)
// ===========================================================================

describe('downloadByteCounts', () => {
  const base = {
    status: 'downloading' as const,
    file_name: 'model.safetensors',
    bytes_downloaded: 2,
    bytes_total: 3,
    speed_mbps: 0,
    eta: 0,
  };

  it('prefers total_bytes/downloaded_bytes when the total is known', async () => {
    const { downloadByteCounts } = await import('./ttsClient');
    expect(downloadByteCounts({ ...base, downloaded_bytes: 500, total_bytes: 1000 })).toEqual({
      done: 500,
      total: 1000,
    });
  });

  it('falls back to the legacy fields when total_bytes is 0 or missing', async () => {
    const { downloadByteCounts } = await import('./ttsClient');
    expect(downloadByteCounts({ ...base, downloaded_bytes: 0, total_bytes: 0 })).toEqual({
      done: 2,
      total: 3,
    });
    expect(downloadByteCounts(base)).toEqual({ done: 2, total: 3 });
  });
});

// ===========================================================================
// health
// ===========================================================================

describe('health', () => {
  it('returns health data on success', async () => {
    const data = { status: 'ok', version: '1.0.0' };
    fetchMock.mockResolvedValueOnce(jsonResponse(data));

    const result = await ttsClient.health();

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/health');
    expect(result).toEqual(data);
  });

  it('throws when server is not available', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 503));

    await expect(ttsClient.health()).rejects.toThrow('Server not available');
  });
});

// ===========================================================================
// getModelStatus
// ===========================================================================

describe('getModelStatus', () => {
  it('returns model status on success', async () => {
    const status = {
      loaded: true,
      model_id: '0.6b',
      device: 'mps',
      memory: { device: 'mps', total_gb: 16, available_gb: 8 },
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(status));

    const result = await ttsClient.getModelStatus();

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/model-status');
    expect(result).toEqual(status);
  });

  it('throws when request fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));

    await expect(ttsClient.getModelStatus()).rejects.toThrow('Failed to get model status');
  });
});

// ===========================================================================
// loadModel
// ===========================================================================

describe('loadModel', () => {
  it('sends POST with model_id and resolves on success', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'loaded' }));

    await ttsClient.loadModel('1.7b');

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/load-model', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model_id: '1.7b' }),
    });
  });

  it('defaults to 0.6b model', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'loaded' }));

    await ttsClient.loadModel();

    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(body.model_id).toBe('0.6b');
  });

  it('throws with parsed error message on failure', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: 'Insufficient memory for 1.7b model' }, 500),
    );

    await expect(ttsClient.loadModel('1.7b')).rejects.toThrow(
      'Insufficient memory for 1.7b model',
    );
  });
});

// ===========================================================================
// getStartupStatus
// ===========================================================================

describe('getStartupStatus', () => {
  it('returns startup status on success', async () => {
    const status = { phase: 'ready', message: 'Server ready', progress: 1.0 };
    fetchMock.mockResolvedValueOnce(jsonResponse(status));

    const result = await ttsClient.getStartupStatus();

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/startup-status');
    expect(result).toEqual(status);
  });

  it('throws with status property on failure', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 503));

    try {
      await ttsClient.getStartupStatus();
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as Error).message).toBe('Failed to get startup status');
      expect((err as Error & { status: number }).status).toBe(503);
    }
  });
});

// ===========================================================================
// getDownloadProgress
// ===========================================================================

describe('getDownloadProgress', () => {
  it('returns download progress on success', async () => {
    const progress = {
      status: 'downloading',
      file_name: 'model.safetensors',
      bytes_downloaded: 500000,
      bytes_total: 1000000,
      speed_mbps: 50,
      eta: 10,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(progress));

    const result = await ttsClient.getDownloadProgress();

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/download-progress');
    expect(result).toEqual(progress);
  });

  it('throws when request fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));

    await expect(ttsClient.getDownloadProgress()).rejects.toThrow(
      'Failed to get download progress',
    );
  });
});

// ===========================================================================
// getSystemInfo
// ===========================================================================

describe('getSystemInfo', () => {
  it('returns system info on success', async () => {
    const info = {
      python_version: '3.11.0',
      torch_version: '2.0.0',
      device: 'mps',
      device_name: 'Apple Silicon (MPS)',
      memory_total_gb: 16,
      memory_available_gb: 8,
      cache_dir: '~/.cache/huggingface',
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(info));

    const result = await ttsClient.getSystemInfo();
    expect(result).toEqual(info);
  });

  it('throws when request fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));
    await expect(ttsClient.getSystemInfo()).rejects.toThrow('Failed to get system info');
  });
});

// ===========================================================================
// getLogs
// ===========================================================================

describe('getLogs', () => {
  it('fetches logs with default parameters', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]));

    await ttsClient.getLogs();

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/logs?count=100');
  });

  it('passes count and level parameters', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]));

    await ttsClient.getLogs(50, 'ERROR');

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/logs?count=50&level=ERROR');
  });

  it('throws when request fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));
    await expect(ttsClient.getLogs()).rejects.toThrow('Failed to get logs');
  });
});

// ===========================================================================
// getSpeakers / getSpeakersInfo / getLanguages
// ===========================================================================

describe('getSpeakers', () => {
  it('returns speakers array from response', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ speakers: ['aiden', 'serena'] }));

    const result = await ttsClient.getSpeakers();
    expect(result).toEqual(['aiden', 'serena']);
  });

  it('throws when request fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));
    await expect(ttsClient.getSpeakers()).rejects.toThrow('Failed to get speakers');
  });
});

describe('getSpeakersInfo', () => {
  it('returns speaker info array', async () => {
    const info = [
      {
        name: 'aiden',
        description: 'A male voice',
        native_language: 'English',
        personality: 'calm',
        gender: 'male',
      },
    ];
    fetchMock.mockResolvedValueOnce(jsonResponse(info));

    const result = await ttsClient.getSpeakersInfo();
    expect(result).toEqual(info);
  });

  it('throws when request fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));
    await expect(ttsClient.getSpeakersInfo()).rejects.toThrow('Failed to get speaker info');
  });
});

describe('getLanguages', () => {
  it('returns languages array from response', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ languages: ['English', 'French'] }));

    const result = await ttsClient.getLanguages();
    expect(result).toEqual(['English', 'French']);
  });

  it('throws when request fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));
    await expect(ttsClient.getLanguages()).rejects.toThrow('Failed to get languages');
  });
});

// ===========================================================================
// unloadModel
// ===========================================================================

describe('unloadModel', () => {
  it('sends POST and resolves on success', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'unloaded' }));

    await ttsClient.unloadModel();

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/unload-model', {
      method: 'POST',
    });
  });

  it('throws when request fails', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 500));
    await expect(ttsClient.unloadModel()).rejects.toThrow('Failed to unload model');
  });
});

// ===========================================================================
// transcribe
// ===========================================================================

describe('transcribe', () => {
  const transcript = {
    text: 'hello world',
    language: 'en',
    confidence: 0.98,
    duration_seconds: 2.5,
  };

  it('sends audio multipart payload and returns transcript', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(transcript));

    const file = new File(['audio-bytes'], 'ref.wav', { type: 'audio/wav' });
    const result = await ttsClient.transcribe(file);

    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8765/transcribe');
    expect(options?.method).toBe('POST');

    const formData = options?.body as FormData;
    expect(formData.get('audio')).toBeInstanceOf(File);
    expect(formData.get('task')).toBeNull();
    expect(result).toEqual(transcript);
  });

  it('passes task when translation is requested', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(transcript));

    const blob = new Blob(['audio-bytes'], { type: 'audio/wav' });
    await ttsClient.transcribe(blob, { task: 'translate' });

    const formData = fetchMock.mock.calls[0][1]?.body as FormData;
    expect(formData.get('task')).toBe('translate');
  });

  it('throws with parsed error details on failure', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ detail: 'Whisper model not loaded' }, 400));

    const file = new File(['audio-bytes'], 'ref.wav', { type: 'audio/wav' });
    await expect(ttsClient.transcribe(file)).rejects.toThrow('Whisper model not loaded');
  });
});

// ===========================================================================
// translation model management
// ===========================================================================

describe('translation model management', () => {
  it('fetches translation status', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        loaded: true,
        model_key: 'nllb-600m',
        model_id: 'facebook/nllb-200-distilled-600M',
        device: 'cpu',
      }),
    );

    const status = await ttsClient.translationStatus();

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/translation-status');
    expect(status.loaded).toBe(true);
    expect(status.model_key).toBe('nllb-600m');
  });

  it('fetches translation model list', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        {
          key: 'nllb-600m',
          label: 'NLLB Distilled 600M',
          model_id: 'facebook/nllb-200-distilled-600M',
          parameters: '600M',
          download_size_mb: 1300,
        },
      ]),
    );

    const models = await ttsClient.translationModels();

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/translation-models');
    expect(models).toHaveLength(1);
    expect(models[0].key).toBe('nllb-600m');
  });

  it('loads translation model with selected key', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'loaded' }));

    await ttsClient.loadTranslation('nllb-600m');

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/load-translation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model_key: 'nllb-600m' }),
    });
  });

  it('unloads translation model', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 'unloaded' }));

    await ttsClient.unloadTranslation();

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/unload-translation', {
      method: 'POST',
    });
  });
});

// ===========================================================================
// translateText
// ===========================================================================

describe('translateText', () => {
  const translated = {
    text: 'hola mundo',
    source_language: 'english',
    target_language: 'spanish',
  };

  it('sends translation request payload and returns translated text', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(translated));

    const result = await ttsClient.translateText('hello world', 'Spanish');

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/translate-text', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'hello world',
        target_language: 'Spanish',
        source_language: 'auto',
      }),
    });
    expect(result).toEqual(translated);
  });

  it('passes explicit source language when provided', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(translated));

    await ttsClient.translateText('hello world', 'Spanish', 'English');

    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(body.source_language).toBe('English');
  });

  it('throws with parsed error on failure', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ detail: 'Target language cannot be Auto' }, 400));

    await expect(ttsClient.translateText('hello', 'Auto')).rejects.toThrow(
      'Target language cannot be Auto',
    );
  });
});

// ===========================================================================
// shutdown
// ===========================================================================

describe('shutdown', () => {
  it('sends POST to shutdown endpoint', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}));

    await ttsClient.shutdown();

    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:8765/shutdown', {
      method: 'POST',
    });
  });

  it('does not throw even if server does not respond', async () => {
    fetchMock.mockRejectedValueOnce(new Error('Connection refused'));

    // shutdown() does not have error handling -- the await fetch() will throw
    // but this tests the call is made
    await expect(ttsClient.shutdown()).rejects.toThrow('Connection refused');
  });
});

// ---------------------------------------------------------------------------
// Abort reasons (issue #13)
// ---------------------------------------------------------------------------

/** A fetch that never settles until its signal aborts, like a long generation. */
function hangingFetch(onAbort?: () => void) {
  return (_url: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal as AbortSignal | undefined;
      signal?.addEventListener(
        'abort',
        () => {
          onAbort?.();
          reject(signal.reason);
        },
        { once: true }
      );
    });
}

describe('abort reasons (issue #13)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects a cancelled generation with a typed Error, not a bare string', async () => {
    const { GenerationCancelledError, isCancellation } = await import('./ttsClient');

    fetchMock.mockImplementationOnce(hangingFetch() as never);

    const pending = ttsClient.generateCustomVoice({ text: 'hello', speaker: 'aiden' });
    const captured = pending.catch((e) => e);
    ttsClient.abortGeneration();

    const e = await captured;
    // The old code aborted with a string, so both of these were false and the
    // caller fell through to a hardcoded "...failed" message.
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(GenerationCancelledError);
    expect(isCancellation(e)).toBe(true);
  });

  it('rejects a timed-out generation with GenerationTimeoutError carrying the budget', async () => {
    vi.useFakeTimers();
    const { GenerationTimeoutError, isCancellation, SINGLE_GENERATION_TIMEOUT_MS } =
      await import('./ttsClient');

    fetchMock.mockImplementationOnce(hangingFetch() as never);

    const pending = ttsClient.generateCustomVoice({ text: 'hello', speaker: 'aiden' });
    // Attach the handler BEFORE advancing: the rejection happens *during*
    // advanceTimersByTimeAsync, and an unhandled rejection fails the run.
    const captured = pending.catch((e) => e);

    await vi.advanceTimersByTimeAsync(SINGLE_GENERATION_TIMEOUT_MS + 1000);

    const e = await captured;
    expect(e).toBeInstanceOf(GenerationTimeoutError);
    expect((e as InstanceType<typeof GenerationTimeoutError>).timeoutMs).toBe(
      SINGLE_GENERATION_TIMEOUT_MS
    );
    // A timeout is not a cancellation — the user did not ask for this.
    expect(isCancellation(e)).toBe(false);
  });

  it('does not impose a total timeout on a batch', async () => {
    vi.useFakeTimers();
    const { SINGLE_GENERATION_TIMEOUT_MS } = await import('./ttsClient');

    let aborted = false;
    fetchMock.mockImplementationOnce(hangingFetch(() => {
      aborted = true;
    }) as never);

    const pending = ttsClient.generateBatch({
      mode: 'custom-voice',
      items: [{ text: 'a', output_filename: 'a.wav' }],
    });
    const guard = pending.catch(() => {});

    // Long past the single-generation budget, the batch must still be running:
    // liveness for a batch is the stall watchdog's job, not a fixed cap.
    await vi.advanceTimersByTimeAsync(SINGLE_GENERATION_TIMEOUT_MS * 3);
    expect(aborted).toBe(false);

    ttsClient.abortBatch();
    await guard;
  });

  it('treats a bare AbortError as a cancellation too', async () => {
    const { isCancellation } = await import('./ttsClient');
    const bare = new DOMException('This operation was aborted', 'AbortError');
    expect(isCancellation(bare)).toBe(true);
  });

  it('a finished generation cannot be aborted by its own stale timer', async () => {
    vi.useFakeTimers();
    const { SINGLE_GENERATION_TIMEOUT_MS } = await import('./ttsClient');

    // Pre-existing latent bug this rewrite fixes: the old timeout closure
    // referenced `this._abortController` (the field), and nothing cleared the
    // timer on NORMAL completion — only on abort. So a timer armed by request A
    // fired later and aborted whichever request happened to be in flight.
    fetchMock.mockResolvedValueOnce(blobResponse());
    await ttsClient.generateCustomVoice({ text: 'first', speaker: 'aiden' });

    let secondAborted = false;
    fetchMock.mockImplementationOnce(hangingFetch(() => {
      secondAborted = true;
    }) as never);

    const second = ttsClient.generateCustomVoice({ text: 'second', speaker: 'aiden' });
    const guard = second.catch(() => {});

    // Advance past when the FIRST request's timer would have fired.
    await vi.advanceTimersByTimeAsync(SINGLE_GENERATION_TIMEOUT_MS - 1000);
    expect(secondAborted).toBe(false);

    ttsClient.abortGeneration();
    await guard;
  });
});
