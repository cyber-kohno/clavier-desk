<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { ScoreProject } from '../domain/score/types.ts';
  import { inspectAnimation, animationAudio, animationMeasureAt, ANIMATION_LEAD_IN, type AnimationPerformance } from '../domain/performance/animation-performance.ts';
  import ScorePreview from './ScorePreview.svelte';
  import type { AnimationProgress } from '../service/playback/animation-generation.ts';
  import { createAnimationCalculation } from '../service/playback/animation-calculation.ts';
  import { createAnimationTransport } from '../service/playback/animation-transport.ts';
  import { createPlaybackHighlight } from '../service/playback/playback-highlight.ts';
  import type { PlaybackInstrumentPort, SamplePreparationProgress } from '../service/playback/playback-instrument.ts';
  import EditorDialogController from '../service/dialog/editor-dialog-controller.ts';
  import { editorDialogStore } from '../state/editor-dialog.ts';
  import type { createScene } from '../infra/motion/scene.ts';
  import { createAnimationCameraKeyboard } from '../state/animation-camera-keyboard.ts';
  import AnimationRange, { type AnimationRange as Range } from '../domain/performance/animation-range.ts';

  export type AnimationSnapshot = { project: ScoreProject; performance: AnimationPerformance; range?: Range | null };
  let { project, range = null, snapshot = null, instrument, close, generated: saveSnapshot }: {
    project: ScoreProject; snapshot: AnimationSnapshot | null; instrument: PlaybackInstrumentPort | null;
    range?: Range | null;
    close: () => void; generated: (value: AnimationSnapshot | null) => void;
  } = $props();
  let panel: HTMLElement;
  let viewport: HTMLDivElement;
  let seekBar: HTMLInputElement;
  let scene: ReturnType<typeof createScene> | undefined;
  let result = $state.raw<AnimationSnapshot | null>(untrack(() => snapshot && AnimationRange.key(snapshot.range) === AnimationRange.key(range) ? snapshot : null));
  let position = $state(0);
  let playing = $state(false);
  const noPlayingNotes: readonly string[] = [];
  let playingNoteIds = $state.raw<readonly string[]>(noPlayingNotes);
  let speed = $state(1);
  let loading = $state(false);
  let progress = $state.raw<AnimationProgress>();
  let audioProgress = $state.raw<SamplePreparationProgress>();
  let motionReady = $state(false);
  let generation: AbortController | undefined;
  const calculation = createAnimationCalculation();
  let sceneReady = $state(false);
  let sceneError = $state('');
  let showNotes = $state(true);
  let showScore = $state(true);
  let scoreRight = $state(false);
  let scoreBottom = $state(false);
  let scoreSize = $state(100);
  let alive = false;
  const cameraKeys = createAnimationCameraKeyboard();
  let scoreModifier = false;
  function resetHeldKeys() { cameraKeys.reset(); scoreModifier = false; }
  let hadDialog = false;
  $effect(() => {
    const open = $editorDialogStore !== null;
    if (open) resetHeldKeys();
    if (!open && hadDialog) requestAnimationFrame(() => { if (alive) panel?.focus(); });
    hadDialog = open;
  });
  const inspection = $derived(inspectAnimation(project, range));
  const stale = $derived(result !== null && result.project !== project);
  const duration = $derived(result?.performance.duration ?? 0);
  const currentMeasure = $derived(result ? animationMeasureAt(result.performance.measureStarts, position) : -1);
  const noteHighlight = $derived(result ? createPlaybackHighlight(result.performance.playback.events) : undefined);
  const scoreAtTop = $derived(showScore && result !== null && !loading && !scoreBottom);
  const phaseLabels = {
    notes: 'Checking note data',
    chords: 'Planning chord positions',
    held: 'Planning movement while holding keys',
    sharedKeys: 'Checking for simultaneous contact by both hands',
    runs: 'Planning connected fingering',
    wrist: 'Checking wrist motion',
  } satisfies Record<AnimationProgress['phase'], string>;
  const progressLabel = $derived(progress ? phaseLabels[progress.phase] : 'Preparing hand motion');
  const measureLabel = $derived(progress?.firstMeasure === undefined ? '' :
    progress.lastMeasure !== undefined && progress.lastMeasure !== progress.firstMeasure
      ? `Measures ${progress.firstMeasure}–${progress.lastMeasure}`
      : `Measure ${progress.firstMeasure}`);
  const transport = createAnimationTransport(untrack(() => instrument), error => {
    playing = false;
    showError('Audio Playback Failed', error instanceof Error ? error.message : String(error));
  });

  function showError(title: string, message: string) {
    EditorDialogController.alert({ title, messageLines: [message] });
  }
  function finishGeneration() {
    loading = false;
    progress = undefined;
    audioProgress = undefined;
    motionReady = false;
    generation = undefined;
    panel?.focus();
  }
  function generationFailed(message: string) {
    finishGeneration();
    showError('Animation Generation Failed', message);
  }
  async function generate() {
    if (loading || !sceneReady) return;
    transport.pause(); playing = false;
    if (inspection.issues.length) {
      const lines = inspection.issues.slice(0, 6).map(issue => issue.message);
      if (inspection.issues.length > 6) lines.push(`${inspection.issues.length - 6} more issues. Correct the score and try again.`);
      EditorDialogController.alert({ title: 'Animation Unavailable', messageLines: lines });
      return;
    }
    const input = inspection.performance;
    const source = { project, range };
    const controller = new AbortController();
    generation = controller;
    loading = true; progress = undefined; result = null; saveSnapshot(null); position = 0;
    try {
      const sequence = animationAudio(input);
      const preparation = instrument?.prepareSequence?.(sequence, value => {
        if (!controller.signal.aborted) audioProgress = value;
      }, controller.signal);
      if (preparation) audioProgress = { completed: 0, total: preparation.total };
      const motion = new Promise<AnimationPerformance['notes']>((resolve, reject) => {
        calculation.start($state.snapshot({ notes: input.notes, origins: input.origins }), {
          progress: value => { progress = value; },
          complete: notes => { motionReady = true; resolve(notes); },
          failed: message => reject(new Error(message)),
        });
      });
      const [notes] = await Promise.all([motion, preparation?.done]);
      if (controller.signal.aborted) return;
      transport.setSequence(sequence);
      result = { ...source, performance: { ...input, notes } };
      saveSnapshot(result);
      finishGeneration();
    } catch (error) {
      if (controller.signal.aborted) return;
      controller.abort();
      calculation.cancel();
      generationFailed(error instanceof Error ? error.message : String(error));
    }
  }
  function toggle() {
    if (!result || loading) return;
    if (transport.playing) transport.pause(); else transport.play();
    position = transport.position; playing = transport.playing;
  }
  function seek(value: number) { transport.seek(value); position = transport.position; playing = false; }
  function changeSpeed(value: number) { speed = value; transport.setSpeed(speed); }
  function adjustScore(event: KeyboardEvent) {
    switch (event.key) {
      case 'ArrowLeft': scoreRight = false; return true;
      case 'ArrowRight': scoreRight = true; return true;
      case 'ArrowUp': scoreBottom = false; return true;
      case 'ArrowDown': scoreBottom = true; return true;
    }
    if (event.key === '+' || event.key === '=' || event.code === 'NumpadAdd') {
      scoreSize = Math.min(150, scoreSize + 10);
      return true;
    }
    if (event.key === '-' || event.key === '_' || event.code === 'NumpadSubtract') {
      scoreSize = Math.max(50, scoreSize - 10);
      return true;
    }
    return false;
  }
  function control(event: KeyboardEvent) {
    if (EditorDialogController.isOpen() || event.isComposing) return;
    // Do not let the opening Enter/G event reach the editor's dialog handler.
    event.stopPropagation();
    if (event.key === 'Tab') {
      resetHeldKeys();
      const controls = [...panel.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)')];
      const first = controls[0], last = controls.at(-1);
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      return;
    }
    if (event.key === 'Escape') { event.preventDefault(); close(); return; }
    if (event.ctrlKey || event.metaKey || event.altKey) { resetHeldKeys(); event.preventDefault(); return; }
    const key = event.key.toLowerCase();
    if (key === 'c' || event.code === 'KeyC') {
      event.preventDefault();
      if (!event.repeat) { cameraKeys.reset(); scoreModifier = true; }
      return;
    }
    if (scoreModifier && adjustScore(event)) { event.preventDefault(); return; }
    if (event.target === seekBar && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault();
      seek(position + (['ArrowLeft', 'ArrowDown'].includes(event.key) ? -1 : 1) * (event.shiftKey ? 1 / 60 : 1));
      return;
    }
    const editable = event.target instanceof HTMLElement && !!event.target.closest('input, select, button');
    const nativeInput = event.target instanceof HTMLElement && !!event.target.closest('input, select, textarea, [contenteditable="true"]');
    if (!nativeInput && cameraKeys.press(event)) {
      event.preventDefault();
      if (!event.repeat) scene?.moveCamera(cameraKeys.input(), 1 / 60);
      return;
    }
    if (event.key === 'Enter' && !editable) { event.preventDefault(); if (!event.repeat) { if (result) toggle(); else void generate(); } }
    else if (event.key === ' ' && !editable) { event.preventDefault(); if (!event.repeat) toggle(); }
    else if (key === 'g') { event.preventDefault(); if (!event.repeat) void generate(); }
    else if (key === 'n') { event.preventDefault(); if (!event.repeat) showNotes = !showNotes; }
    else if (key === 's') { event.preventDefault(); if (!event.repeat) showScore = !showScore; }
    else if (key === 'v') { event.preventDefault(); cameraKeys.reset(); scene?.view('notes'); }
    else if (!editable && ['Home', 'End'].includes(event.key)) {
      event.preventDefault();
      seek(event.key === 'Home' ? 0 : duration);
    } else if (!editable && (event.key === '[' || event.key === ']')) {
      event.preventDefault(); const values = [0.25, 0.5, 1, 1.5, 2];
      changeSpeed(values[Math.max(0, Math.min(values.length - 1, values.indexOf(speed) + (event.key === '[' ? -1 : 1)))]);
    } else if (key === 'r') {
      event.preventDefault(); cameraKeys.reset(); scene?.view('default');
    }
  }
  onMount(() => {
    alive = true; panel.focus();
    const release = (event: KeyboardEvent) => {
      if (event.code === 'KeyC' || event.key.toLowerCase() === 'c') scoreModifier = false;
      cameraKeys.release(event);
    };
    const visibility = () => { if (document.hidden) resetHeldKeys(); };
    window.addEventListener('keyup', release);
    window.addEventListener('blur', resetHeldKeys);
    document.addEventListener('visibilitychange', visibility);
    panel.addEventListener('focusin', resetHeldKeys);
    panel.addEventListener('pointerdown', resetHeldKeys);
    if (result) transport.setSequence(animationAudio(result.performance));
    let frame = 0;
    void import('../infra/motion/scene.ts').then(module => {
      if (!alive) return;
      try {
        scene = module.createScene(viewport); sceneReady = true;
        let previousFrame = performance.now();
        const render = (now: number) => {
          if (!alive) return;
          scene?.moveCamera(cameraKeys.input(), (now - previousFrame) / 1000);
          previousFrame = now;
          position = transport.position; playing = transport.playing;
          playingNoteIds = showScore && playing && noteHighlight ? noteHighlight(position - ANIMATION_LEAD_IN) : noPlayingNotes;
          try { scene?.draw(result?.performance.notes ?? [], position, false, undefined, 'scale', true, 'connected', 'smooth', true, result?.performance, showNotes); }
          catch (error) {
            transport.pause(); playing = false; result = null; saveSnapshot(null);
            showError('Animation Playback Failed', error instanceof Error ? error.message : String(error));
          }
          frame = requestAnimationFrame(render);
        };
        render(performance.now());
      } catch (error) { sceneError = '3D rendering is unavailable.'; showError('3D Rendering Failed', `${sceneError} ${error instanceof Error ? error.message : String(error)}`); }
    }).catch(() => { if (alive) { sceneError = 'The 3D renderer could not be loaded.'; showError('3D Rendering Failed', sceneError); } });
    return () => {
      alive = false; generation?.abort(); calculation.cancel(); cancelAnimationFrame(frame); transport.dispose(); scene?.dispose(); resetHeldKeys();
      window.removeEventListener('keyup', release);
      window.removeEventListener('blur', resetHeldKeys);
      document.removeEventListener('visibilitychange', visibility);
      panel.removeEventListener('focusin', resetHeldKeys);
      panel.removeEventListener('pointerdown', resetHeldKeys);
    };
  });
