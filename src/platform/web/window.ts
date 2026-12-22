type UnlistenFn = () => void;

type FocusEvent = { payload: boolean };
type CloseEvent = { preventDefault: () => void };

const noop = async () => undefined;
const unlistenNoop: UnlistenFn = () => undefined;

class WebWindow {
  readonly label = "ai-id";

  async listen<T>(_event: string, _handler: (event: { payload: T }) => void): Promise<UnlistenFn> {
    return unlistenNoop;
  }

  async onFocusChanged(handler: (event: FocusEvent) => void): Promise<UnlistenFn> {
    const focus = () => handler({ payload: true });
    const blur = () => handler({ payload: false });
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    queueMicrotask(focus);
    return () => {
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
    };
  }

  async onCloseRequested(_handler: (event: CloseEvent) => void): Promise<UnlistenFn> {
    // Browser tabs own their close confirmation. Remote agent sessions keep
    // running on the host, so there is no desktop-style close interception.
    return unlistenNoop;
  }

  async onResized(handler: () => void): Promise<UnlistenFn> {
    window.addEventListener("resize", handler);
    return () => window.removeEventListener("resize", handler);
  }

  async isMaximized(): Promise<boolean> {
    return false;
  }

  async isFullscreen(): Promise<boolean> {
    return !!document.fullscreenElement;
  }

  async minimize(): Promise<void> {}
  async unminimize(): Promise<void> {}
  async maximize(): Promise<void> {}
  async toggleMaximize(): Promise<void> {
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
    else await document.documentElement.requestFullscreen().catch(() => undefined);
  }
  async close(): Promise<void> {
    window.close();
  }
  async hide(): Promise<void> {}
  async show(): Promise<void> {}
  async setFocus(): Promise<void> {
    window.focus();
  }
  async setTitle(title: string): Promise<void> {
    document.title = title;
  }
  async center(): Promise<void> {}
  async setDecorations(): Promise<void> {}
  async setAlwaysOnTop(): Promise<void> {}
  async setSkipTaskbar(): Promise<void> {}
  async setResizable(): Promise<void> {}
  async setMinimizable(): Promise<void> {}
  async setMaximizable(): Promise<void> {}
  async setClosable(): Promise<void> {}
  async setSize(): Promise<void> {}
  async setPosition(): Promise<void> {}
  async startDragging(): Promise<void> {}
  async isFocused(): Promise<boolean> {
    return document.hasFocus();
  }
}

const current = new WebWindow();

export function getCurrentWindow(): WebWindow {
  return current;
}

export { noop as cleanupWindow };
