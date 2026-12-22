import { memo, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type Props = {
  name: string;
  isDir: boolean;
  isOpen?: boolean;
  isRoot?: boolean;
  size?: number;
};

type IconPack = typeof import("react-material-icon-theme");
type IconDescriptor = {
  key: string;
  serverKey: string;
  name: string;
  isDir: boolean;
  isOpen: boolean;
  isRoot: boolean;
};

const webIcons = import.meta.env.MODE === "web";

/**
 * The Material icon pack inlines every glyph as a component — ~1.1 MB for
 * 16px decorations. In the web app the server resolves names and returns only
 * the glyphs visible in the tree. Desktop keeps the original lazy pack.
 */
let desktopPack: IconPack | null = null;
let desktopLoading: Promise<void> | null = null;
const desktopListeners = new Set<() => void>();

function loadDesktopPack() {
  if (webIcons || desktopPack || desktopLoading) return;
  desktopLoading = import("react-material-icon-theme").then((mod) => {
    desktopPack = mod;
    for (const listener of desktopListeners) listener();
  });
}

function subscribeDesktop(onStoreChange: () => void) {
  desktopListeners.add(onStoreChange);
  loadDesktopPack();
  return () => {
    desktopListeners.delete(onStoreChange);
  };
}

const svgCache = new Map<string, string>();
const iconListeners = new Map<string, Set<(svg: string) => void>>();
const pendingIcons = new Map<string, IconDescriptor>();
const serverKeys = new Map<string, string>();
let nextServerKey = 0;
let flushTimer: number | undefined;

function descriptorFor(name: string, isDir: boolean, isOpen: boolean, isRoot: boolean): IconDescriptor {
  const key = JSON.stringify([name, isDir, isOpen, isRoot]);
  let serverKey = serverKeys.get(key);
  if (!serverKey) {
    serverKey = `i${nextServerKey++}`;
    serverKeys.set(key, serverKey);
  }
  return { key, serverKey, name, isDir, isOpen, isRoot };
}

function cachedSvg(key: string): string | undefined {
  return svgCache.get(key);
}

function publishIcon(key: string, svg: string) {
  svgCache.set(key, svg);
  for (const listener of iconListeners.get(key) ?? []) listener(svg);
}

async function flushIcons() {
  flushTimer = undefined;
  const rows = [...pendingIcons.values()];
  pendingIcons.clear();
  if (rows.length === 0) return;
  try {
    const svgs = await invoke<Record<string, string>>("file_icons", {
      entries: rows.map((row) => ({
        key: row.serverKey,
        name: row.name,
        isDir: row.isDir,
        isOpen: row.isOpen,
        isRoot: row.isRoot,
      })),
    });
    for (const row of rows) publishIcon(row.key, svgs[row.serverKey] ?? "");
  } catch {
    for (const row of rows) publishIcon(row.key, "");
  }
}

function queueIcon(row: IconDescriptor) {
  if (svgCache.has(row.key)) return;
  pendingIcons.set(row.key, row);
  if (flushTimer === undefined) flushTimer = window.setTimeout(() => void flushIcons(), 0);
}

function subscribeIcon(row: IconDescriptor, listener: (svg: string) => void) {
  const cached = cachedSvg(row.key);
  if (cached !== undefined) {
    queueMicrotask(() => listener(cached));
    return () => {};
  }
  let listeners = iconListeners.get(row.key);
  if (!listeners) {
    listeners = new Set();
    iconListeners.set(row.key, listeners);
  }
  listeners.add(listener);
  queueIcon(row);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && !pendingIcons.has(row.key)) iconListeners.delete(row.key);
  };
}

/** Filename maps to the matching Material Icon Theme icon. */
export const FileTypeIcon = memo(function FileTypeIcon({
  name,
  isDir,
  isOpen = false,
  isRoot = false,
  size = 16,
}: Props) {
  const desktopIcons = useDesktopPack();
  const desktopIconName = !webIcons && desktopIcons
    ? isDir
      ? desktopIcons.getFolderIcon({ folderName: name, isOpen, isRoot })
      : resolveFileIcon(desktopIcons, name)
    : "";
  const svg = useIconSvg(name, isDir, isOpen, isRoot, desktopIcons, desktopIconName);
  // React compares this prop by identity. A fresh object replaces the SVG
  // subtree even when the glyph is unchanged (for example, on resize).
  const markup = useMemo(() => ({ __html: svg }), [svg]);

  if (!svg) {
    return (
      <span
        aria-hidden
        className="inline-block shrink-0"
        style={{ width: size, height: size }}
      />
    );
  }

  return (
    <span
      aria-hidden
      className="material-icon inline-block shrink-0 align-middle"
      style={{ width: size, height: size }}
      dangerouslySetInnerHTML={markup}
    />
  );
});

function useDesktopPack() {
  const [pack, setPack] = useState<IconPack | null>(desktopPack);
  useEffect(() => {
    if (webIcons) return;
    return subscribeDesktop(() => setPack(desktopPack));
  }, []);
  return webIcons ? null : pack;
}

function useIconSvg(
  name: string,
  isDir: boolean,
  isOpen: boolean,
  isRoot: boolean,
  desktopIcons: IconPack | null,
  desktopIconName: string,
) {
  const rowKey = JSON.stringify([name, isDir, isOpen, isRoot]);
  const [webSvg, setWebSvg] = useState(() => cachedSvg(rowKey) ?? "");
  useEffect(() => {
    if (!webIcons) return;
    const row = descriptorFor(name, isDir, isOpen, isRoot);
    const cached = cachedSvg(row.key);
    if (cached !== undefined) {
      setWebSvg(cached);
      return;
    }
    setWebSvg("");
    return subscribeIcon(row, setWebSvg);
  }, [name, isDir, isOpen, isRoot, rowKey]);
  return webIcons ? webSvg : desktopIcons?.getIconSvg(desktopIconName) ?? "";
}

/**
 * The package only checks `fileExtension` when that prop is set — it does not
 * peel an extension off `fileName`. Try the full name, then compound suffixes
 * (`d.ts`, then `ts`) so `.rs` / `.toml` / `.json` resolve by compound suffix.
 */
function resolveFileIcon(icons: IconPack, fileName: string): string {
  const key = fileName.toLowerCase();
  const fromName = icons.getFileIcon({
    fileName: key,
    fallback: "",
    iconPack: "",
  });
  if (fromName) return fromName;

  for (const ext of compoundExtensions(key)) {
    const fromExt = icons.getFileIcon({
      fileExtension: ext,
      fallback: "",
      iconPack: "",
    });
    if (fromExt) return fromExt;
  }

  return "file";
}

function compoundExtensions(fileName: string): string[] {
  const parts = fileName.split(".");
  const start = parts[0] === "" ? 1 : 0;
  const exts: string[] = [];
  for (let i = start + 1; i < parts.length; i++) {
    exts.push(parts.slice(i).join("."));
  }
  return exts;
}
