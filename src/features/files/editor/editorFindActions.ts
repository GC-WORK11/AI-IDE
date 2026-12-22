import { keybindingPressed } from "../../settings/model/settings";
import {
  handleFilePreviewFindKey,
  openFindInActiveFilePreview,
} from "../ui/FilePreviewSearch";

// Structural handoff keeps CodeMirror out of the shell's startup chunk.
type EditorFindView = any;

type EditorFindImplementation = {
  editorViewForFind: () => EditorFindView | null;
  openSearchPanel: (view: EditorFindView) => boolean;
  openReplacePanel: (view: EditorFindView) => boolean;
  findNext: (view: EditorFindView) => boolean;
  findPrevious: (view: EditorFindView) => boolean;
  closeSearchPanel: (view: EditorFindView) => boolean;
  searchPanelOpen: (view: EditorFindView) => boolean;
};

let implementation: EditorFindImplementation | null = null;

/** Registered by the CodeMirror search module when a file editor loads it. */
export function registerEditorFindImplementation(
  next: EditorFindImplementation,
): void {
  implementation = next;
}

export function handleEditorFindKey(event: KeyboardEvent): boolean {
  if (event.isComposing) return false;

  const target = event.target instanceof Element ? event.target : null;
  if (
    target?.closest(
      "[data-file-picker], [data-model-picker], [data-branch-picker], [data-skill-picker], [data-mention-picker]",
    )
  ) {
    return false;
  }

  if (handleFilePreviewFindKey(event)) return true;
  if (!implementation) return false;

  const view = implementation.editorViewForFind();
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();

  const defaultReplace = mod && event.altKey && !event.shiftKey && key === "f";
  const defaultFind = mod && !event.altKey && !event.shiftKey && key === "f";
  if (
    (defaultReplace && !keybindingPressed("Editor: Replace", event, true)) ||
    (defaultFind && !keybindingPressed("Editor: Find", event, true))
  ) {
    event.preventDefault();
    return true;
  }

  if (keybindingPressed("Editor: Replace", event, defaultReplace)) {
    if (!view) return false;
    event.preventDefault();
    implementation.openReplacePanel(view);
    return true;
  }

  if (keybindingPressed("Editor: Find", event, defaultFind)) {
    if (!view) return false;
    event.preventDefault();
    implementation.openSearchPanel(view);
    return true;
  }

  if (event.key === "F3" || (mod && !event.altKey && key === "g")) {
    if (!view) return false;
    event.preventDefault();
    (event.shiftKey ? implementation.findPrevious : implementation.findNext)(view);
    return true;
  }

  if (event.key === "Escape") {
    if (!view || !implementation.searchPanelOpen(view)) return false;
    event.preventDefault();
    implementation.closeSearchPanel(view);
    return true;
  }

  return false;
}

export function isHiddenEditorHost(node: {
  closest: (selector: string) => unknown;
  checkVisibility?: () => boolean;
}): boolean {
  if (node.closest(".hidden, .invisible, [hidden], [aria-hidden='true']")) {
    return true;
  }
  if (typeof node.checkVisibility === "function" && !node.checkVisibility()) {
    return true;
  }
  return false;
}

export function openFindInActiveEditor(): boolean {
  if (openFindInActiveFilePreview()) return true;
  const view = implementation?.editorViewForFind();
  if (!view || !implementation) return false;
  implementation.openSearchPanel(view);
  return true;
}
