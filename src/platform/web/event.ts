export type UnlistenFn = () => void;
export type Event<T> = {
  event: string;
  payload: T;
  id?: number;
};

const target = new EventTarget();

import { apiUrl, pairToken } from "./core";

if (typeof EventSource !== "undefined") {
  // EventSource cannot carry authorization headers, so a paired client
  // authenticates the stream with the key as a query parameter; the server
  // accepts it only on the events endpoint. Same-origin clients keep the
  // cookie flow and put nothing in the URL at all.
  const paired = pairToken();
  const eventsUrl = paired
    ? `${apiUrl("/web/events")}?access_token=${encodeURIComponent(paired)}`
    : apiUrl("/web/events");
  const source = new EventSource(eventsUrl);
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
