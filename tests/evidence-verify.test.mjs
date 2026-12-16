import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyEvidence } from '../evidence/verify.mjs';

const EVIDENCE_DIR = fileURLToPath(new URL('../evidence/', import.meta.url));

function copyEvidenceToTemp() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-evidence-verify-'));
  const evidenceDir = join(root, 'evidence');
  cpSync(EVIDENCE_DIR, evidenceDir, { recursive: true });
  return { root, evidenceDir };
}

test('evidence: 真实证据包全量通过且包含预期 warnings', () => {
  const result = verifyEvidence();
  assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));
  assert.equal(result.failures.length, 0);
  assert.ok(result.checks.length >= 11, `checks 数量异常偏少: ${result.checks.length}`);
  const codes = new Set(result.warnings.map((warning) => warning.code));
  for (const expected of [
    'AGY_TEND_BUCKETING',
    'LATE_RECORDS',
    'WINDOW_OVERLAP',
    'INCIDENT_COST_ESTIMATE',
    'BLIND_TEST_FAILURE',
    'PAIRED_AB_SEED_CAVEATS',
  ]) {
    assert.ok(codes.has(expected), `缺少预期 warning: ${expected}`);
  }
});

test('evidence: 篡改数据后返回 ok:false', () => {
  const { root, evidenceDir } = copyEvidenceToTemp();
  try {
    const target = join(evidenceDir, 'observed', 'cycle-171h', 'periods.json');
    const data = JSON.parse(readFileSync(target, 'utf8'));
    data.periods[0].combined.totalTokens += 1;
    writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    const result = verifyEvidence({ evidenceDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((failure) => failure.code === 'manifest-sha256'),
      '篡改数据应触发 manifest.sha256 哈希失败',
    );
    assert.ok(
      result.failures.some((failure) => failure.code === 'cycle-171h'),
      '篡改数据应触发守恒检查失败',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evidence: 篡改 manifest 哈希后返回 ok:false', () => {
  const { root, evidenceDir } = copyEvidenceToTemp();
  try {
    const manifestPath = join(evidenceDir, 'manifest.sha256');
    const original = readFileSync(manifestPath, 'utf8');
    const tampered = original.replace(/^[0-9a-f]{64}/m, '0'.repeat(64));
    assert.notEqual(tampered, original, '测试未能改写 manifest 哈希');
    writeFileSync(manifestPath, tampered, 'utf8');
    const result = verifyEvidence({ evidenceDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((failure) => failure.code === 'manifest-sha256'),
      '篡改 manifest 哈希应被 manifest-sha256 检查拦截',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('evidence: 注入本机绝对路径后脱敏检查拦截', () => {
  const { root, evidenceDir } = copyEvidenceToTemp();
  try {
    const target = join(evidenceDir, 'observed', 'cycle-103h', 'summary.json');
    const data = JSON.parse(readFileSync(target, 'utf8'));
    data.redactionProbe = ['C:', 'Users', 'alice', 'secret.txt'].join('\\');
    writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    const result = verifyEvidence({ evidenceDir });
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((failure) => failure.code === 'redaction'),
      '注入绝对路径必须被脱敏检查拦截',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
