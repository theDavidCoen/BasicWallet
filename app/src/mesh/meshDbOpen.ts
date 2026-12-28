/**
 * Node-safe single-flight opener for the mesh SQLCipher database.
 * Concurrent first opens share one in-flight operation. Close and reset bump a
 * generation so a late open cannot publish a stale handle.
 */

export class MeshDbOpenCancelledError extends Error {
  constructor() {
    super("Mesh database open was cancelled");
    this.name = "MeshDbOpenCancelledError";
  }
}

export type MeshDbClosable = {
  closeSync: () => void;
};

export type MeshDbSessionDeps<T extends MeshDbClosable> = {
  ensureKey: () => Promise<string>;
  openWithKey: (keyHex: string) => T;
  close: (db: T) => void;
  probe: (db: T) => void;
};

export type MeshDbSession<T extends MeshDbClosable> = {
  open: () => Promise<T>;
  close: () => void;
  waitForIdle: () => Promise<void>;
  getCurrent: () => T | null;
};

export function createMeshDbSession<T extends MeshDbClosable>(
  deps: MeshDbSessionDeps<T>,
): MeshDbSession<T> {
  let current: T | null = null;
  let opening: Promise<T> | null = null;
  let openingGen = 0;
  let generation = 0;
  const inflight = new Set<Promise<unknown>>();

  function closeHandle(db: T): void {
    try {
      deps.close(db);
    } catch {
      /* closed or already released */
    }
  }

  function closeCurrent(): void {
    const db = current;
    current = null;
    if (db) closeHandle(db);
  }

  async function openOnce(gen: number): Promise<T> {
    const keyHex = await deps.ensureKey();
    if (gen !== generation) {
      throw new MeshDbOpenCancelledError();
    }
    let db: T | null = null;
    try {
      db = deps.openWithKey(keyHex);
      if (gen !== generation) {
        throw new MeshDbOpenCancelledError();
      }
      deps.probe(db);
      if (gen !== generation) {
        throw new MeshDbOpenCancelledError();
      }
      current = db;
      return db;
    } catch (error) {
      if (db && current !== db) {
        closeHandle(db);
      }
      throw error;
    }
  }

  async function open(): Promise<T> {
    if (current) {
      try {
        deps.probe(current);
        return current;
      } catch {
        closeCurrent();
      }
    }
    if (opening && openingGen === generation) {
      return opening;
    }
    const gen = generation;
    const pending = openOnce(gen).finally(() => {
      inflight.delete(pending);
      if (opening === pending) opening = null;
    });
    opening = pending;
    openingGen = gen;
    inflight.add(pending);
    return pending;
  }

  function close(): void {
    generation += 1;
    closeCurrent();
  }

  async function waitForIdle(): Promise<void> {
    while (inflight.size > 0) {
      await Promise.allSettled([...inflight]);
    }
  }

  return {
    open,
    close,
    waitForIdle,
    getCurrent: () => current,
  };
}
