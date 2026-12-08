<script lang="ts">
  import { untrack } from 'svelte';
  import { helpStore } from '$lib/stores/helpStore.svelte';
  import { modalDialog } from '$lib/actions/modalDialog';
  import SpeakerGallery from './SpeakerGallery.svelte';

  // Collapsible sections
  let expandedSections = $state<Set<string>>(new Set(['getting-started', 'model-list']));
  let sectionRefs: Record<string, HTMLDivElement> = {};

  function toggleSection(id: string) {
    if (expandedSections.has(id)) {
      expandedSections.delete(id);
    } else {
      expandedSections.add(id);
    }
    expandedSections = new Set(expandedSections); // trigger reactivity
  }

  function registerSection(node: HTMLDivElement, id: string) {
    sectionRefs[id] = node;
    if (helpStore.isOpen && helpStore.targetSection === id) {
      setTimeout(() => {
        node.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 0);
    }
    return {
      destroy() {
        if (sectionRefs[id] === node) {
          delete sectionRefs[id];
        }
      }
    };
  }

  // Runs when Help opens on a section (a '?' button). expandedSections is read
  // untracked: otherwise every later toggle re-ran this, re-opening the target
  // section and scrolling back to it, so it could never be collapsed.
  $effect(() => {
    if (!helpStore.isOpen || !helpStore.targetSection) return;
    const id = helpStore.targetSection;
    const expanded = untrack(() => expandedSections);
    if (!expanded.has(id)) {
      expandedSections = new Set([...expanded, id]);
    }
    const target = sectionRefs[id];
    if (target) {
      setTimeout(() => {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 0);
    }
  });

  const supportedLanguages = [
    'Chinese',
    'English',
    'Japanese',
    'Korean',
    'German',
    'French',
    'Russian',
    'Portuguese',
    'Spanish',
    'Italian',
  ];

  const modelGroups = [
    {
      title: '1.7B Models',
      rows: [
        {
          model: 'Qwen3-TTS-12Hz-1.7B-VoiceDesign',
          features: 'Voice design from description',
          languages: '10 languages',
          streaming: 'Yes',
          instruction: 'Yes',
        },
        {
          model: 'Qwen3-TTS-12Hz-1.7B-CustomVoice',
          features: 'Preset timbres with instruction control',
          languages: '10 languages',
          streaming: 'Yes',
          instruction: 'Yes',
        },
        {
          model: 'Qwen3-TTS-12Hz-1.7B-Base',
          features: '3-second rapid voice clone, base for fine-tuning',
          languages: '10 languages',
          streaming: 'Yes',
          instruction: 'No',
        },
      ],
    },
    {
      title: '0.6B Models',
      rows: [
        {
          model: 'Qwen3-TTS-12Hz-0.6B-CustomVoice',
          features: 'Preset timbres (fast, lightweight)',
          languages: '10 languages',
          streaming: 'Yes',
          // Not "Limited": qwen_tts discards the instruction outright on this
          // model (`if tts_model_size in "0b6": instruct = None`).
          instruction: 'Ignored',
        },
        {
          model: 'Qwen3-TTS-12Hz-0.6B-Base',
          features: '3-second rapid voice clone, base for fine-tuning',
          languages: '10 languages',
          streaming: 'Yes',
          instruction: 'No',
        },
      ],
    },
  ];

  const keyFeatures = [
    'Powerful speech representation via the Qwen3-TTS-Tokenizer-12Hz.',
    'Universal end-to-end architecture with discrete multi-codebook LM.',
    'Dual-track hybrid streaming for low-latency generation.',
    'Instruction-driven control over timbre, emotion, and prosody.',
  ];

  const performanceHighlights = [
    'Voice Design: reported to outperform closed-source baselines on InstructTTS-Eval.',
    'Voice Control: reported WER 2.34% with strong style control fidelity.',
    'Voice Clone: reported average WER 1.835 and speaker similarity 0.789 across 10 languages.',
    'Cross-lingual cloning reported to exceed prior open-source baselines.',
  ];

  const tokenizerHighlights = [
    'PESQ: 3.21 (wideband), 3.68 (narrowband).',
    'STOI: 0.96.',
    'UTMOS: 4.16.',
    'Speaker similarity: 0.95.',
  ];

  const examplePrompts = [
    {
      label: 'Voice Design (English)',
      text: 'A relaxed, naturally expressive male voice in his late twenties with a warm, conversational tone and clear articulation.',
    },
    {
      label: 'Voice Design (Character)',
      text: 'Older gentleman, early 60s, confident and authoritative, slightly gravelly texture, measured pace.',
    },
    {
      label: 'Instruction Control',
      text: 'Speak with a very sad, tearful voice. Keep the pace slow and the volume low.',
    },
    {
      label: 'Instruction Control (Energy)',
      text: 'Fast-paced delivery, bright tone, excited and upbeat with clear emphasis on key words.',
    },
  ];

  type Section = {
    id: string;
    title: string;
    type: 'text' | 'models' | 'voice-guides' | 'examples' | 'timbres' | 'advanced' | 'performance' | 'tokenizer';
    content?: string;
    subsections?: { title: string; text: string }[];
  };

  const sections: Section[] = [
    {
      id: 'getting-started',
      title: 'Getting Started',
      type: 'text',
      content: `PrivateVoice is a personal voice studio that runs entirely on your machine. No cloud services, no subscriptions, no telemetry — just text-to-speech powered by Qwen3-TTS. Tested on macOS with Apple Silicon; Windows and Linux builds are provided but untested (see System Requirements).

Three modes to explore:
  - Custom Voice — Use preset speakers with optional style instructions
  - Voice Clone — Clone any voice from a short audio sample
  - Voice Design — Create new voices from natural language descriptions

Model mapping:
  - Custom Voice uses CustomVoice models
  - Voice Clone uses Base models
  - Voice Design uses the VoiceDesign model`
    },
    {
      id: 'model-list',
      title: 'Model List',
      type: 'models',
    },
    {
      id: 'custom-voice',
      title: 'Custom Voice',
      type: 'voice-guides',
      subsections: [
        { title: 'Preset timbres', text: 'Choose from 9 preset speakers spanning English, Chinese, Japanese, and Korean. Each timbre has distinct age, gender, and dialect characteristics.' },
        { title: 'Instruction control', text: 'Style instructions control tone, emotion, pace, and emphasis. Style instructions work on the 1.7B CustomVoice model only. The 0.6B CustomVoice model is faster but ignores style instructions.' },
        { title: 'Best results', text: 'Keep instructions concise and direct. Combine 2-3 attributes (emotion + pace + texture) for consistent output.' },
      ]
    },
    {
      id: 'voice-clone',
      title: 'Voice Clone',
      type: 'voice-guides',
      subsections: [
        { title: 'Base models required', text: 'Voice Clone requires a Base model (0.6B Base or 1.7B Base). Import or record 5-15 seconds of clean audio for best results.' },
        { title: 'Transcript matters', text: 'Provide an accurate transcript when possible. Low-quality mode can run without a transcript but gives less stable results.' },
        { title: 'Audio tips', text: 'Use a quiet room, consistent volume, and avoid overlapping speech or music.' },
      ]
    },
    {
      id: 'voice-design',
      title: 'Voice Design',
      type: 'voice-guides',
      subsections: [
        { title: 'VoiceDesign model required', text: 'Voice Design needs the 1.7B VoiceDesign model.' },
        { title: 'Describe the voice', text: 'Include age, gender, accent, emotion, pacing, and texture. The more specific you are, the closer the result.' },
        { title: 'Iterate quickly', text: 'Use short texts for fast iteration, then generate longer passages once the style is dialed in.' },
      ]
    },
    {
      id: 'voice-controls',
      title: 'What You Can Control (and What You Cannot)',
      type: 'voice-guides',
      subsections: [
        {
          title: 'There are no speed, pitch, or emphasis sliders',
          text: 'Qwen3-TTS exposes no numeric parameters for rate, pitch, emphasis, or volume — the model has no such inputs. Prosody is controlled entirely through style instruction text. Ask for "speaking at an extremely slow pace" or "clear emphasis on key words" and the model interprets it.',
        },
        {
          title: 'Style instructions work on two models only',
          text: 'Instruction control is available on 1.7B CustomVoice and 1.7B VoiceDesign. The 0.6B CustomVoice model discards instructions entirely — it renders the speaker\'s default style no matter what you type. Voice Clone accepts no instructions on any model.',
        },
        {
          title: 'Style preset chips',
          text: 'In Custom Voice with the 1.7B Custom model loaded, one-click chips cover Happy, Sad, Angry, Whisper, Slow, Fast, Low pitch, Formal and Excited. These are the closest thing to speed and emphasis controls. They are hidden on 0.6B because that model would ignore them.',
        },
        {
          title: 'Cloned voices cannot use Custom Voice controls',
          text: 'A cloned voice reproduces the timbre of your reference recording and can only be rendered in Voice Clone mode, on a Base model. Custom Voice renders the nine preset speakers only. This is why picking a saved voice under Voice → Saved switches the app to Voice Clone: it is the only mode that can render a voice other than the presets. To change how a cloned voice performs, change the reference recording — a calmer or faster reference produces a calmer or faster clone.',
        },
        {
          title: 'Seed',
          text: 'Generation samples randomly, so the same text produces slightly different audio each run. Pin a seed to make a result reproducible, and reuse that seed to regenerate the same delivery.',
        },
      ],
    },
    {
      id: 'batch-mode',
      title: 'Batch Mode',
      type: 'voice-guides',
      subsections: [
        {
          title: 'Which settings a batch uses',
          text: 'A batch applies your current voice configuration to every queued file: the mode, the loaded model, speaker and style instruction (Custom Voice), reference audio and transcript (Voice Clone), or voice description (Voice Design) — plus language, seed, and the export format, sample rate and bit depth from Settings. The "This batch will use" card above the file queue lists exactly what will be sent.',
        },
        {
          title: 'Changing settings during batch mode',
          text: 'The voice panel stays visible and editable while files are queued, so you can adjust the voice before starting. While a batch runs, the voice panel is dimmed and model switching is disabled. The batch uses the settings it started with, so changes apply to the next run. To change the voice, cancel, adjust, and start again.',
        },
        {
          title: 'One voice per batch',
          text: 'Every file in a batch is rendered with the same voice. To use different voices, run one batch per voice.',
        },
        {
          title: 'File size limit',
          text: 'Each file must be 2,000 characters or fewer — roughly two minutes of speech, which is close to the model\'s maximum output length. Longer files are rejected when you add them, naming the file so you can split it.',
        },
        {
          title: 'A batch is all-or-nothing',
          text: 'Results are packaged into a single ZIP once the last file finishes, so nothing is saved until the whole batch completes. Cancelling partway through, or stopping the app, discards the items generated so far. For a long run, prefer several smaller batches over one large one.',
        },
        {
          title: 'How long a batch takes',
          text: 'Time scales with the number of files. A single item takes seconds on a GPU but several minutes on a CPU-only machine, so a large batch can run for hours. Progress shows the current file and completed count. There is no overall time limit — a batch is considered healthy for as long as it keeps advancing.',
        },
        {
          title: 'Red rows in the Debug console',
          text: 'The Python machine-learning libraries write ordinary status messages to the error stream. These are informational, not failures — a batch that reports completed succeeded even if the Debug console showed warnings while it ran.',
        },
      ],
    },
    {
      id: 'examples',
      title: 'Example Prompts & Instructions',
      type: 'examples',
    },
    {
      id: 'timbres',
      title: 'Preset Timbres',
      type: 'timbres',
    },
    {
      id: 'advanced',
      title: 'Advanced: Architecture & Features',
      type: 'advanced',
    },
    {
      id: 'performance',
      title: 'Advanced: Performance Highlights',
      type: 'performance',
    },
    {
      id: 'tokenizer',
      title: 'Advanced: Tokenizer Metrics',
      type: 'tokenizer',
    },
    {
      id: 'system-requirements',
      title: 'System Requirements',
      type: 'text',
      content: `16GB+ RAM recommended. GPU strongly recommended for usable generation speeds.

Platforms:
  - macOS (Apple Silicon) - MPS acceleration. This is the platform releases are tested on.
  - Windows (x64) - builds are provided, untested. NVIDIA GPU (CUDA) or CPU.
  - Linux (x64: .deb, .rpm, AppImage) - builds are provided, untested. NVIDIA GPU (CUDA) or CPU.
  - Intel Macs are not supported.

Memory requirements:
  - 0.6B models: ~8GB RAM
  - 1.7B models: ~12GB RAM

First launch installs a local Python environment and dependencies (~2-5 min). Each model downloads from Hugging Face the first time you use it (about 2.5 GB for 0.6B models, 4.5 GB for 1.7B), at a fixed, pinned version.`
    },
    {
      id: 'privacy',
      title: 'Privacy & Network Use',
      type: 'text',
      content: `PrivateVoice sends no telemetry, analytics or crash reports. Your text, recordings, voices and generated audio stay on your computer.

The app goes online only to:
  - Install its Python runtime and packages on first launch, after an update, or after a Full rebuild.
  - Download each speech model from Hugging Face the first time you use it, at a fixed, pinned version. Models already downloaded are used offline.
  - Download the speech-recognition model from Hugging Face the first time you use Auto-transcribe (if enabled).

Links to GitHub and other sites open in your browser only when you click them.`
    },
    {
      id: 'tips',
      title: 'Tips & Tricks',
      type: 'text',
      content: `Design-to-clone workflow: Use Voice Design to create a unique voice, record yourself imitating it, then use Voice Clone to refine it.

Getting the best quality:
  - Use the 1.7B models for important work
  - Keep text under 500 characters for best results
  - For Voice Clone, provide accurate transcripts when possible`
    },
    {
      id: 'troubleshooting',
      title: 'Troubleshooting',
      type: 'voice-guides',
      subsections: [
        {
          title: "Model won't load",
          text: "Check available memory: 0.6B models need ~8GB RAM, 1.7B models need ~12GB. Close other apps to free memory. If the download stalls, check your network — models are about 2.5-4.5 GB. On first launch, the app installs a local Python environment which can take several minutes."
        },
        {
          title: "No audio output",
          text: "Check your system audio output device in System Settings > Sound. Try playing audio in another app. If the generate button completes but no waveform appears, check the error banner at the top of the window."
        },
        {
          title: "Voice Clone recording not working",
          text: "Microphone recording requires a production build (installed app). In development mode, the WebView may block microphone access — use the Import button to load a pre-recorded audio file instead. On Windows, microphone permissions are auto-granted on first launch."
        },
        {
          title: "Generation taking too long",
          text: "Typical times: 0.6B model 5-15s, 1.7B model 15-60s depending on text length and GPU. CPU-only mode is significantly slower. Longer text takes more time — try shorter passages first. Cancel asks the engine to stop; it may finish the step it is on first, and the button shows “Stopping...” until it has."
        },
        {
          title: "Wrong model for mode",
          text: "Each mode requires specific models: Custom Voice needs CustomVoice models (0.6B/1.7B), Voice Clone needs Base models, Voice Design needs the 1.7B-Design model. The app shows a warning banner with a one-click model switch when you're in an incompatible mode."
        },
        {
          title: "Slow first launch",
          text: "On first run, PrivateVoice installs a local Python environment, creates a virtual environment, and installs dependencies. This one-time setup takes 2-5 minutes depending on your internet connection. Models download separately on first use (about 2.5 GB for 0.6B models, 4.5 GB for 1.7B). Subsequent launches start in seconds."
        },
      ]
    },
    {
      id: 'keyboard',
      title: 'Keyboard Shortcuts',
      type: 'text',
      content: `Playback:
  - Space - Play/pause audio

Generation:
  - Cmd/Ctrl + Enter - Generate
  - Cmd/Ctrl + S - Save to library

Navigation:
  - Cmd/Ctrl + 1/2/3 - Switch modes
  - Escape - Close the open panel or dialog, or cancel a rename

Shortcuts other than Escape are paused while a panel or dialog is open. Space
plays audio only when focus is not on a button, link or text field.`
    },
  ];
</script>

{#if helpStore.isOpen}
  <!-- Backdrop -->
  <button
    class="fixed inset-0 bg-black/60 backdrop-blur-sm z-50"
    onclick={() => helpStore.close()}
    aria-label="Close help"
    tabindex="-1"
  ></button>

  <!-- Panel -->
  <div
    class="fixed inset-y-0 right-0 w-full max-w-lg z-50 bg-[var(--color-bg-surface)] border-l border-[var(--color-border-default)] shadow-2xl overflow-y-auto overflow-x-hidden animate-slide-left"
    role="dialog"
    aria-modal="true"
    aria-labelledby="help-title"
    use:modalDialog={{ onClose: () => helpStore.close() }}
  >
    <!-- Header -->
    <div class="sticky top-0 flex items-center justify-between p-4 border-b border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)]">
      <h2 id="help-title" class="text-lg font-semibold text-[var(--color-text-primary)]">Help</h2>
      <button
        onclick={() => helpStore.close()}
        class="p-2 rounded-lg text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] transition-colors"
        aria-label="Close help"
      >
        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>

    <!-- Content -->
    <div class="p-4 space-y-2">
      {#each sections as section}
        <div class="rounded-lg border border-[var(--color-border-subtle)] overflow-hidden" use:registerSection={section.id}>
          <button
            class="w-full flex items-center justify-between p-4 text-left hover:bg-[var(--color-bg-hover)] transition-colors"
            onclick={() => toggleSection(section.id)}
            aria-expanded={expandedSections.has(section.id)}
          >
            <span class="text-sm font-semibold text-[var(--color-text-primary)] uppercase tracking-wider">
              {section.title}
            </span>
            <svg
              class="w-4 h-4 text-[var(--color-text-muted)] transition-transform {expandedSections.has(section.id) ? 'rotate-180' : ''}"
              fill="none" stroke="currentColor" viewBox="0 0 24 24"
            >
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
            </svg>
          </button>

          {#if expandedSections.has(section.id)}
            <div class="px-4 pb-4 text-sm text-[var(--color-text-secondary)] whitespace-pre-line space-y-3">
              {#if section.type === 'models'}
                <div class="text-xs text-[var(--color-text-muted)]">
                  Supported languages: {supportedLanguages.join(', ')}. Streaming support is a model capability; this app currently uses non-streaming generation.
                </div>
                {#each modelGroups as group}
                  <div class="space-y-2">
                    <div class="text-xs font-semibold text-[var(--color-text-primary)] uppercase tracking-wider">{group.title}</div>
                    <div class="overflow-x-auto">
                      <table class="min-w-full text-xs border-separate border-spacing-0">
                        <thead>
                          <tr class="text-left text-[var(--color-text-muted)]">
                            <th class="py-2 pr-3">Model</th>
                            <th class="py-2 pr-3">Features</th>
                            <th class="py-2 pr-3">Languages</th>
                            <th class="py-2 pr-3">Streaming</th>
                            <th class="py-2">Instruction</th>
                          </tr>
                        </thead>
                        <tbody>
                          {#each group.rows as row}
                            <tr class="border-t border-[var(--color-border-subtle)]">
                              <td class="py-2 pr-3 text-[var(--color-text-primary)]">{row.model}</td>
                              <td class="py-2 pr-3">{row.features}</td>
                              <td class="py-2 pr-3">{row.languages}</td>
                              <td class="py-2 pr-3">{row.streaming}</td>
                              <td class="py-2">{row.instruction}</td>
                            </tr>
                          {/each}
                        </tbody>
                      </table>
                    </div>
                  </div>
                {/each}
              {:else if section.type === 'voice-guides'}
                {#each section.subsections ?? [] as sub}
                  <div>
                    <h4 class="font-medium text-[var(--color-text-primary)] mb-1">{sub.title}</h4>
                    <p>{sub.text}</p>
                  </div>
                {/each}
              {:else if section.type === 'examples'}
                <div class="space-y-3">
                  {#each examplePrompts as example}
                    <div class="rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] p-3">
                      <div class="text-xs font-semibold text-[var(--color-text-primary)] mb-1">{example.label}</div>
                      <div class="text-xs text-[var(--color-text-secondary)]">{example.text}</div>
                    </div>
                  {/each}
                </div>
              {:else if section.type === 'timbres'}
                <SpeakerGallery />
              {:else if section.type === 'advanced'}
                <div class="space-y-2">
                  <div class="text-xs text-[var(--color-text-muted)]">
                    Highlights reported by the Qwen3-TTS release notes.
                  </div>
                  <ul class="list-disc pl-5 space-y-1">
                    {#each keyFeatures as feature}
                      <li>{feature}</li>
                    {/each}
                  </ul>
                </div>
              {:else if section.type === 'performance'}
                <div class="space-y-2">
                  <div class="text-xs text-[var(--color-text-muted)]">Reported evaluation highlights.</div>
                  <ul class="list-disc pl-5 space-y-1">
                    {#each performanceHighlights as item}
                      <li>{item}</li>
                    {/each}
                  </ul>
                </div>
              {:else if section.type === 'tokenizer'}
                <div class="space-y-2">
                  <div class="text-xs text-[var(--color-text-muted)]">Reported tokenizer reconstruction metrics.</div>
                  <ul class="list-disc pl-5 space-y-1">
                    {#each tokenizerHighlights as item}
                      <li>{item}</li>
                    {/each}
                  </ul>
                </div>
              {:else}
                {section.content}
              {/if}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  </div>
{/if}

<style>
  @keyframes slide-left {
    from {
      transform: translateX(100%);
    }
    to {
      transform: translateX(0);
    }
  }

  .animate-slide-left {
    animation: slide-left 0.3s cubic-bezier(0.4, 0, 0.2, 1) forwards;
  }
</style>
