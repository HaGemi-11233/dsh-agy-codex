/**
 * chunk-planner.mjs -- 分块契约校验与并行波次编排（纯函数、零副作用、零依赖）。
 *
 * 并行实施最容易翻车的地方不是写错代码，而是**两块同时写同一批文件**，或者
 * 依赖顺序错了导致一块在旧接口上编译。人眼在十几个路径里比对很容易漏，这里把
 * 它做成可判定的校验：
 *
 *   硬错误（`ok: false`，对应 `errors[]`）：
 *     EMPTY_CHUNKS          契约里一个块都没有
 *     EMPTY_CHUNK_ID        块缺少 chunkId
 *     DUPLICATE_CHUNK_ID    两个块用同一个 chunkId
 *     EMPTY_OWNED_FILES     块没有独占文件（并行块必须有）
 *     INVALID_OWNED_PATH    ownedFiles 含绝对路径 / UNC / `..` / 空路径
 *     EMPTY_VERIFY_CMD      块没有验收命令（无法判定完成）
 *     FILE_OVERLAP          任意两块争用同一文件或互为父子目录
 *     UNKNOWN_DEPENDENCY    依赖了不存在的块
 *     DEPENDENCY_CYCLE      依赖成环（含自依赖）
 *     SAME_WAVE_READ_WRITE  读写冲突的两块仍被排进同一波次
 *
 *   软告警（`warnings[]`，会自动补串行依赖）：
 *     IMPLICIT_READ_AFTER_WRITE_DEP  A 的 readOnlyRefs 命中 B 的独占文件
 *                                    → 自动追加 B → A 的串行依赖
 *
 * 路径按 Windows 事实归一化（`Docs/A.md` 与 `docs\a.md` 是同一文件），
 * 但 ownedFiles 只接受**仓库内相对路径**：绝对路径与 `..` 直接 fail-closed，
 * 因为它们既无法在日志里复现，也可能把写入引到工作区之外。
 */

export const DEFAULT_MAX_CONCURRENCY = 3;

/** 稳定错误码，便于调用方与测试精确断言。 */
export const CHUNK_PLAN_CODES = Object.freeze({
  EMPTY_CHUNKS: 'EMPTY_CHUNKS',
  EMPTY_CHUNK_ID: 'EMPTY_CHUNK_ID',
  DUPLICATE_CHUNK_ID: 'DUPLICATE_CHUNK_ID',
  EMPTY_OWNED_FILES: 'EMPTY_OWNED_FILES',
  INVALID_OWNED_PATH: 'INVALID_OWNED_PATH',
  EMPTY_VERIFY_CMD: 'EMPTY_VERIFY_CMD',
  FILE_OVERLAP: 'FILE_OVERLAP',
  UNKNOWN_DEPENDENCY: 'UNKNOWN_DEPENDENCY',
  DEPENDENCY_CYCLE: 'DEPENDENCY_CYCLE',
  IMPLICIT_READ_AFTER_WRITE_DEP: 'IMPLICIT_READ_AFTER_WRITE_DEP',
  SAME_WAVE_READ_WRITE: 'SAME_WAVE_READ_WRITE',
});

// ---------------------------------------------------------------------------
// 路径工具
// ---------------------------------------------------------------------------

/**
 * 归一化成可比较的相对路径：反斜杠转 `/`、压重复分隔符、剥 `./` 与首尾斜杠、
 * 剥盘符、小写。
 *
 * @param {unknown} raw
 * @returns {string} 归一化路径；空输入返回 `''`
 */
