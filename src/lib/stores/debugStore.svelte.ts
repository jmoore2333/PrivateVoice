/**
 * Debug store for log management and system status.
 */

import { ttsClient, type LogEntry, type SystemInfo } from "$lib/api/ttsClient";
import { isTauri } from "$lib/utils/tauri";

/**
 * Log fields that carry what the user typed, recorded or described. Older
 * engines log the first characters of them; the console must not show them,
 * because console logs get pasted into public bug reports. Each such field is
 * the last one on its line, so everything after the "=" is hidden.
 */
const USER_TEXT_FIELD =
  /\b(text|desc|description|voice_description|instruct|instruction|transcript|ref_text|reference_text)=.*$/i;

/** Hide user text in a log message. */
export function redactUserText(message: string): string {
  return message.replace(USER_TEXT_FIELD, "$1=[hidden]");
}

export type LogLevel = "DEBUG" | "INFO" | "WARNING" | "ERROR";

export interface DebugLogEntry extends LogEntry {
  id: number;
}

export interface DebugState {
  logs: DebugLogEntry[];
  systemInfo: SystemInfo | null;
  systemInfoError: string | null;
  filter: LogLevel | "ALL";
  isVisible: boolean;
  isLoading: boolean;
  isLoadingSystemInfo: boolean;
  autoScroll: boolean;
}

const MAX_LOGS = 500;
let logIdCounter = 0;

function createDebugStore() {
  let state = $state<DebugState>({
    logs: [],
    systemInfo: null,
    systemInfoError: null,
    filter: "ALL",
    isVisible: false,
    isLoading: false,
    isLoadingSystemInfo: false,
    autoScroll: true,
  });

  function toDebugEntry(entry: LogEntry): DebugLogEntry {
    return { ...entry, message: redactUserText(entry.message), id: logIdCounter++ };
  }

  function addLog(entry: LogEntry) {
    state.logs = [...state.logs.slice(-(MAX_LOGS - 1)), toDebugEntry(entry)];
  }

  function addLogs(entries: LogEntry[]) {
    state.logs = [...state.logs, ...entries.map(toDebugEntry)].slice(-MAX_LOGS);
  }

  /**
   * Reload the log from its source, replacing what is shown.
   *
   * Inside the app the live "sidecar-log" events and the shell's
   * get_sidecar_logs buffer are the same lines in the same format, so a
   * refresh replaces the list with that buffer. The server's /logs uses a
   * different format and would only duplicate them; it is used only outside
   * the app (pnpm dev), where there are no live events. Refreshing used to
   * append, so every poll and every click added the same lines again.
   */
  async function fetchLogs(count: number = 200) {
    state.isLoading = true;
    try {
      let logs: LogEntry[];
      if (isTauri()) {
        const { invoke } = await import("@tauri-apps/api/core");
        logs = await invoke<LogEntry[]>("get_sidecar_logs", { count });
      } else {
        logs = await ttsClient.getLogs(count);
      }
      if (!Array.isArray(logs)) logs = [];
      if (logs.length > 0 || state.logs.length === 0) {
        state.logs = logs.map(toDebugEntry).slice(-MAX_LOGS);
      }
    } catch (e) {
      console.error("Failed to fetch logs:", e);
    } finally {
      state.isLoading = false;
    }
  }

  async function fetchSystemInfo() {
    state.isLoadingSystemInfo = true;
    state.systemInfoError = null;
    try {
      state.systemInfo = await ttsClient.getSystemInfo();
    } catch (e) {
      console.error("Failed to fetch system info:", e);
      state.systemInfoError = e instanceof Error ? e.message : "Failed to fetch system info";
    } finally {
      state.isLoadingSystemInfo = false;
    }
  }

  function clearLogs() {
    state.logs = [];
  }

  function setFilter(filter: LogLevel | "ALL") {
    state.filter = filter;
  }

  function toggleVisibility() {
    state.isVisible = !state.isVisible;
    if (state.isVisible && state.logs.length === 0) {
      fetchLogs();
      fetchSystemInfo();
    }
  }

  function show() {
    state.isVisible = true;
    if (state.logs.length === 0) {
      fetchLogs();
      fetchSystemInfo();
    }
  }

  function hide() {
    state.isVisible = false;
  }

  function setAutoScroll(enabled: boolean) {
    state.autoScroll = enabled;
  }

  function getFilteredLogs(): DebugLogEntry[] {
    if (state.filter === "ALL") {
      return state.logs;
    }

    const levelPriority: Record<LogLevel, number> = {
      DEBUG: 0,
      INFO: 1,
      WARNING: 2,
      ERROR: 3,
    };

    const minPriority = levelPriority[state.filter];
    return state.logs.filter((log) => {
      const logLevel = log.level.toUpperCase() as LogLevel;
      return (levelPriority[logLevel] ?? 0) >= minPriority;
    });
  }

  return {
    get state() {
      return state;
    },
    get filteredLogs() {
      return getFilteredLogs();
    },
    addLog,
    addLogs,
    fetchLogs,
    fetchSystemInfo,
    clearLogs,
    setFilter,
    toggleVisibility,
    show,
    hide,
    setAutoScroll,
  };
}

export const debugStore = createDebugStore();
