export function validateRequest(request) {
  if (!request || typeof request !== 'object') return false;
  if (typeof request.path !== 'string' || !request.path.startsWith('/')) return false;
  if (request.path.length > 512) return false;
  return true;
}
