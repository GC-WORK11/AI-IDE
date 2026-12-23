export type UnlistenFn = () => void;
export type Event<T> = {
  event: string;
  payload: T;
  id?: number;
};

const target = new EventTarget();

import { apiUrl, pairToken } from "./core";

if (typeof WebSocket !== "undefined") {
  // Events ride a WebSocket: unlike SSE it streams bidirectionally through
  // buffering proxies and tunnels, and unlike either it never carries the
  // access key — each connection redeems a single-use thirty-second ticket
  // minted by an authenticated POST. Reconnects mint a fresh ticket, so an
  // observed URL is never reusable.
  const mintTicket = async (): Promise<string | null> => {
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-AI-ID-Request": "1",
      };
      const paired = pairToken();
      // Cross-origin without a credential can never mint: the 401 noise at
      // every boot before pairing lands is pure console litter.
      if (!paired && new URL(apiUrl("/web/events-ticket"), window.location.origin).origin !== window.location.origin) {
        return null;
      }
      if (paired) headers.Authorization = `Bearer ${paired}`;
      const response = await fetch(apiUrl("/web/events-ticket"), {
        method: "POST",
        headers,
        body: "{}",
      });
      if (!response.ok) return null;
      const value = (await response.json()) as { ticket?: string };
      return typeof value.ticket === "string" ? value.ticket : null;
    } catch {
      return null;
    }
  };

  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  // Pairing swaps which machine this stream belongs to. The old socket must
  // die at once — otherwise the machine we just left keeps streaming spoofed
  // terminal/project state into the UI. The generation guard stops the
  // retired socket's own close handler from resurrecting a connection, and
  // the reconnect below mints a fresh ticket against the new endpoint.
  let generation = 0;
  const retireSocket = () => {
    generation += 1;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const retiring = socket;
    socket = null;
    if (retiring) {
      retiring.onmessage = null;
      retiring.onclose = null;
      retiring.onerror = null;
      try {
        retiring.close();
      } catch {
        /* already closed */
      }
    }
  };
  window.addEventListener("monocode:pairing-changed", () => {
    retireSocket();
    reconnectTimer = setTimeout(connect, 250);
  });
  const connect = async () => {
    const mine = generation;
    const ticket = await mintTicket();
    if (mine !== generation) return;
    if (!ticket) {
      reconnectTimer = setTimeout(connect, 2_000);
      return;
    }
    const base = apiUrl("/web/events-ws");
    const wsUrl = `${base.replace(/^http/, "ws")}?ticket=${encodeURIComponent(ticket)}`;
    try {
      socket = new WebSocket(wsUrl);
    } catch {
      reconnectTimer = setTimeout(connect, 2_000);
      return;
    }
    socket.onmessage = (message) => {
      if (mine !== generation) return;
      try {
        const value = JSON.parse(String(message.data)) as { event?: string; payload?: unknown };
        if (typeof value.event === "string") {
          target.dispatchEvent(new CustomEvent(value.event, { detail: value.payload }));
        }
      } catch {
        // Ignore a malformed server event; the socket stays alive.
      }
    };
    socket.onclose = () => {
      if (mine !== generation) return;
      socket = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, 1_000);
    };
    socket.onerror = () => {
      try {
        socket?.close();
      } catch {
        /* already closed */
      }
    };
  };
  void connect();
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