export function normalizeChunkPath(raw) {
  let value = String(raw ?? '').trim().replace(/\\/g, '/');
  if (value === '') return '';
  value = value.replace(/^[A-Za-z]:/, '');
  value = value.replace(/\/{2,}/g, '/');
  value = value.replace(/^\.\//, '');
  value = value.replace(/^\/+/, '');
  value = value.replace(/\/+$/, '');
  return value.toLowerCase();
}

/**
 * 严格校验一个 `ownedFiles` 路径。
 * @param {unknown} raw
 * @returns {{ ok: true, normalized: string } | { ok: false, code: string, reason: string }}
 */
export function validateOwnedPath(raw) {
  const original = String(raw ?? '').trim();
  if (original === '') {
    return { ok: false, code: CHUNK_PLAN_CODES.INVALID_OWNED_PATH, reason: '空路径' };
  }
  const slashed = original.replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(slashed)) {
    return { ok: false, code: CHUNK_PLAN_CODES.INVALID_OWNED_PATH, reason: '带盘符的绝对路径' };
  }
  if (slashed.startsWith('//')) {
    return { ok: false, code: CHUNK_PLAN_CODES.INVALID_OWNED_PATH, reason: 'UNC 路径' };
  }
  if (slashed.startsWith('/')) {
    return { ok: false, code: CHUNK_PLAN_CODES.INVALID_OWNED_PATH, reason: '根路径（非仓库相对路径）' };
  }
  if (slashed === '~' || slashed.startsWith('~/')) {
    return { ok: false, code: CHUNK_PLAN_CODES.INVALID_OWNED_PATH, reason: '家目录路径' };
  }
  if (slashed.split('/').some((segment) => segment === '..')) {
    return { ok: false, code: CHUNK_PLAN_CODES.INVALID_OWNED_PATH, reason: '含 `..` 越界段' };
  }
  const normalized = normalizeChunkPath(original);
  if (normalized === '') {
    return { ok: false, code: CHUNK_PLAN_CODES.INVALID_OWNED_PATH, reason: '归一化后为空' };
  }
  return { ok: true, normalized };
}

