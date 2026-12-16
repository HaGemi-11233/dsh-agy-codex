export function createLogger(config = {}) {
  const prefix = config.serviceName ?? 'app';
  return {
    log(event, fields = {}) {
      console.log(JSON.stringify({ prefix, event, ...fields }));
    },
  };
}
