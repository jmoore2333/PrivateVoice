/**
 * Read a Blob's bytes.
 *
 * Blob.arrayBuffer() exists in every webview the app ships in; the FileReader
 * path keeps the same code working in jsdom, which lacks it.
 */
export async function blobToBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read audio data"));
    reader.readAsArrayBuffer(blob);
  });
}
