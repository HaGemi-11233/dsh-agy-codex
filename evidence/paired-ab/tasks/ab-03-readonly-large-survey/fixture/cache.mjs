export function createCache(limit = 100) {
  const entries = new Map();
  return {
    get(key) {
      return entries.get(key);
    },
    set(key, value) {
      if (entries.size >= limit) {
        entries.delete(entries.keys().next().value);
      }
      entries.set(key, value);
    },
    clear() {
      entries.clear();
    },
  };
}
