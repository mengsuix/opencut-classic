(async () => {
  const projectId = __PROJECT_ID__;
  if (location.pathname !== `/editor/${projectId}`) throw new Error('Wrong test project');
  const moduleId = `transition-test-${projectId}`;
  TURBOPACK.push(['transition-test.js', moduleId, context => {
    window.__transitionTestModules = Promise.all([
      context.i('[project]/suix/suix-project/opencut-classic/apps/web/src/core/index.ts [app-client] (ecmascript)'),
      context.i('[project]/suix/suix-project/opencut-classic/apps/web/src/editor/bridge/registry.ts [app-client] (ecmascript)')
    ]);
  }]);
  await TURBOPACK.push(['transition-test.js', { otherChunks: [], runtimeModuleIds: [moduleId] }]);
  const [core, bridge] = await window.__transitionTestModules;
  const editor = core.EditorCore.getInstance();
  if (editor.project.getActiveOrNull()?.metadata.id !== projectId) throw new Error('Wrong active project');
  if (editor.scenes.getActiveScene().tracks.main.elements.length || editor.media.getAssets().length) {
    throw new Error('Test project must be empty');
  }
  const run = (command, args = {}) => bridge.BRIDGE_COMMANDS[command].run({ editor, args });
  const bytes = Uint8Array.from(atob(__SOURCE_BASE64__), character => character.charCodeAt(0));
  const file = new File([bytes], 'moving-A-to-B.mp4', { type: 'video/mp4' });
  const asset = await editor.media.addMediaAsset({ projectId, asset: {
    name: file.name, type: 'video', file, url: URL.createObjectURL(file),
    duration: 8, width: 640, height: 360, fps: 30, hasAudio: true
  } });
  if (!asset) throw new Error('Cannot save test source');
  const ripple = editor.command.isRippleEnabled;
  editor.command.isRippleEnabled = false;
  try {
    await run('project.rename', { name: __PROJECT_NAME__ });
    await run('project.update_settings', { settings: { canvasSize: { width: 640, height: 360 }, fps: 30 } });
    const trackId = editor.scenes.getActiveScene().tracks.main.id;
    const inserted = await run('timeline.insert_element', {
      element: { type: 'video', mediaId: asset.id, startTime: 0, duration: 8, name: 'Moving A then B' },
      placement: { mode: 'explicit', trackId }
    });
    await run('timeline.split_elements', {
      elements: inserted.selected, splitTime: 4, retainSide: 'both'
    });
    editor.command.clear();
    window.__transitionTest = { editor, run, baseline: await run('state.get') };
    return { projectId, baseline: window.__transitionTest.baseline };
  } finally {
    editor.command.isRippleEnabled = ripple;
  }
})()
