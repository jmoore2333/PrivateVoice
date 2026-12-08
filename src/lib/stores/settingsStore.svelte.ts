/**
 * Settings store with persistence via localStorage (Tauri plugin-store for production).
 */

export interface Settings {
  theme: "light" | "dark" | "system";
  defaultModel: string;
  defaultSpeaker: string;
  autoLoadModel: boolean;
  showDebugOnStartup: boolean;
  stableCustomVoiceLeadIn: boolean;
  stableVoiceDesignLeadIn: boolean;
  // Audio settings
  exportFolder: string;
  exportFormat: "wav" | "mp3";
  wavSampleRate: number | null;
  wavBitDepth: 16 | 24 | 32;
  /** kbps for MP3 output; the engine accepts these values only. */
  mp3Bitrate: 128 | 192 | 256 | 320;
  // Library settings
  recentCacheSize: number;
  // Optional features
  enableWhisper: boolean;
  enableTranslation: boolean;
  enableBatchMode: boolean;
  // Onboarding
  hasCompletedOnboarding: boolean;
}

const DEFAULT_SETTINGS: Settings = {
  theme: "dark",
  defaultModel: "0.6b",
  defaultSpeaker: "aiden",
  autoLoadModel: true,
  showDebugOnStartup: false,
  stableCustomVoiceLeadIn: true,
  stableVoiceDesignLeadIn: true,
  // Audio settings. "" means the user's Documents folder. The old default,
  // "~/Documents/PrivateVoice", was never expanded and is read as "" too.
  exportFolder: "",
  exportFormat: "wav",
  wavSampleRate: null,
  wavBitDepth: 16,
  mp3Bitrate: 192,
  // Library settings
  recentCacheSize: 10,
  // Optional features
  enableWhisper: false,
  enableTranslation: false,
  enableBatchMode: false,
  // Onboarding
  hasCompletedOnboarding: false,
};

const STORAGE_KEY = "privatevoice-settings";

function createSettingsStore() {
  let state = $state<Settings>(loadSettings());
  let isOpen = $state(false);

  function loadSettings(): Settings {
    if (typeof window === "undefined") return DEFAULT_SETTINGS;

    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) {
        return { ...DEFAULT_SETTINGS, ...JSON.parse(stored) };
      }
    } catch (e) {
      console.warn("Failed to load settings:", e);
    }
    return DEFAULT_SETTINGS;
  }

  function saveSettings() {
    if (typeof window === "undefined") return;

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      console.warn("Failed to save settings:", e);
    }
  }

  function updateSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
    state = { ...state, [key]: value };
    saveSettings();

    // Apply theme immediately
    if (key === "theme") {
      applyTheme(value as Settings["theme"]);
    }
  }

  let systemThemeQuery: MediaQueryList | null = null;

  /** Follow OS light/dark changes while Theme is "System". */
  function onSystemThemeChange() {
    if (state.theme === "system") applyTheme("system");
  }

  /**
   * Set exactly one of .light / .dark on <html>. The light colours used to
   * live only in a prefers-color-scheme block, so Theme=Light did nothing on
   * a Mac in dark mode.
   */
  function applyTheme(theme: Settings["theme"]) {
    if (typeof window === "undefined") return;

    let dark = theme === "dark";
    if (theme === "system") {
      if (!systemThemeQuery && typeof window.matchMedia === "function") {
        systemThemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
        systemThemeQuery.addEventListener?.("change", onSystemThemeChange);
      }
      dark = systemThemeQuery ? systemThemeQuery.matches : true;
    }
    const root = document.documentElement;
    root.classList.toggle("dark", dark);
    root.classList.toggle("light", !dark);
  }

  /**
   * Restore default settings. Onboarding is not re-run: resetting used to
   * reopen the Welcome dialog, which could also swap the loaded model.
   */
  function resetToDefaults() {
    state = { ...DEFAULT_SETTINGS, hasCompletedOnboarding: state.hasCompletedOnboarding };
    saveSettings();
    applyTheme(state.theme);
  }

  function open() {
    isOpen = true;
  }

  function close() {
    isOpen = false;
  }

  function toggle() {
    isOpen = !isOpen;
  }

  // Apply theme on initialization
  if (typeof window !== "undefined") {
    applyTheme(state.theme);
  }

  return {
    get state() {
      return state;
    },
    get isOpen() {
      return isOpen;
    },
    updateSetting,
    resetToDefaults,
    open,
    close,
    toggle,
  };
}

export const settingsStore = createSettingsStore();
