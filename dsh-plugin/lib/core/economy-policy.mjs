/**
 * economy-policy.mjs — backwards-compatible thin re-export.
 *
 * The shared economy kernel lives in `economy-core.mjs`; this module stays as
 * a thin re-export so existing imports keep working unchanged.
 */

export * from './economy-core.mjs';
