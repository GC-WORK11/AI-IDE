export type UnlistenFn = () => void;
export type Event<T> = {
  event: string;
  payload: T;
  id?: number;
};

const target = new EventTarget();

if (typeof EventSource !== "undefined") {
  const source = new EventSource("/web/events");
  source.onmessage = (message) => {
    try {
      const value = JSON.parse(message.data) as { event?: string; payload?: unknown };
      if (typeof value.event === "string") {
        target.dispatchEvent(new CustomEvent(value.event, { detail: value.payload }));
      }
    } catch {
      // Ignore a malformed server event; EventSource keeps the stream alive.
    }
  };
}

export async function listen<T>(
  event: string,
  handler: (event: Event<T>) => void,
): Promise<UnlistenFn> {
  const listener = (native: globalThis.Event) => {
    const detail = (native as CustomEvent<T>).detail;
    handler({ event, payload: detail });
  };
  target.addEventListener(event, listener);
  return () => target.removeEventListener(event, listener);
}

export async function emit<T>(event: string, payload?: T): Promise<void> {
  target.dispatchEvent(new CustomEvent(event, { detail: payload }));
}

export async function once<T>(
  event: string,
  handler: (event: Event<T>) => void,
): Promise<UnlistenFn> {
  const unlisten = await listen<T>(event, (value) => {
    unlisten();
    handler(value);
  });
  return unlisten;
}
