/**
 * Chunk tri-inline-unc-scan 验收测试：dsh_exec 内联脚本 UNC 扫描。
 *
 * 仅使用 node:test + node:assert/strict 与 Node 内置模块；不 import child_process，
 * 不主动 spawn 子进程（引擎用例只走到“拒绝”或“spawn 前的 cwd 检查”）。
 * 运行方式：node --test --test-isolation=none tests/exec-inline-security.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { scanInlineSource } from '../dsh-plugin/lib/core/inline-source-scan.mjs';
import { isSensitiveCredentialPath, isUncPath } from '../dsh-plugin/lib/core/security-policy.mjs';
import { ExecEngine } from '../dsh-plugin/lib/core/exec-engine.mjs';

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-inline-'));
const WORKSPACE = path.join(SANDBOX, 'ws');
fs.mkdirSync(WORKSPACE, { recursive: true });
const MISSING_CWD = path.join(WORKSPACE, 'missing-cwd');

after(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

/** 5 类 Win32 UNC 形态（解码后的真实路径文本）。 */
const UNC_FORMS = Object.freeze([
  String.raw`\\a\b`,
  '//a/b',
  String.raw`/\a\b`,
  String.raw`\/a/b`,
  String.raw`\\?\UNC\a\b`,
]);

/** @param {string} value */
function jsStringLiteral(value) {
  return JSON.stringify(value);
}

