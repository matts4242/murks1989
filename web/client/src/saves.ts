// Saved games in the browser (MRK-53): one autosave, kept in IndexedDB so a phone can put the
// game away and come back to it. Everything is best-effort: a browser without storage (or a
// private window) just doesn't offer Continue.

const DB = 'murks-1989';
const STORE = 'saves';
const KEY = 'auto';

export interface SaveRecord {
  version: string;   // the build's simulation version (__FILES_V__); another build may not read it
  scenario: string;  // 'contract' | 'influence' | 'sandbox'
  time: number;      // game minutes
  clock: string;     // "14 Apr 1989 09:30"
  saved: number;     // Date.now() when written
  bytes: Uint8Array; // World::save_state
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => { db.close(); resolve(req.result as T); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

export async function readSave(): Promise<SaveRecord | null> {
  try {
    const r = await run<SaveRecord | undefined>('readonly', (s) => s.get(KEY));
    return r && r.bytes ? r : null;
  } catch {
    return null;
  }
}

export async function writeSave(r: SaveRecord): Promise<boolean> {
  try {
    await run('readwrite', (s) => s.put(r, KEY));
    return true;
  } catch {
    return false;
  }
}

export async function clearSave(): Promise<void> {
  try {
    await run('readwrite', (s) => s.delete(KEY));
  } catch {
    // nothing to clear
  }
}
