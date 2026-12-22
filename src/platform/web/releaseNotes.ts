import type {
  ReleaseNotesDocument,
  ReleaseNotesPresentation,
  ReleaseNotesTabSource,
} from "../../app/model/releaseNotes";

export type {
  ReleaseNotesDocument,
  ReleaseNotesPresentation,
  ReleaseNotesTabSource,
} from "../../app/model/releaseNotes";

export function releaseNotesTitle(version: string): string {
  return `What's new in AI-IDE ${version}`;
}

// Web deployments replace assets atomically and have no desktop updater feed,
// so the browser shell does not need to carry the whole desktop changelog in
// its first workspace chunk.
export function releaseNotesForVersion(): ReleaseNotesDocument | null {
  return null;
}

export function releaseNotesMarkdown(
  _source: ReleaseNotesTabSource,
): string | null {
  return null;
}

export function presentReleaseNotes(): ReleaseNotesPresentation | null {
  return null;
}

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

export function formatReleaseDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return iso;
  const month = MONTHS[Number(match[2]) - 1];
  return month ? `${Number(match[3])} ${month} ${match[1]}` : iso;
}