</script>

<div class="overlay">
  <div class="animation-modal" role="dialog" aria-modal="true" aria-labelledby="animation-title" aria-describedby="animation-help"
    tabindex="-1" bind:this={panel} onkeydown={control} inert={$editorDialogStore !== null}>
    <header><h2 id="animation-title">Hand Animation · {inspection.scopeLabel}</h2><button onclick={close}>Close <kbd>Esc</kbd></button></header>
    <div class="status" aria-live="polite">
      <span>{sceneError || (loading ? 'Generating animation…' : result ? (stale ? 'Score updated — regenerate to apply changes.' : 'Animation ready') :
        `Fingering ${inspection.assigned}/${inspection.attacks} · ${inspection.issues.length ? 'Score needs attention' : 'Ready to generate'}`)}{!instrument ? ' · Audio unavailable' : ''}</span>
      <button disabled={loading || !sceneReady} onclick={generate}>{result ? 'Regenerate' : 'Generate'} <kbd>G</kbd></button>
    </div>
    <div class="stage">
      <div class="viewport" bind:this={viewport}></div>
      {#if loading}
        <div class="placeholder">
          <div class="generation-progress">
            {#if !motionReady}
              <p role="status">{progressLabel}…</p>
              {#if progress}
                <progress aria-label={progressLabel} max={progress.total} value={progress.completed}></progress>
                <div class="generation-detail">
                  <span>{measureLabel}{measureLabel && progress.hand ? ' · ' : ''}{progress.hand === 'left' ? 'Left hand' : progress.hand === 'right' ? 'Right hand' : ''}</span>
                  <span>{progress.completed} / {progress.total}</span>
                </div>
              {:else}
                <progress aria-label={progressLabel}></progress>
              {/if}
            {/if}
            {#if audioProgress}
              <p role="status">{audioProgress.completed === audioProgress.total ? 'Piano samples ready' : 'Loading piano samples…'}</p>
              <progress aria-label="Piano samples loaded" max={audioProgress.total} value={audioProgress.completed}></progress>
              <div class="generation-detail"><span></span><span>{audioProgress.completed} / {audioProgress.total}</span></div>
            {/if}
          </div>
        </div>
      {:else if !result}
        <div class="placeholder">{sceneError || (range ? 'Generate an animation from the selected measures.' : 'Generate an animation from the current score.')}</div>
      {:else if showScore}
        <div class="animation-score" class:score-right={scoreRight} class:score-bottom={scoreBottom} style:--score-scale={scoreSize / 100}>
          <ScorePreview animation activeIndex={currentMeasure} outline={result.project.outline} trills={result.project.trills}
            tempoChanges={result.project.tempoChanges} clefChanges={result.project.clefChanges} slurs={result.project.slurs}
            dynamicChanges={result.project.dynamicChanges} hairpins={result.project.hairpins} glissandi={result.project.glissandi}
            selectedNoteIds={playingNoteIds} />
        </div>
      {/if}
      <nav aria-label="Animation display" class:beside-score={scoreAtTop} class:controls-left={scoreAtTop && scoreRight}
        style:--score-scale={scoreSize / 100}>
        <button aria-pressed={showNotes} onclick={() => showNotes = !showNotes}>Notes {showNotes ? 'on' : 'off'} <kbd>N</kbd></button>
        <button onclick={() => scene?.view('notes')}>Note view <kbd>V</kbd></button>
        <button onclick={() => scene?.view('default')}>Reset view <kbd>R</kbd></button>
        <button aria-pressed={showScore} onclick={() => showScore = !showScore}>Score {showScore ? 'on' : 'off'} <kbd>S</kbd></button>
      </nav>
    </div>
    <footer>
      <div class="transport">
        <button disabled={!result || loading} onclick={toggle}>{playing ? 'Pause' : 'Play'}</button>
        <input aria-label="Playback position" type="range" min="0" max={duration} step={0.01} value={position} bind:this={seekBar}
          disabled={!result || loading} oninput={event => seek(Number(event.currentTarget.value))} />
        <output>{position.toFixed(2)} / {duration.toFixed(2)} s</output>
        <select aria-label="Playback speed" value={speed} onchange={event => changeSpeed(Number(event.currentTarget.value))}>
          <option value={0.25}>0.25×</option><option value={0.5}>0.5×</option><option value={1}>1×</option><option value={1.5}>1.5×</option><option value={2}>2×</option>
        </select>
      </div>
      <p id="animation-help">Arrows: pan · Shift+arrows: rotate · +/−: zoom · N: notes · V: note view · R: reset view · Space: play · Tab to seek bar: arrows seek<br />
        C+arrows: move score · C+/−: resize score · S: show/hide score</p>
    </footer>
  </div>
</div>

<style>
  .overlay { position: fixed; z-index: 9500; inset: 0; display: grid; place-items: center; background: rgb(8 20 27 / 65%); }
  .animation-modal { box-sizing: border-box; width: 1040px; height: 720px; display: grid; grid-template-rows: 48px 40px minmax(0, 1fr) 80px; border: 1px solid #6d9caa; border-radius: 5px; overflow: hidden; background: #dce9eb; color: #20363d; box-shadow: 0 12px 38px #0006; outline: none; }
  header, .status { display: flex; align-items: center; justify-content: space-between; padding: 0 14px; gap: 12px; }
  header { background: #c5dcd9; border-bottom: 1px solid #9eb7b8; }
  h2 { font-size: 15px; margin: 0; }
  .status { font-size: 12px; }
  button, select { color: #20363d; background: #edf4f4; border: 1px solid #698892; border-radius: 3px; padding: 5px 10px; font: inherit; font-size: 12px; }
  button { cursor: pointer; white-space: nowrap; }
  button:disabled { opacity: 0.5; cursor: default; }
  button:focus-visible, select:focus-visible, input:focus-visible { outline: 2px solid #087f90; outline-offset: 2px; }
  kbd { font: inherit; opacity: 0.65; margin-left: 5px; }
  .stage { position: relative; min-height: 0; background: #101a25; }
  .viewport { position: absolute; inset: 0; }
  .viewport :global(canvas) { display: block; }
  .placeholder { position: absolute; inset: 0; display: grid; place-items: center; background: #101a25b8; color: #dce9eb; font-size: 14px; pointer-events: none; }
  .generation-progress { width: min(360px, 85%); }
  .generation-progress p { margin: 0 0 8px; }
  .generation-progress progress { display: block; width: 100%; height: 12px; accent-color: #72bfba; }
  .generation-detail { display: flex; justify-content: space-between; gap: 12px; min-height: 1.4em; margin-top: 6px; font-size: 12px; font-variant-numeric: tabular-nums; }
  .animation-score { position: absolute; top: 12px; left: 12px; z-index: 1; pointer-events: none;
    transform: scale(var(--score-scale)); transform-origin: var(--score-x, left) var(--score-y, top); }
  .animation-score.score-right { left: auto; right: 12px; --score-x: right; }
  .animation-score.score-bottom { top: auto; bottom: 12px; --score-y: bottom; }
  nav { position: absolute; z-index: 2; right: 12px; top: 12px; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
  nav.beside-score { max-width: calc(100% - 480px * var(--score-scale) - 36px); }
  nav.controls-left { right: auto; left: 12px; justify-content: flex-start; }
  footer { padding: 10px 14px 8px; box-sizing: border-box; }
  .transport { display: flex; gap: 12px; align-items: center; }
  .transport button { width: 70px; }
  input { flex: 1; min-width: 0; accent-color: #326f79; }
  output { width: 150px; font: 12px monospace; text-align: right; white-space: nowrap; }
  footer p { margin: 8px 0 0; font-size: 11px; color: #536970; }
</style>
