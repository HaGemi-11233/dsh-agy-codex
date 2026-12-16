function normalizeAndRedact(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  const [rawPath, ...queryParts] = raw.split('?');
  const stack = [];
  for (const part of rawPath.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  const query = queryParts.join('?').replace(/(^|&)(token|secret)=([^&]*)/gi, '$1$2=***');
  return `/${stack.join('/')}${query ? `?${query}` : ''}`;
}

export function gammaTarget(input) {
  const normalized = normalizeAndRedact(input);
  return normalized ? `/gamma${normalized}` : '/gamma';
}
