(async () => {
  const projectId = __PROJECT_ID__;
  if (location.pathname !== `/editor/${projectId}`) throw new Error('Wrong test project');
  const moduleId = `transition-audio-${projectId}`;
  TURBOPACK.push(['transition-audio-test.js', moduleId, context => {
    window.__transitionAudioModules = Promise.all([
      context.i('[project]/suix/suix-project/opencut-classic/apps/web/src/core/index.ts [app-client] (ecmascript)'),
      context.i('[project]/suix/suix-project/opencut-classic/apps/web/src/media/mediabunny.ts [app-client] (ecmascript)')
    ]);
  }]);
  await TURBOPACK.push(['transition-audio-test.js', { otherChunks: [], runtimeModuleIds: [moduleId] }]);
  const [core, media] = await window.__transitionAudioModules;
  const editor = core.EditorCore.getInstance();
  if (editor.project.getActiveOrNull()?.metadata.id !== projectId) throw new Error('Wrong active project');
  const blob = await media.extractTimelineAudio({
    tracks: editor.scenes.getActiveScene().tracks,
    mediaAssets: editor.media.getAssets(),
    totalDuration: editor.timeline.getTotalDuration()
  });
  const bytes = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return {
    bytes: bytes.byteLength,
    sha256: Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join(''),
    durationTicks: editor.timeline.getTotalDuration()
  };
})()
