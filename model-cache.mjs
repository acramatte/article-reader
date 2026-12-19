const DB_NAME = "article-reader-models-v1";
const STORE_NAME = "files";

function openDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readFromCache(db, key) {
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeToCache(db, key, value) {
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function sha256Hex(buffer) {
  if (!globalThis.crypto?.subtle?.digest) return null;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function concatChunks(chunks, totalBytes) {
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function fetchCachedAsset(url, { key = url, expectedBytes, expectedSha256, signal, onProgress, fetchImpl = fetch } = {}) {
  signal?.throwIfAborted?.();
  const db = await raceAbort(openDb(), signal);
  signal?.throwIfAborted?.();
  const cached = await raceAbort(readFromCache(db, key), signal);
  signal?.throwIfAborted?.();
  if (cached?.data instanceof ArrayBuffer) {
    const bytesMatch = expectedBytes == null || cached.data.byteLength === expectedBytes;
    const hashMatch = !expectedSha256 || !cached.sha256 || cached.sha256 === expectedSha256;
    if (bytesMatch && hashMatch) {
      onProgress?.({ loaded: cached.data.byteLength, total: expectedBytes ?? cached.data.byteLength, fromCache: true });
      return cached.data;
    }
  }

  const response = await fetchImpl(url, { signal });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.error || `Could not download voice asset (HTTP ${response.status}).`);
  }
  const contentLength = Number(response.headers.get("content-length")) || 0;
  const total = expectedBytes ?? (contentLength || undefined);
  let buffer;
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      signal?.throwIfAborted?.();
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress?.({ loaded, total, fromCache: false });
    }
    buffer = concatChunks(chunks, loaded);
  } else {
    buffer = await response.arrayBuffer();
    onProgress?.({ loaded: buffer.byteLength, total: total ?? buffer.byteLength, fromCache: false });
  }

  signal?.throwIfAborted?.();
  if (expectedBytes != null && buffer.byteLength !== expectedBytes) {
    throw new Error(`Downloaded voice asset size mismatch (expected ${expectedBytes} bytes, got ${buffer.byteLength}).`);
  }

  let sha256 = null;
  if (expectedSha256) {
    sha256 = await sha256Hex(buffer);
    if (sha256 && sha256 !== expectedSha256) {
      throw new Error("Downloaded voice asset failed integrity check.");
    }
  }

  if (!signal?.aborted) {
    void writeToCache(db, key, { data: buffer, bytes: buffer.byteLength, sha256 });
  }
  return buffer;
}
