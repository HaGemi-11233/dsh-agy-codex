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
  // A new tool phase without a usable name must clear the previous tool instead
  // of inheriting it: a stale `ask_user_question` would otherwise keep every
  // later waits looking like a human-blocking turn.
  progress.activeToolName = tool && typeof name === 'string' && /^[\w.:/-]{1,128}$/.test(name) ? name : null;
  progress.phase = phase;
  session.lastEventAt = Date.now();
  if (chars !== null) {
    progress.lastStreamChunkAt = session.lastEventAt;
    progress.streamedChars += chars;
  }
}
