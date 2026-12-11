import PreviewSelection from './preview-selection.ts';
import PreviewFingerings from './preview-fingerings.ts';
import PreviewSections from './preview-sections.ts';
import PreviewPedals from './preview-pedals.ts';
import PreviewHairpins from './preview-hairpins.ts';
import { drawGlissandi } from './preview-glissandi.ts';
import PreviewViewport from './preview-viewport.ts';
import type PreviewMusicXml from '../musicxml/preview-musicxml.ts';
export type PreviewDocument = NonNullable<ReturnType<typeof PreviewMusicXml.create>>;
type PreviewDisplay = {
  paintSelection: ReturnType<typeof PreviewSelection.createPainter>;
  highlightMeasure: (offset: number) => void;
};
namespace ScorePreviewRenderer {
  export async function render(target: HTMLDivElement, preview: PreviewDocument, signal: AbortSignal,
    fitWindow = false): Promise<PreviewDisplay | undefined> {
    if (signal.aborted) return;
    const { OpenSheetMusicDisplay } = await import('opensheetmusicdisplay');
    if (signal.aborted) return;
    const stage = document.createElement('div');
    stage.style.cssText = 'position:absolute;width:1200px;visibility:hidden;pointer-events:none';
    target.append(stage);
    const removeStage = () => stage.remove();
    signal.addEventListener('abort', removeStage, { once: true });
    try {
      const renderer = new OpenSheetMusicDisplay(stage, {
        backend: 'svg', autoResize: false, disableCursor: true,
        drawTitle: false, drawSubtitle: false, drawComposer: false,
        drawLyricist: false, drawCredits: false, drawPartNames: false,
        drawPartAbbreviations: false, drawMeasureNumbers: true, useXMLMeasureNumbers: true,
        renderSingleHorizontalStaffline: true, autoBeam: true, alignRests: 2,
        newSystemFromXML: false, newPageFromXML: false,
      });
      renderer.setLogLevel('warn');
      renderer.EngravingRules.RenderPedals = false;
      // OSMD's default left shift causes the tempo mark to collide with the section label.
      renderer.EngravingRules.MetronomeMarkXShift = 0;
      await renderer.load(preview.xml);
      if (signal.aborted) return;
      renderer.render();
      const svg = stage.querySelector('svg');
      const measure = renderer.GraphicSheet.MeasureList[preview.activeOffset]?.[0];
      if (!svg || !measure) throw new Error('Missing rendered measure');
      const paintSelection = PreviewSelection.createPainter(PreviewSelection.mapNotes(renderer, preview.noteTargets));
      PreviewPedals.draw(svg, renderer, preview.pedals);
      PreviewHairpins.draw(svg, renderer, preview.hairpins);
      drawGlissandi(svg, renderer, preview.glissandi, preview.glissandoLabels);
      PreviewFingerings.draw(svg, renderer);
      PreviewSections.draw(svg, renderer, preview.sectionMarks);
      // OSMD positions use staff-space units; its default SVG uses ten pixels per unit.
      const measureBounds = (box: typeof measure.PositionAndShape) => ({
        left: (box.AbsolutePosition.x + box.BorderLeft) * 10, width: box.Size.width * 10,
      });
      const { left, width } = measureBounds(measure.PositionAndShape);
      const bounds = svg.getBBox();
      const viewportWidth = 478;
      const viewportHeight = 212;
      const view = fitWindow
        ? { x: bounds.x - 8, y: bounds.y - 8, width: bounds.width + 16, height: bounds.height + 16 }
        : PreviewViewport.viewBox(left, width, bounds.y, bounds.height);
      svg.setAttribute('viewBox', `${view.x} ${view.y} ${view.width} ${view.height}`);
      svg.setAttribute('width', String(viewportWidth));
      svg.setAttribute('height', String(viewportHeight));
      svg.style.display = 'block';
      const highlight = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      highlight.setAttribute('y', String(view.y));
      highlight.setAttribute('height', String(view.height));
      highlight.setAttribute('fill', '#fff3b5');
      const measures = renderer.GraphicSheet.MeasureList.map(staves => staves[0] && measureBounds(staves[0].PositionAndShape));
      const highlightMeasure = (offset: number) => {
        const bounds = measures[offset];
        highlight.style.display = bounds ? '' : 'none';
        if (!bounds) return;
        const { left, width } = bounds;
        highlight.setAttribute('x', String(left));
        highlight.setAttribute('width', String(width));
      };
      highlightMeasure(preview.activeOffset);
      svg.prepend(highlight);
      target.replaceChildren(svg);

      return { paintSelection, highlightMeasure };
    } finally {
      signal.removeEventListener('abort', removeStage);
      stage.remove();
    }
  }
}
export default ScorePreviewRenderer;
