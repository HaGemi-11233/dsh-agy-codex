export function createStore() {
  const records = new Map([['adminToken', 'dev-admin-token']]);
  let sequence = 0;
  return {
    get(key) {
      return records.get(key);
    },
    set(key, value) {
      records.set(key, value);
    },
    nextId() {
      sequence += 1;
      return `job-${sequence}`;
    },
  };
}
