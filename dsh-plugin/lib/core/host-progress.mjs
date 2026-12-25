// Translate host events at the boundary. Forward only public text to the optional preview sink.
export function createProgressSink(store) {
  const revisions = new WeakMap();

  function chunk(id, part) {
    const count = value => typeof value === 'string' ? value.length : 0;
    switch (part?.type) {
      case 'reasoning-delta': store.noteProgress(id, 'thinking', null, count(part.text)); break;
      case 'text-delta':
        store.noteProgress(id, 'streaming_text', null, count(part.text));
        if (typeof part.text === 'string') store.notePublicText?.(id, part.text);
        break;
      case 'tool-call-delta':
        store.noteProgress(id, 'streaming_tool_call', part.name, count(part.argumentsDelta));
        break;
    }
  }

  return {
    stream(payload) {
      const { agent, frame } = payload ?? {};
      const id = agent?.session?.id ?? agent?.session?.header?.id;
      if (!id || !frame) return;
      const turn = store.progressTurn?.(id);
      if (turn === null) return;
      if (Number.isFinite(frame.revision)) {
        const last = revisions.get(agent);
        if (frame.revision < 0 || (last && last.turn === turn && frame.revision <= last.revision)) return;
        revisions.set(agent, { turn, revision: frame.revision });
      }
      if (frame.type === 'chunk') chunk(id, frame.chunk);
      if (frame.type === 'start') store.noteProgress(id, 'thinking');
    },
    event(id, type, data) {
      if (type === 'assistant/chunk') chunk(id, data?.chunk ?? data);
      if (type === 'tool/call') store.noteProgress(id, 'running_tool', data?.name);
      if (type === 'tool/result' || type === 'step/start') store.noteProgress(id, 'thinking');
    },
  };
}

export function progressSnapshot(session) {
  return {
    ...(session.running && session.progress?.liveTextPreview
      ? { liveTextPreview: session.progress.liveTextPreview } : {}),
    phase: session.running ? session.progress?.phase || 'thinking' : 'idle',
    activeToolName: session.running ? session.progress?.activeToolName ?? null : null,
    lastStreamChunkAt: session.progress?.lastStreamChunkAt ?? null,
    streamedChars: session.progress?.streamedChars ?? 0,
    lastActivityAt: session.lastEventAt,
  };
}

export function updateProgress(session, phase, name, chars) {
  if (!session?.running) return;
  const progress = session.progress ??= { streamedChars: 0 };
  const tool = phase === 'streaming_tool_call' || phase === 'running_tool';
  // 旧工具名残留修复：进入新工具调用（tool/call 或新的 streaming_tool_call）而工具名缺失/非法时，
  // **绝不再回退**到上一工具的 activeToolName —— 否则会把「A 工具在跑」误读成「B 工具在跑」。
  // 退出工具阶段（tool/result、step/start、任意非工具 phase）时同样一律置 null。
  progress.activeToolName =
    tool && typeof name === 'string' && /^[\w.:/-]{1,128}$/.test(name) ? name : null;
  progress.phase = phase;
  session.lastEventAt = Date.now();
  if (chars !== null) {
    progress.lastStreamChunkAt = session.lastEventAt;
    progress.streamedChars += chars;
  }
}
