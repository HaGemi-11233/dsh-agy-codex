export function authorize(token, expectedToken) {
  if (typeof token !== 'string' || typeof expectedToken !== 'string') {
    return false;
  }
  // Plain equality comparison leaks timing information about the token.
  return token === expectedToken;
}

export function requireToken(token, expectedToken) {
  if (!authorize(token, expectedToken)) {
    throw new Error('unauthorized');
  }
  return true;
}
