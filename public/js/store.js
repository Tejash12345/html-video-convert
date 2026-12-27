// Keeps the last project, the one that a shared page took the place of, and the latest videos in this browser
// (IndexedDB, because videos are large files).

const KEEP_VIDEOS = 5;
let database = null;

function open() {
  database ||= new Promise((resolve, reject) => {
    const request = indexedDB.open('html-to-mp4', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('project');
      request.result.createObjectStore('videos', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}

async function run(storeName, mode, action) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const request = action(transaction.objectStore(storeName));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error);
  });
}

export const loadProject = () => run('project', 'readonly', (store) => store.get('last'));
export const loadOwn = () => run('project', 'readonly', (store) => store.get('own'));

/** `own` is the project that a shared page takes the place of. It is kept next to the last one. */
export const saveProject = (project, own) => run('project', 'readwrite', (store) => {
  if (own) store.put(own, 'own');
  return store.put(project, 'last');
});

/** Makes the project that was kept the last one again. */
export const restoreOwn = (own) => run('project', 'readwrite', (store) => {
  store.delete('own');
  return store.put(own, 'last');
});

/** Newest first. */
export async function listVideos() {
  const videos = await run('videos', 'readonly', (store) => store.getAll());
  return videos.sort((a, b) => b.id - a.id);
}

export async function saveVideo(video) {
  const old = (await listVideos()).slice(KEEP_VIDEOS - 1);
  await run('videos', 'readwrite', (store) => {
    for (const { id } of old) store.delete(id);
    return store.put(video);
  });
}

export const deleteVideo = (id) => run('videos', 'readwrite', (store) => store.delete(id));