/** 两个归一化路径是否指向同一路径，或互为父子目录。 */
export function pathsOverlap(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function uniqueNormalized(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const normalized = normalizeChunkPath(item);
    if (normalized === '' || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function uniqueStrings(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const value = String(item ?? '').trim();
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** DFS 找回边上的环，返回 `[a, b, ..., a]` 形式的路径。 */
function findCycle(unplaced, adjacency) {
  const state = new Map();
  const stack = [];
  let cycle = null;
  const visit = (id) => {
    if (cycle) return;
    state.set(id, 1);
    stack.push(id);
    for (const next of adjacency.get(id) || []) {
      if (!unplaced.has(next)) continue;
      const seen = state.get(next) || 0;
      if (seen === 1) {
        const start = stack.indexOf(next);
        cycle = [...stack.slice(start), next];
        return;
      }
      if (seen === 0) {
        visit(next);
        if (cycle) return;
      }
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const id of unplaced) {
    if ((state.get(id) || 0) === 0) {
      visit(id);
      if (cycle) break;
    }
  }
  return cycle;
}

// ---------------------------------------------------------------------------
// planChunks
// ---------------------------------------------------------------------------

/**
 * 校验分块契约并排布并行波次。
 *
 * @param {{ chunks?: object[], maxConcurrency?: number }} [input]
 *   `input.chunks` 是分块清单；`input.contract` 里的同名字段也接受（兼容旧调用）。
 * @returns {{
 *   ok: boolean,
 *   code: string,
 *   errors: object[],
 *   warnings: object[],
 *   waves: string[][],
 *   layers: string[][],
 *   chunks: object[],
 *   maxConcurrency: number,
 * }}
 */
export function planChunks(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const nested = opts.contract && typeof opts.contract === 'object' ? opts.contract : {};
  const rawChunks = Array.isArray(opts.chunks)
    ? opts.chunks
    : Array.isArray(nested.chunks)
      ? nested.chunks
      : [];
  const rawLimit = opts.maxConcurrency !== undefined ? opts.maxConcurrency : nested.maxConcurrency;
  const limit = Math.max(1, Math.floor(Number(rawLimit) > 0 ? Number(rawLimit) : DEFAULT_MAX_CONCURRENCY));

  const errors = [];
  const warnings = [];

  if (rawChunks.length === 0) {
    return {
      ok: false,
      code: CHUNK_PLAN_CODES.EMPTY_CHUNKS,
      errors: [{ code: CHUNK_PLAN_CODES.EMPTY_CHUNKS, message: '分块契约为空：chunks 必须是至少含一项的数组' }],
      warnings,
      waves: [],
      layers: [],
      chunks: [],
      maxConcurrency: limit,
    };
  }

  // ---- 1. 逐块规范化与字段校验 ----
  const chunks = [];
  const seenIds = new Set();
  const duplicateIds = new Set();

  rawChunks.forEach((raw, index) => {
    const item = raw && typeof raw === 'object' ? raw : {};
    const label = `第 ${index + 1} 块`;
    const chunkId = String(item.chunkId ?? '').trim();
    const ownedFilesRaw = Array.isArray(item.ownedFiles) ? item.ownedFiles : [];
    const readOnlyRefsRaw = Array.isArray(item.readOnlyRefs) ? item.readOnlyRefs : [];
    const verifyCmd = String(item.verifyCmd ?? '').trim();
    const dependsOn = uniqueStrings(item.dependsOn);

    if (chunkId === '') {
      errors.push({ code: CHUNK_PLAN_CODES.EMPTY_CHUNK_ID, message: `${label}缺少 chunkId`, index });
    } else if (seenIds.has(chunkId)) {
      duplicateIds.add(chunkId);
      errors.push({
        code: CHUNK_PLAN_CODES.DUPLICATE_CHUNK_ID,
        message: `chunkId 重复：${chunkId}`,
        chunkId,
        index,
      });
    } else {
      seenIds.add(chunkId);
    }

    const ownedFiles = [];
    const ownedSeen = new Set();
    for (const file of ownedFilesRaw) {
      const verdict = validateOwnedPath(file);
      if (!verdict.ok) {
        errors.push({
          code: verdict.code,
          message: `${chunkId || label} 的 ownedFiles 含非法路径（${verdict.reason}）：${String(file ?? '')}`,
          chunkId,
          file: String(file ?? ''),
        });
        continue;
      }
      if (ownedSeen.has(verdict.normalized)) continue;
      ownedSeen.add(verdict.normalized);
      ownedFiles.push(verdict.normalized);
    }
    if (ownedFilesRaw.length === 0) {
      errors.push({
        code: CHUNK_PLAN_CODES.EMPTY_OWNED_FILES,
        message: `${chunkId || label} 的 ownedFiles 为空：并行块必须有独占文件`,
        chunkId,
      });
    }

    if (verifyCmd === '') {
      errors.push({
        code: CHUNK_PLAN_CODES.EMPTY_VERIFY_CMD,
        message: `${chunkId || label} 缺少 verifyCmd：没有验收命令的块无法判定完成`,
        chunkId,
      });
    }

    chunks.push({
      index,
      chunkId,
      ownedFilesRaw: ownedFilesRaw.map((file) => String(file ?? '')),
      ownedFiles,
      readOnlyRefsRaw: readOnlyRefsRaw.map((file) => String(file ?? '')),
      readOnlyRefs: uniqueNormalized(readOnlyRefsRaw),
      verifyCmd,
      dependsOn,
      implicitDependsOn: [],
      effectiveDependsOn: [],
      duplicate: chunkId !== '' && duplicateIds.has(chunkId),
    });
  });

  const byId = new Map();
  for (const chunk of chunks) {
    if (chunk.chunkId === '') continue;
    if (!byId.has(chunk.chunkId)) byId.set(chunk.chunkId, chunk);
  }

  // ---- 2. 文件独占性：任意两块之间 ----
  const overlapSeen = new Set();
  for (let i = 0; i < chunks.length; i += 1) {
    for (let j = i + 1; j < chunks.length; j += 1) {
      const left = chunks[i];
      const right = chunks[j];
      for (const fileA of left.ownedFiles) {
        for (const fileB of right.ownedFiles) {
          if (!pathsOverlap(fileA, fileB)) continue;
          // 冲突路径取较浅的一层：`a/b` 与 `a/b/c.mjs` 冲突出在 `a/b` 这棵子树上。
          const conflict = fileA.startsWith(`${fileB}/`) ? fileB : fileA;
          const dedupeKey = `${left.chunkId}|${right.chunkId}|${conflict}`;
          if (overlapSeen.has(dedupeKey)) continue;
          overlapSeen.add(dedupeKey);
          errors.push({
            code: CHUNK_PLAN_CODES.FILE_OVERLAP,
            message: `${left.chunkId || `第${left.index + 1}块`} 与 ${right.chunkId || `第${right.index + 1}块`} 争用同一路径：${conflict}`,
            chunkIds: [left.chunkId, right.chunkId],
            file: conflict,
          });
        }
      }
    }
  }

  // ---- 3. 依赖存在性 ----
  const idSet = new Set(byId.keys());
  for (const chunk of byId.values()) {
    for (const dep of chunk.dependsOn) {
      if (dep === chunk.chunkId) {
        errors.push({
          code: CHUNK_PLAN_CODES.DEPENDENCY_CYCLE,
          message: `${chunk.chunkId} 依赖了自己`,
          cycle: [chunk.chunkId, chunk.chunkId],
          chunkId: chunk.chunkId,
        });
        continue;
      }
      if (!idSet.has(dep)) {
        errors.push({
          code: CHUNK_PLAN_CODES.UNKNOWN_DEPENDENCY,
          message: `${chunk.chunkId} 依赖了不存在的块：${dep}`,
          chunkId: chunk.chunkId,
          dependency: dep,
        });
      }
    }
  }

  // ---- 4. 隐式依赖：只读引用别人的独占文件 → 必须等对方改完 ----
  const implicitByChunk = new Map();
  for (const reader of byId.values()) {
    if (reader.readOnlyRefs.length === 0) continue;
    for (const owner of byId.values()) {
      if (owner.chunkId === reader.chunkId) continue;
      if (owner.ownedFiles.length === 0) continue;
      const hits = reader.readOnlyRefs.some((ref) =>
        owner.ownedFiles.some((owned) => pathsOverlap(ref, owned)),
      );
      if (!hits) continue;
      if (reader.dependsOn.includes(owner.chunkId)) continue;
      const list = implicitByChunk.get(reader.chunkId) || [];
      if (list.includes(owner.chunkId)) continue;
      list.push(owner.chunkId);
      implicitByChunk.set(reader.chunkId, list);
      warnings.push({
        code: CHUNK_PLAN_CODES.IMPLICIT_READ_AFTER_WRITE_DEP,
        message: `${reader.chunkId} 的 readOnlyRefs 命中 ${owner.chunkId} 的独占文件，已自动追加串行依赖 ${owner.chunkId} → ${reader.chunkId}`,
        chunkIds: [owner.chunkId, reader.chunkId],
      });
    }
  }

  for (const chunk of chunks) {
    if (chunk.chunkId === '') continue;
    const implicit = implicitByChunk.get(chunk.chunkId) || [];
    chunk.implicitDependsOn = [...implicit];
    chunk.effectiveDependsOn = [...new Set([...chunk.dependsOn, ...implicit])].filter((dep) => idSet.has(dep));
  }

  // ---- 5. 拓扑分层（含隐式依赖）----
  const adjacency = new Map();
  const indegree = new Map();
  for (const id of idSet) {
    adjacency.set(id, []);
    indegree.set(id, 0);
  }
  for (const chunk of byId.values()) {
    for (const dep of chunk.effectiveDependsOn) {
      adjacency.get(dep).push(chunk.chunkId);
      indegree.set(chunk.chunkId, (indegree.get(chunk.chunkId) || 0) + 1);
    }
  }

  const pending = new Map(indegree);
  const placed = new Set();
  const layers = [];
  while (placed.size < indegree.size) {
    const layer = [...byId.keys()].filter(
      (id) => !placed.has(id) && (pending.get(id) || 0) === 0,
    );
    if (layer.length === 0) break; // 有环
    layers.push(layer);
    for (const id of layer) {
      placed.add(id);
      for (const next of adjacency.get(id) || []) {
        pending.set(next, (pending.get(next) || 0) - 1);
      }
    }
  }

  if (placed.size < indegree.size) {
    const unplaced = new Set([...indegree.keys()].filter((id) => !placed.has(id)));
    const cycle = findCycle(unplaced, adjacency) || [...unplaced];
    errors.push({
      code: CHUNK_PLAN_CODES.DEPENDENCY_CYCLE,
      message: `依赖成环：${cycle.join(' → ')}`,
      cycle,
    });
  }

  // ---- 6. 受控并发：单层超过 maxConcurrency 时切子波次 ----
  const waves = [];
  const waveOfChunk = new Map();
  for (const layer of layers) {
    for (let i = 0; i < layer.length; i += limit) {
      const wave = layer.slice(i, i + limit);
      const waveIndex = waves.length;
      waves.push(wave);
      for (const id of wave) waveOfChunk.set(id, waveIndex);
    }
  }

  // ---- 7. 同波次读写冲突兜底（正常情况下已被隐式依赖拆开）----
  const sameWaveSeen = new Set();
  waves.forEach((wave, waveIndex) => {
    if (wave.length < 2) return;
    for (const readerId of wave) {
      const reader = byId.get(readerId);
      if (!reader || reader.readOnlyRefs.length === 0) continue;
      for (const ownerId of wave) {
        if (ownerId === readerId) continue;
        const owner = byId.get(ownerId);
        if (!owner || owner.ownedFiles.length === 0) continue;
        const hits = reader.readOnlyRefs.some((ref) =>
          owner.ownedFiles.some((owned) => pathsOverlap(ref, owned)),
        );
        if (!hits) continue;
        const dedupeKey = `${waveIndex}|${ownerId}|${readerId}`;
        if (sameWaveSeen.has(dedupeKey)) continue;
        sameWaveSeen.add(dedupeKey);
        errors.push({
          code: CHUNK_PLAN_CODES.SAME_WAVE_READ_WRITE,
          message: `波次 ${waveIndex + 1} 内 ${readerId} 只读引用了 ${ownerId} 的独占文件（读写冲突未串行化）`,
          chunkIds: [ownerId, readerId],
          waveIndex,
        });
      }
    }
  });

  const sortedChunks = chunks.map((chunk) => ({
    index: chunk.index,
    chunkId: chunk.chunkId,
    ownedFiles: [...chunk.ownedFiles],
    readOnlyRefs: [...chunk.readOnlyRefs],
    verifyCmd: chunk.verifyCmd,
    dependsOn: [...chunk.dependsOn],
    implicitDependsOn: [...chunk.implicitDependsOn],
    effectiveDependsOn: [...chunk.effectiveDependsOn],
    waveIndex: waveOfChunk.has(chunk.chunkId) ? waveOfChunk.get(chunk.chunkId) : -1,
    duplicate: chunk.duplicate === true,
  }));

  return {
    ok: errors.length === 0,
    code: errors.length > 0 ? errors[0].code : '',
    errors,
    warnings,
    waves,
    layers,
    chunks: sortedChunks,
    maxConcurrency: limit,
  };
}

export default { planChunks, normalizeChunkPath, validateOwnedPath, pathsOverlap, CHUNK_PLAN_CODES };
