import { useState } from "react";
import type { HarnessId } from "../model/session";
import { HARNESS_TITLE } from "../model/session";
import { HarnessIcon } from "./HarnessIcon";
import { Check, RefreshCw } from "../../../shared/ui/icons";

export type ProviderSignInState = "idle" | "running" | "complete" | "error";

export function ProviderSignInPanel({
  harness,
  state,
  error,
  onSignIn,
  onComplete,
  completeActionLabel,
  autoFocus = false,
}: {
  harness: HarnessId;
  state: ProviderSignInState;
  error: string | null;
  onSignIn: (credential?: string) => void;
  onComplete?: () => void;
  completeActionLabel?: string;
  autoFocus?: boolean;
}) {
  const title = HARNESS_TITLE[harness];
  const complete = state === "complete";
  const apiKeyProvider = import.meta.env.MODE === "web" && (harness === "claude" || harness === "codex");
  const [credential, setCredential] = useState("");
  const signIn = () => onSignIn(apiKeyProvider ? credential.trim() : undefined);

  return (
    <div
      className="flex min-h-68 flex-col items-center justify-center px-5 py-6"
      aria-live="polite"
    >
      <span className="grid size-16 place-items-center rounded-2xl bg-content/[0.06] text-content ring-1 ring-inset ring-content/[0.08] shadow-sm">
        <HarnessIcon harness={harness} className="size-9" />
      </span>
      <h2 className="mt-3.5 text-[15px] font-medium leading-5 text-content">
        {complete ? `Signed in to ${title}` : "Authentication required"}
      </h2>
      <p className="mt-1 max-w-56 text-[11px] leading-4 text-content/45">
        {complete
          ? "You can retry your last message now."
          : apiKeyProvider
            ? `Paste an API key to continue using ${title}. It is stored only on this AI-IDE server.`
            : `Sign in to continue using ${title}.`}
      </p>
      {apiKeyProvider && !complete ? (
        <input
          type="password"
          autoFocus={autoFocus}
          value={credential}
          disabled={state === "running"}
          onChange={(event) => setCredential(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && credential.trim()) signIn();
          }}
          placeholder={harness === "claude" ? "sk-ant-…" : "sk-…"}
          autoComplete="off"
          spellCheck={false}
          className="mt-4 h-8 w-56 rounded-lg border border-content/10 bg-content/[0.04] px-2.5 text-[12px] text-content outline-none placeholder:text-content/25 focus:border-accent/60"
        />
      ) : null}
      <button
        type="button"
        autoFocus={autoFocus && !apiKeyProvider}
        className="mt-4 inline-flex h-8 items-center  gap-1.5 rounded-lg bg-content px-3.5 text-[12px] font-medium text-background-base transition-transform duration-150 ease-out hover:bg-content/85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent active:scale-[0.98] disabled:cursor-default disabled:opacity-55 text-center"
        disabled={state === "running" || (complete && !onComplete) || (apiKeyProvider && !complete && !credential.trim())}
        onClick={complete && onComplete ? onComplete : signIn}
      >
        {state === "running" ? (
          <RefreshCw className="size-3.5 animate-spin" aria-hidden />
        ) : complete ? (
          <Check className="size-3.5" aria-hidden />
        ) : null}
        {state === "running"
          ? (apiKeyProvider ? "Saving key…" : "Waiting for browser…")
          : complete
            ? (completeActionLabel ?? "Signed in")
            : apiKeyProvider
              ? `Save ${title} key`
              : `Sign in to ${title}`}
      </button>
      {state === "error" && error ? (
        <p
          className="mt-2.5 max-w-60 text-[10px] leading-4 text-red-500"
          role="status"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
