#!/usr/bin/env node
/**
 * AGY PostInvocation hook: surface per-step / per-turn token usage inside the
 * native AGY session UI via `injectSteps[].systemMessage.metadata.user_markdown`.
 *
 * Mode is controlled by `DSH_BRIDGE_TOKEN_USAGE_MODE` (default `both`,
 * also `turn` / `step` / `off`).
 *
 * Fail-open by design: missing transcript, malformed stdin, or any internal
 * error yields `{}` and never blocks the invocation.
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  buildPostInvocationMarkdown,
  normalizeTokenMode,
} from './lib/token-usage-format.mjs';

/**
 * Read transcript.jsonl text; returns null when the path is unusable/missing.
 *
 * @param {unknown} transcriptPath
 * @returns {string | null}
 */
function readTranscriptText(transcriptPath) {
  if (typeof transcriptPath !== 'string') return null;
  const trimmed = transcriptPath.trim();
  if (trimmed === '') return null;
  try {
    return readFileSync(trimmed, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Build the AGY PostInvocation response object for one hook invocation.
 * Synchronous, self-contained, and never throws (returns `{}` on any failure
 * or when there is nothing to inject).
 *
 * @param {unknown} input Hook stdin payload (`transcriptPath`, `initialNumSteps`).
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, unknown>}
 */
export function processPostInvocation(input = {}, env = process.env) {
  try {
    const envSource = env && typeof env === 'object' ? env : {};
    const mode = normalizeTokenMode(envSource.DSH_BRIDGE_TOKEN_USAGE_MODE ?? 'both');
    if (mode === 'off') return {};

    const payload = input && typeof input === 'object' && !Array.isArray(input)
      ? input
      : {};
    const transcriptText = readTranscriptText(payload.transcriptPath);
    if (transcriptText === null) return {};

    const markdown = buildPostInvocationMarkdown({
      transcriptText,
      initialNumSteps: payload.initialNumSteps,
      mode,
    });
    if (!markdown) return {};

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: markdown,
            },
          },
        },
      ],
      terminationBehavior: '',
    };
  } catch {
    return {};
  }
}

function readStdinJson() {
  try {
    const raw = readFileSync(0, 'utf8').replace(/^\uFEFF/, '');
    if (raw.trim() === '') return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

function runCli() {
  const result = processPostInvocation(readStdinJson(), process.env);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    runCli();
  } catch {
    try {
      process.stdout.write('{}\n');
    } catch {
      /* stdout already gone */
    }
  }
}
