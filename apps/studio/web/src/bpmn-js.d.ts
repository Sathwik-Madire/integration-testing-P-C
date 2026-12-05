// bpmn-js ships no type declarations. Only the small surface Studio uses is described here.
declare module 'bpmn-js/lib/NavigatedViewer' {
  export default class NavigatedViewer {
    constructor(options: { container: HTMLElement; additionalModules?: object[] });
    importXML(xml: string): Promise<unknown>;
    get(service: 'canvas'): { zoom(mode: 'fit-viewport'): void; addMarker(id: string, marker: string): void; removeMarker(id: string, marker: string): void };
    get(service: 'overlays'): {
      add(id: string, type: string, overlay: { position: { top?: number; bottom?: number; left?: number; right?: number }; html: HTMLElement; scale?: boolean | { min?: number; max?: number } }): string;
      remove(overlayId: string): void;
    };
    get(service: 'elementRegistry'): { get(id: string): unknown };
    get(service: 'zoomScroll'): { stepZoom(step: number): void };
    destroy(): void;
  }
}

// dmn-js ships no type declarations either. Only the read-only viewer surface Studio uses is described here.
declare module 'dmn-js/lib/Viewer' {
  export interface DmnView {
    type: 'drd' | 'decisionTable' | 'literalExpression' | 'boxedExpression';
    element: { id?: string; name?: string };
  }
  export default class Viewer {
    constructor(options: { container: HTMLElement });
    importXML(xml: string, options?: { open?: boolean }): Promise<unknown>;
    getViews(): DmnView[];
    open(view: DmnView): Promise<unknown>;
    destroy(): void;
  }
}
