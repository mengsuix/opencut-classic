(async () => {
  const projectId = __PROJECT_ID__;
  if (location.pathname !== `/editor/${projectId}`) throw new Error('Wrong test project');
  const moduleId = `display-isolation-${projectId}`;
  TURBOPACK.push(['display-isolation-test.js', moduleId, context => {
    window.__displayIsolationModules = Promise.all([
      context.i('[project]/suix/suix-project/opencut-classic/apps/web/src/core/index.ts [app-client] (ecmascript)'),
      context.i('[project]/suix/suix-project/opencut-classic/apps/web/src/services/renderer/canvas-renderer.ts [app-client] (ecmascript)'),
      context.i('[project]/suix/suix-project/opencut-classic/apps/web/src/services/renderer/scene-builder.ts [app-client] (ecmascript)'),
      context.i('[project]/suix/suix-project/opencut-classic/apps/web/src/services/renderer/compositor/wasm-compositor.ts [app-client] (ecmascript)')
    ]);
  }]);
  await TURBOPACK.push(['display-isolation-test.js', { otherChunks: [], runtimeModuleIds: [moduleId] }]);
  const [core, rendererModule, builder, compositorModule] = await window.__displayIsolationModules;
  const editor = core.EditorCore.getInstance();
  if (editor.project.getActiveOrNull()?.metadata.id !== projectId) throw new Error('Wrong active project');
  editor.playback.pause();
  const project = editor.project.getActive();
  const sourceTracks = editor.scenes.getActiveScene().tracks;
  const first = sourceTracks.main.elements[0];
  if (!first || sourceTracks.main.elements.length !== 2) throw new Error('Expected two test clips');
  const code = 'function render(ctx,{width,height}){const end=performance.now()+180;while(performance.now()<end){}ctx.fillStyle="#00ff00";ctx.fillRect(0,0,width,height);}';
  const tracks = {
    ...sourceTracks,
    main: {
      ...sourceTracks.main,
      elements: sourceTracks.main.elements.map((element, index) => ({
        ...element,
        params: {
          ...Object.fromEntries(Object.entries(element.params).filter(([key]) => !key.startsWith('transition.'))),
          ...(index === 0 ? {
            'transition.type': 'custom', 'transition.duration': 2,
            'transition.layout': 'center', 'transition.code': code,
            'transition.inputPlayback': 'motion'
          } : {})
        }
      }))
    }
  };
  const size = project.settings.canvasSize;
  const renderer = new rendererModule.CanvasRenderer({ ...size, fps: project.settings.fps });
  const node = builder.buildScene({
    tracks, mediaAssets: editor.media.getAssets(), duration: editor.timeline.getTotalDuration(),
    canvasSize: size, background: project.settings.background, isPreview: true
  });
  const ticks = editor.timeline.getTotalDuration() / 8;
  await renderer.render({ node, time: 4 * ticks });
  const output = renderer.getOutputCanvas();
  const probe = document.createElement('canvas');
  probe.width = probe.height = 1;
  const context = probe.getContext('2d');
  const sample = canvas => {
    context.clearRect(0, 0, 1, 1);
    context.drawImage(canvas, 20, 20, 1, 1, 0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  };
  const before = sample(output);
  const samples = [];
  const stages = [];
  const compositor = compositorModule.wasmCompositor;
  const getter = compositor.getWorkingCanvas || compositor.getCanvas;
  const working = getter.call(compositor);
  const oldRender = compositor.render;
  compositor.render = function (frame) {
    oldRender.call(this, frame);
    const visiblePixel = sample(output);
    stages.push({ workingPixel: sample(working), visiblePixel });
    samples.push(visiblePixel);
  };
  let finished = false;
  try {
    const pending = renderer.render({ node, time: 4.5 * ticks }).finally(() => { finished = true; });
    while (!finished) {
      await new Promise(resolve => setTimeout(resolve, 8));
      samples.push(sample(output));
    }
    await pending;
  } finally {
    compositor.render = oldRender;
  }
  const after = sample(output);
  const badTracks = { ...tracks, main: { ...tracks.main, elements: tracks.main.elements.map((element, index) => index === 0 ? {
    ...element, params: { ...element.params, 'transition.code': 'function render(){throw new Error("isolation-test-error");}' }
  } : element) } };
  const badNode = builder.buildScene({
    tracks: badTracks, mediaAssets: editor.media.getAssets(), duration: editor.timeline.getTotalDuration(),
    canvasSize: size, background: project.settings.background, isPreview: true
  });
  let failure;
  try { await renderer.render({ node: badNode, time: 4 * ticks }); }
  catch (error) { failure = error.message; }
  const afterFailure = sample(output);
  const other = new rendererModule.CanvasRenderer({ width: 320, height: 180, fps: project.settings.fps });
  const separateOutputs = output !== other.getOutputCanvas();
  return {
    before, after, afterFailure, failure, stages, observations: samples.length,
    intermediateVisible: samples.filter(pixel => pixel.some((value, i) => value !== before[i])).length,
    outputIsWorkingCanvas: output === working,
    workingIsMounted: working.isConnected,
    separateOutputs,
    outputSize: [output.width, output.height],
    otherSize: [other.getOutputCanvas().width, other.getOutputCanvas().height]
  };
})()
