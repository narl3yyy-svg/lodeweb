// The page's part of Lode Web's multi-core engine: it starts thread workers
// when the engine worker asks (engine.js explains why the page does this) and
// stops them when it says so. Returns a handler for the engine's messages that
// answers true for the ones it took.

export function hostThreads(engine) {
  const workers = new Map();
  return (data) => {
    if (data?.thread === 'new') {
      let w;
      try {
        w = new Worker(new URL('./thread.js', import.meta.url), { type: 'module' });
      } catch (e) {
        engine.postMessage({ op: 'threadError', thread: data.id, message: String(e?.message || e) });
        return true;
      }
      w.onerror = (e) => {
        e.preventDefault();
        engine.postMessage({ op: 'threadError', thread: data.id, message: e.message || 'a thread could not start' });
      };
      workers.set(data.id, w);
      w.postMessage({ port: data.port }, [data.port]);
      return true;
    }
    if (data?.thread === 'end') {
      workers.get(data.id)?.terminate();
      workers.delete(data.id);
      return true;
    }
    return false;
  };
}
