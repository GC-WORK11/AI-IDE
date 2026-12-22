import { newDefaultSession, type RuntimeMode } from "../../features/sessions/model/session";

const companionUnavailable = () =>
  Promise.reject(
    new Error("The MonoCode companion-phone workspace is not available in AI ID web"),
  );

export const mobileProjectId = (path: string) => encodeURIComponent(path);

export function mobileNewSession(cwd: string, runtimeMode?: RuntimeMode) {
  return newDefaultSession(cwd, runtimeMode);
}

export function mobileCatalog() {
  return Promise.resolve({ projects: [], sessions: [], monos: [] });
}
export const mobileMessages = companionUnavailable;
export const mobileConversation = companionUnavailable;
export const mobileModels = companionUnavailable;
export function mobileChoice() {
  return {};
}
export function mobileQuestionReply() {
  return null;
}
export function applyMobileChoice<T extends object>(session: T, choice: object) {
  return { ...session, ...choice };
}
export const mobileProjectWorktrees = companionUnavailable;
export function mobileWorkspaceChoice() {
  return Promise.resolve({});
}
export const mobileProjectFiles = companionUnavailable;
export const mobileProjectSearch = companionUnavailable;
export const mobileProjectFile = companionUnavailable;
export function mobileFileHighlight() {
  return { lines: [], done: true };
}
export const mobileProjectChanges = companionUnavailable;
export const mobileProjectGit = companionUnavailable;
export const mobileProjectGitAction = companionUnavailable;
