type UnlistenFn = () => void;

class Webview {
  async onDragDropEvent(_handler: (event: { payload: unknown }) => void): Promise<UnlistenFn> {
    // Native file paths do not exist in browser drag events. Composer and
    // paste paths use browser File objects directly instead.
    return () => undefined;
  }

  async setZoom(scale: number): Promise<void> {
    (document.body.style as CSSStyleDeclaration & { zoom?: string }).zoom = String(scale);
  }
}

const current = new Webview();

export function getCurrentWebview(): Webview {
  return current;
}
