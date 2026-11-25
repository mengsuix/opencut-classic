(async () => {
  const projectId = __PROJECT_ID__;
  if (location.pathname !== `/editor/${projectId}`) throw new Error('Wrong test project');
  const moduleId = `transition-playback-${projectId}`;
  TURBOPACK.push(['transition-playback-test.js', moduleId, context => {
    window.__transitionPlaybackModules = Promise.all([
      context.i('[project]/suix/suix-project/opencut-classic/apps/web/src/core/index.ts [app-client] (ecmascript)'),
      context.i('[project]/suix/suix-project/opencut-classic/apps/web/src/services/renderer/canvas-renderer.ts [app-client] (ecmascript)'),
      context.i('[project]/suix/suix-project/opencut-classic/apps/web/src/editor/bridge/registry.ts [app-client] (ecmascript)')
    ]);
  }]);
  await TURBOPACK.push(['transition-playback-test.js', { otherChunks: [], runtimeModuleIds: [moduleId] }]);
  const [core, rendererModule, bridge] = await window.__transitionPlaybackModules;
  const editor = core.EditorCore.getInstance();
  if (editor.project.getActiveOrNull()?.metadata.id !== projectId) throw new Error('Wrong active project');
  editor.playback.pause();
  const geometry = () => JSON.stringify(editor.scenes.getActiveScene().tracks, (key, value) => key === 'params' ? undefined : value);
  const beforeGeometry = geometry();
  const track = editor.scenes.getActiveScene().tracks.main;
  const applied = await bridge.BRIDGE_COMMANDS['transitions.apply_template'].run({
    editor, args: { templateId: __TEMPLATE_ID__, trackId: track.id, elementId: track.elements[0].id, duration: 2 }
  });
  if (geometry() !== beforeGeometry) throw new Error('Template changed clip geometry or source audio');
  await new Promise(resolve => setTimeout(resolve, 250));
  const visible = Array.from(document.querySelectorAll('canvas')).find(canvas => canvas.style.display === 'block' && canvas.style.width === '100%');
  if (!visible) throw new Error('Visible preview canvas was not found');
  const visibleContext = visible.getContext('2d');
  if (!visibleContext) throw new Error('Display is not an independent final output');
  const probe = document.createElement('canvas');
  probe.width = 64;
  probe.height = 36;
  const probeContext = probe.getContext('2d', { willReadFrequently: true });
  const summarize = () => {
    probeContext.drawImage(visible, 0, 0, 64, 36);
    const pixels = probeContext.getImageData(0, 0, 64, 36).data;
    let red = 0, blue = 0, dark = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
      if (r > b * 1.3 && r > 70) red++;
      if (b > r * 1.3 && b > 70) blue++;
      if (r < 25 && g < 25 && b < 25) dark++;
    }
    return { red: red / 2304, blue: blue / 2304, dark: dark / 2304 };
  };
  const ticks = editor.timeline.getTotalDuration() / 8;
  const oldRender = rendererModule.CanvasRenderer.prototype.render;
  const oldDraw = visibleContext.drawImage;
  const activeTimes = new WeakMap();
  const samples = [];
  const copies = [];
  let renderingInstance;
  rendererModule.CanvasRenderer.prototype.render = function (args) {
    if (this.getOutputCanvas() === visible) {
      activeTimes.set(this, args.time / ticks);
      renderingInstance = this;
    }
    return oldRender.call(this, args);
  };
  visibleContext.drawImage = function (...args) {
    const start = performance.now();
    oldDraw.apply(this, args);
    copies.push({ wallTime: performance.now(), renderTime: activeTimes.get(renderingInstance), copyMs: performance.now() - start, ...summarize() });
  };
  let request;
  const start = performance.now();
  const sample = () => {
    samples.push({ wallTime: performance.now(), playbackTime: editor.playback.getCurrentTime() / ticks, ...summarize() });
    request = requestAnimationFrame(sample);
  };
  try {
    editor.playback.seek({ time: Math.round(2.6 * ticks) });
    await new Promise(resolve => setTimeout(resolve, 200));
    request = requestAnimationFrame(sample);
    editor.playback.play();
    await new Promise(resolve => setTimeout(resolve, 3000));
    editor.playback.pause();
    return {
      backend: 'visible-2d-final-output', applied, geometryUnchanged: geometry() === beforeGeometry,
      elapsedMs: performance.now() - start,
      samples, copies, final: summarize(),
      averageCopyMs: copies.length ? copies.reduce((sum, frame) => sum + frame.copyMs, 0) / copies.length : null,
      peakCopyMs: copies.length ? Math.max(...copies.map(frame => frame.copyMs)) : null,
      visibleIsMounted: visible.isConnected
    };
  } finally {
    editor.playback.pause();
    cancelAnimationFrame(request);
    visibleContext.drawImage = oldDraw;
    rendererModule.CanvasRenderer.prototype.render = oldRender;
  }
})()
