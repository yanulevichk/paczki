// Photos of the parcels: the frame the label was taken in, or a photo the courier took again of the whole box.
// They stay on this phone only (IndexedDB), are never sent anywhere, and go away with their parcel.

const DB = 'paczki-photos';
const STORE = 'p';
let opening = null;
const cache = new Map(); // parcel id -> data URL, for the ones looked at lately

function open() {
  if (!opening) {
    opening = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(new Error('no indexedDB'));
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch((e) => {
      opening = null;
      throw e;
    });
  }
  return opening;
}

async function run(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const out = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const photos = {
  /** Keep a photo (a JPEG data URL) for a parcel. Resolves true when it is stored. */
  async put(id, url) {
    if (!id || !url) return false;
    cache.set(id, url);
    try {
      await run('readwrite', (s) => s.put(url, id));
      return true;
    } catch {
      return false;
    }
  },
  /** The photo of a parcel, or '' when there is none. */
  async get(id) {
    if (cache.has(id)) return cache.get(id);
    try {
      const url = (await run('readonly', (s) => s.get(id))) || '';
      if (url) cache.set(id, url);
      return url;
    } catch {
      return '';
    }
  },
  /** Forget the photo of one parcel. */
  async drop(id) {
    cache.delete(id);
    try {
      await run('readwrite', (s) => s.delete(id));
    } catch {}
  },
  /** Forget the photos of every parcel that is not among these ids. */
  async keep(ids) {
    const want = new Set(ids);
    for (const k of [...cache.keys()]) if (!want.has(k)) cache.delete(k);
    try {
      const keys = await run('readonly', (s) => s.getAllKeys());
      const gone = (keys || []).filter((k) => !want.has(k));
      if (gone.length) await run('readwrite', (s) => { for (const k of gone) s.delete(k); });
    } catch {}
  },
};