/** @param {string} value */
function escapeTemplateQuasi(value) {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${');
}

/** @param {string} value */
function jsTemplateLiteral(value) {
  return '`' + escapeTemplateQuasi(value) + '`';
}

/** @param {string} value */
function jsTemplateWithInterpolation(value) {
  return '`' + escapeTemplateQuasi(value) + '${0}`';
}

describe('inline-source-scan: 闭合正则字面量放行', () => {
  test('正则本体与字符类中的 /、\\/ 不再误触发 UNC', () => {
    const allowed = [
      String.raw`console.log('x'.replace(/\r\n/g, '\n'))`,
      String.raw`const r = /\/foo\/bar/;`,
      String.raw`const r = /[/]/;`,
      String.raw`const r = /a[\/]b/g;`,
      String.raw`const r = /\\server\\share/;`,
    ];
    for (const source of allowed) {
      const result = scanInlineSource(source);
      assert.equal(result.ok, true, `should allow: ${source} (${result.reason || ''})`);
      assert.equal(result.code, 'OK');
      assert.ok(result.scannedRegexes >= 1);
    }
  });

  test('除法运算符仍按除法解析，不误当正则', () => {
    const result = scanInlineSource('const x = a / b / c;');
    assert.equal(result.ok, true, `division should pass: ${result.reason || ''}`);
  });
});

describe('inline-source-scan: 5 类 UNC 形态拦截', () => {
  test('security-policy 的 isUncPath 基线未被削弱', () => {
    for (const form of UNC_FORMS) {
      assert.equal(isUncPath(form), true, `expected UNC: ${form}`);
    }
  });

  test('JS 字符串字面量（含转义解码）全部拦截', () => {
    for (const form of UNC_FORMS) {
      const result = scanInlineSource('const p = ' + jsStringLiteral(form) + ';');
      assert.equal(result.ok, false, form);
      assert.equal(result.code, 'UNC_PATH_DENIED', `${form}: ${result.reason}`);
    }
  });

  test('模板静态段（纯静态与 ${...} 前一段）全部拦截', () => {
    for (const form of UNC_FORMS) {
      const plain = scanInlineSource('const p = ' + jsTemplateLiteral(form) + ';');
      assert.equal(plain.ok, false, form);
      assert.equal(plain.code, 'UNC_PATH_DENIED', `${form}: ${plain.reason}`);
      const withExpr = scanInlineSource('const p = ' + jsTemplateWithInterpolation(form) + ';');
      assert.equal(withExpr.ok, false, form);
      assert.equal(withExpr.code, 'UNC_PATH_DENIED', `${form}: ${withExpr.reason}`);
    }
  });

  test('转义解码后的 UNC 路径同样拦截', () => {
    const unicode = scanInlineSource(String.raw`const p = '\u002f\u002fserver/share';`);
    assert.equal(unicode.ok, false);
    assert.equal(unicode.code, 'UNC_PATH_DENIED');
  });

  test('正则字面量之后紧跟 UNC 字符串仍被拦截', () => {
    for (const form of UNC_FORMS) {
      const source = String.raw`const r = /\/foo\/bar/; const p = ` + jsStringLiteral(form) + ';';
      const result = scanInlineSource(source);
      assert.equal(result.ok, false, form);
      assert.equal(result.code, 'UNC_PATH_DENIED', `${form}: ${result.reason}`);
    }
  });
});

describe('inline-source-scan: 凭据路径拦截', () => {
  test('字符串 / 模板 / 正则 / 代码中的凭据路径', () => {
    const cases = [
      `const p = '.dsh/settings.json';`,
      'const p = `.codex/auth.json`;',
      String.raw`const r = /\.dsh\/settings\.json/;`,
      String.raw`const p = '.ssh\\id_rsa';`,
    ];
    for (const source of cases) {
      const result = scanInlineSource(source);
      assert.equal(result.ok, false, source);
      assert.equal(result.code, 'CREDENTIAL_PATH_DENIED', `${source}: ${result.reason}`);
    }
    assert.equal(isSensitiveCredentialPath('.dsh/settings.json'), true);
  });
});

describe('inline-source-scan: fail-closed', () => {
  test('未闭合正则 / 字符串 / 模板 / 块注释一律拒绝', () => {
    const cases = [
      ['unclosed regex', 'const r = /abc;'],
      ['unclosed regex char class', 'const r = /[abc/;'],
      ['unclosed single quote string', "const s = 'abc;"],
      ['unclosed double quote string', 'const s = "abc;'],
      ['unclosed template', 'const s = `abc;'],
      ['unclosed template interpolation', 'const s = `abc${1 + 2;'],
      ['unclosed block comment', '/* abc'],
    ];
    for (const [label, source] of cases) {
      const result = scanInlineSource(source);
      assert.equal(result.ok, false, label);
      assert.equal(result.code, 'INLINE_SOURCE_LEX_ERROR', `${label}: ${result.reason}`);
    }
  });

  test('词法歧义（} 后的 /）fail-closed', () => {
    const result = scanInlineSource('const x = {a: 1} / 2;');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INLINE_SOURCE_AMBIGUOUS');
  });
});

describe('exec-engine: 内联源码与文件系统参数扫描解耦', () => {
  const engine = new ExecEngine({ allowedWorkspaces: [WORKSPACE] });
  const scriptPath = path.join(WORKSPACE, 'probe.mjs');
  fs.writeFileSync(scriptPath, "process.stdout.write('probe');\n", 'utf8');

  test('5 类 UNC 在 cwd / file / args[] 上保持拦截', async () => {
    for (const form of UNC_FORMS) {
      const cwdResult = await engine.exec({ cwd: form });
      assert.equal(cwdResult.ok, false, `cwd ${form}`);
      assert.equal(cwdResult.code, 'UNC_PATH_DENIED', `cwd ${form}`);

      const fileResult = await engine.exec({ file: form, cwd: WORKSPACE });
      assert.equal(fileResult.ok, false, `file ${form}`);
      assert.equal(fileResult.code, 'UNC_PATH_DENIED', `file ${form}`);

      const argByCommand = await engine.exec({ command: 'echo', args: [form], cwd: WORKSPACE });
      assert.equal(argByCommand.ok, false, `args(command) ${form}`);
      assert.equal(argByCommand.code, 'UNC_PATH_DENIED', `args(command) ${form}`);

      const argByFile = await engine.exec({ file: scriptPath, args: [form], cwd: WORKSPACE });
      assert.equal(argByFile.ok, false, `args(file) ${form}`);
      assert.equal(argByFile.code, 'UNC_PATH_DENIED', `args(file) ${form}`);

      const interpreterNode = await engine.exec({
        file: scriptPath,
        interpreter: 'node',
        args: [form],
        cwd: WORKSPACE,
      });
      assert.equal(interpreterNode.ok, false, `interpreter node args ${form}`);
      assert.equal(interpreterNode.code, 'UNC_PATH_DENIED', `interpreter node args ${form}`);
    }
  });

  test('node -e / --eval 中的正则字面量不再被误杀触发 UNC 拒绝', async () => {
    const codes = [
      String.raw`console.log('x'.replace(/\r\n/g, '\n'))`,
      String.raw`console.log(/\/foo\/bar/.test('/foo/bar'))`,
      String.raw`console.log(/[/]/.test('/'))`,
    ];
    for (const code of codes) {
      // cwd 不存在：扫描通过后会在 spawn 前以 EXEC_SPAWN_ERROR 结束，不会真的 spawn。
      const byFileAbs = await engine.exec({
        file: process.execPath,
        args: ['-e', code],
        cwd: MISSING_CWD,
      });
      assert.equal(
        byFileAbs.code,
        'EXEC_SPAWN_ERROR',
        `file abs: ${code} -> ${byFileAbs.code} ${byFileAbs.reason || ''}`,
      );

      const byFileBare = await engine.exec({
        file: 'node',
        args: ['-e', code],
        cwd: MISSING_CWD,
      });
      assert.equal(
        byFileBare.code,
        'EXEC_SPAWN_ERROR',
        `file bare: ${code} -> ${byFileBare.code} ${byFileBare.reason || ''}`,
      );

      const byCommandAbs = await engine.exec({
        command: process.execPath,
        args: ['-e', code],
        cwd: MISSING_CWD,
      });
      assert.equal(
        byCommandAbs.code,
        'EXEC_SPAWN_ERROR',
        `command abs: ${code} -> ${byCommandAbs.code} ${byCommandAbs.reason || ''}`,
      );

      const byCommandBare = await engine.exec({
        command: 'node',
        args: ['-e', code],
        cwd: MISSING_CWD,
      });
      assert.equal(
        byCommandBare.code,
        'EXEC_SPAWN_ERROR',
        `command bare: ${code} -> ${byCommandBare.code} ${byCommandBare.reason || ''}`,
      );

      const byEvalFlag = await engine.exec({
        command: process.execPath,
        args: ['--eval=' + code],
        cwd: MISSING_CWD,
      });
      assert.equal(
        byEvalFlag.code,
        'EXEC_SPAWN_ERROR',
        `--eval=: ${code} -> ${byEvalFlag.code} ${byEvalFlag.reason || ''}`,
      );
    }
  });

  test('command 字符串形式 node -e 内联正则放行', async () => {
    const code = String.raw`console.log('x'.replace(/\r\n/g, '\n'))`;
    const result = await engine.exec({
      command: 'node -e "' + code.replace(/"/g, '\\"') + '"',
      cwd: MISSING_CWD,
    });
    assert.equal(
      result.code,
      'EXEC_SPAWN_ERROR',
      `command string: ${result.code} ${result.reason || ''}`,
    );
  });

  test('node -e 中字符串 / 模板 UNC 与正则后 UNC 字符串被拦截', async () => {
    for (const form of UNC_FORMS) {
      const codeString =
        'const p = ' + jsStringLiteral(form) + '; process.stdout.write(String(p));';
      const fromString = await engine.exec({
        file: process.execPath,
        args: ['-e', codeString],
        cwd: MISSING_CWD,
      });
      assert.equal(fromString.code, 'UNC_PATH_DENIED', `string ${form}`);

      const codeTemplate =
        'const p = ' + jsTemplateLiteral(form) + '; process.stdout.write(String(p));';
      const fromTemplate = await engine.exec({
        file: process.execPath,
        args: ['--eval', codeTemplate],
        cwd: MISSING_CWD,
      });
      assert.equal(fromTemplate.code, 'UNC_PATH_DENIED', `template ${form}`);

      const regexThenString = String.raw`const r = /\r\n/g; const p = ` + jsStringLiteral(form) + ';';
      const fromRegexThenString = await engine.exec({
        file: process.execPath,
        args: ['-e', regexThenString],
        cwd: MISSING_CWD,
      });
      assert.equal(fromRegexThenString.code, 'UNC_PATH_DENIED', `regex+string ${form}`);
    }
  });

  test('command 字符串形式 node -e 中的 UNC 字符串被拦截', async () => {
    // 用正斜杠形态 //a/b，避免 shell 双引号对反斜杠的二次转义干扰测试构造。
    const code = 'const p = ' + jsStringLiteral(UNC_FORMS[1]) + ';';
    const command = 'node -e "' + code.replace(/"/g, '\\"') + '"';
    const result = await engine.exec({ command, cwd: MISSING_CWD });
    assert.equal(result.code, 'UNC_PATH_DENIED', `${result.code}: ${result.reason}`);
  });

  test('node -e 中凭据路径被拦截', async () => {
    const code = `process.stdout.write(require('node:fs').readFileSync('.dsh/settings.json', 'utf8'))`;
    const result = await engine.exec({
      file: process.execPath,
      args: ['-e', code],
      cwd: MISSING_CWD,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'CREDENTIAL_PATH_DENIED');
  });

  test('node -e 未闭合正则 / 字符串 fail-closed', async () => {
    for (const code of ['const r = /abc', "const s = 'abc"]) {
      const result = await engine.exec({
        file: process.execPath,
        args: ['-e', code],
        cwd: MISSING_CWD,
      });
      assert.equal(result.ok, false, code);
      assert.equal(result.code, 'INLINE_SOURCE_LEX_ERROR', `${code}: ${result.reason}`);
    }
  });

  test('node -e 之后的其余参数仍走严格扫描', async () => {
    const result = await engine.exec({
      file: process.execPath,
      args: ['-e', 'process.stdout.write("ok")', UNC_FORMS[0]],
      cwd: MISSING_CWD,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'UNC_PATH_DENIED');
  });

  test('非内联 node 脚本参数维持原有严格扫描（-e 仅是脚本参数）', async () => {
    const result = await engine.exec({
      file: scriptPath,
      interpreter: 'node',
      args: ['-e', '//a/b'],
      cwd: MISSING_CWD,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'UNC_PATH_DENIED');
  });
});
