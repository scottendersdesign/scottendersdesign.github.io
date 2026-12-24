import type { MatrixClient } from "matrix-js-sdk";
import type { EncryptedFile } from "matrix-js-sdk/lib/types";

/** Files are encrypted here, before upload, in the Matrix v2 attachment format. */
const b64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("")).replace(/=+$/, "");
const unb64 = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** Image types a browser can show without running anything inside them. SVG is left out on purpose. */
const SAFE_IMAGES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
export const isSafeImage = (type?: string) => SAFE_IMAGES.includes(type ?? "");

export async function encryptAndUpload(client: MatrixClient, file: File, onProgress: (fraction: number) => void): Promise<EncryptedFile> {
  const key = await crypto.subtle.generateKey({ name: "AES-CTR", length: 256 }, true, ["encrypt", "decrypt"]);
  const iv = new Uint8Array(16);
  crypto.getRandomValues(iv.subarray(0, 8)); // the low half is the block counter
  const sealed = await crypto.subtle.encrypt({ name: "AES-CTR", counter: iv, length: 64 }, key, await file.arrayBuffer());
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", sealed));
  // The server gets no file name and no type, only bytes.
  const { content_uri: url } = await client.uploadContent(new Blob([sealed]), {
    includeFilename: false,
    type: "application/octet-stream",
    progressHandler: ({ loaded, total }) => onProgress(total ? loaded / total : 0),
  });
  const jwk = await crypto.subtle.exportKey("jwk", key);
  return { url, key: jwk, iv: b64(iv), hashes: { sha256: b64(hash) }, v: "v2" } as EncryptedFile;
}

export async function downloadAndDecrypt(client: MatrixClient, file: EncryptedFile, type?: string): Promise<Blob> {
  const url = client.mxcUrlToHttp(file.url, undefined, undefined, undefined, false, true, true);
  if (!url) throw new Error("This file's address isn't valid.");
  const res = await fetch(url, { headers: { Authorization: `Bearer ${client.getAccessToken()}` } });
  if (!res.ok) throw new Error("Couldn't download that file.");
  const sealed = await res.arrayBuffer();
  const hash = b64(new Uint8Array(await crypto.subtle.digest("SHA-256", sealed)));
  if (hash !== file.hashes.sha256.replace(/=+$/, "")) throw new Error("This file was changed after it was sent, so it wasn't opened.");
  const key = await crypto.subtle.importKey("jwk", { ...file.key, key_ops: ["decrypt"] }, "AES-CTR", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-CTR", counter: unb64(file.iv), length: 64 }, key, sealed);
  return new Blob([plain], { type: isSafeImage(type) ? type : "application/octet-stream" });
}
