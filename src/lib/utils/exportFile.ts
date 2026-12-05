/**
 * Save a generated file where the user chooses.
 *
 * Inside the desktop app this always goes through the native save dialog and
 * writes to the path it returns. Errors propagate to the caller, which must
 * show them: the old code swallowed a failed write and then "downloaded" the
 * file through the browser fallback, so the user saw nothing and assumed it
 * had been saved. The browser download is only used outside the app.
 */

import { isTauri } from "./tauri";
import { blobToBytes } from "./blob";

/** The export folder every install got before v1.0.5. It was never expanded, so it never applied. */
export const LEGACY_DEFAULT_EXPORT_FOLDER = "~/Documents/PrivateVoice";

export type ExportOutcome = "saved" | "cancelled" | "downloaded";

export interface ExportFilter {
  name: string;
  extensions: string[];
}

/** `YYYY-MM-DD_HHMMSS` in local time, so evening exports keep today's date and sort in order. */
export function localTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/** True when the setting means "use the default folder (Documents)". */
export function isDefaultExportFolder(folder: string | null | undefined): boolean {
  const trimmed = folder?.trim() ?? "";
  return trimmed === "" || trimmed === LEGACY_DEFAULT_EXPORT_FOLDER;
}

/**
 * Folder the save dialog should open in: the folder picked in Settings, or
 * the user's Documents folder. `~` is expanded, because the dialog does not
 * expand it.
 */
export async function resolveExportDir(folder: string | null | undefined): Promise<string> {
  const path = await import("@tauri-apps/api/path");
  const trimmed = folder?.trim() ?? "";
  if (isDefaultExportFolder(trimmed)) return path.documentDir();
  if (trimmed === "~") return path.homeDir();
  if (trimmed.startsWith("~/")) return path.join(await path.homeDir(), trimmed.slice(2));
  return trimmed;
}

function browserDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoking in the same tick can cancel the download before it starts.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Ask where to save `blob` and write it there.
 *
 * Resolves to "cancelled" when the user dismisses the dialog. Rejects when the
 * dialog or the write fails; nothing falls back silently inside the app.
 */
export async function saveBlobAs(
  blob: Blob,
  filename: string,
  filter: ExportFilter,
  exportFolder?: string | null
): Promise<ExportOutcome> {
  if (!isTauri()) {
    browserDownload(blob, filename);
    return "downloaded";
  }

  const { save } = await import("@tauri-apps/plugin-dialog");
  const { writeFile } = await import("@tauri-apps/plugin-fs");

  let defaultPath = filename;
  try {
    const { join } = await import("@tauri-apps/api/path");
    defaultPath = await join(await resolveExportDir(exportFolder), filename);
  } catch (e) {
    // The dialog still works without a starting folder.
    console.warn("Could not resolve the export folder:", e);
  }

  const target = await save({ defaultPath, filters: [filter] });
  if (!target) return "cancelled";

  await writeFile(target, await blobToBytes(blob));
  return "saved";
}

/** File extension for audio bytes: the library stores everything as .wav, whatever it holds. */
export function audioExtension(blob: Blob): "wav" | "mp3" {
  return blob.type === "audio/mpeg" || blob.type === "audio/mp3" ? "mp3" : "wav";
}

export function audioFilter(ext: "wav" | "mp3"): ExportFilter {
  return ext === "mp3"
    ? { name: "MP3 Audio", extensions: ["mp3"] }
    : { name: "WAV Audio", extensions: ["wav"] };
}
