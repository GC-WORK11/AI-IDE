import type { HostSession } from "./protocol";

const DB_NAME = "ai-id-remote-session-snapshots";
const STORE = "snapshots";
const VERSION = 1;
const MAX_ROWS = 8;

type Row = {
  key: string;
  storedAt: number;
  snapshot: HostSession;
};

let database: Promise<IDBDatabase | null> | null = null;

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  database ??= new Promise((resolve) => {
    const request = indexedDB.open(DB_NAME, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE))
        db.createObjectStore(STORE, { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return database;
}

function transaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = run(tx.objectStore(STORE));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    tx.onerror = () => reject(tx.error);
  });
}

const STORED_IMAGE_BYTES = 512 * 1024;
const STORED_IMAGE_BYTES_PER_SNAPSHOT = 2 * 1024 * 1024;

export function snapshotForStoredRemote(snapshot: HostSession): HostSession {
  let changed = false;
  let imageBytes = 0;
  const blocks = snapshot.session.blocks.map((block) => {
    if (!block.attachments?.some((file) => file.data || file.previewUrl))
      return block;
    let blockChanged = false;
    const attachments = block.attachments.map((file) => {
      if (!file.data && !file.previewUrl) return file;
      const keepData =
        file.data &&
        file.size <= STORED_IMAGE_BYTES &&
        imageBytes + file.size <= STORED_IMAGE_BYTES_PER_SNAPSHOT;
      if (keepData) imageBytes += file.size;
      if (keepData && !file.previewUrl) return file;
      blockChanged = true;
      const next = { ...file };
      if (!keepData) delete next.data;
      delete next.previewUrl;
      return next;
    });
    if (!blockChanged) return block;
    changed = true;
    return { ...block, attachments };
  });
  return changed
    ? { ...snapshot, session: { ...snapshot.session, blocks } }
    : snapshot;
}

export async function readStoredRemoteSnapshot(
  key: string,
): Promise<HostSession | undefined> {
  try {
    const db = await openDatabase();
    if (!db) return undefined;
    const row = await transaction(db, "readonly", (store) =>
      store.get(key) as IDBRequest<Row | undefined>,
    );
    return row?.snapshot;
  } catch {
    return undefined;
  }
}

export async function deleteStoredRemoteSnapshot(key: string): Promise<void> {
  try {
    const db = await openDatabase();
    if (!db) return;
    await transaction(db, "readwrite", (store) => store.delete(key));
  } catch {
    // The network copy remains authoritative; stale rows are pruned later.
  }
}

export async function writeStoredRemoteSnapshot(
  key: string,
  snapshot: HostSession,
): Promise<void> {
  try {
    const db = await openDatabase();
    if (!db) return;
    await transaction(db, "readwrite", (store) =>
      store.put({
        key,
        storedAt: Date.now(),
        snapshot: snapshotForStoredRemote(snapshot),
      } satisfies Row),
    );
    await pruneOldRows(db, key);
  } catch {
    // The network copy remains authoritative.
  }
}

async function pruneOldRows(db: IDBDatabase, keepKey: string): Promise<void> {
  const rows = await transaction(db, "readonly", (store) =>
    store.getAll() as IDBRequest<Row[]>,
  );
  if (rows.length <= MAX_ROWS) return;
  const remove = rows
    .sort((a, b) => a.storedAt - b.storedAt)
    .slice(0, rows.length - MAX_ROWS)
    .map((row) => row.key)
    .filter((key) => key !== keepKey);
  if (!remove.length) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    for (const key of remove) store.delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}
