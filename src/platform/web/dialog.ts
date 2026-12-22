export async function ask(
  message: string,
  _options?: unknown,
): Promise<boolean> {
  return window.confirm(message);
}

export async function message(
  text: string,
  _options?: unknown,
): Promise<void> {
  window.alert(text);
}

export async function open(
  _options?: unknown,
): Promise<string | string[] | null> {
  // Browsers cannot grant a server-side absolute folder path through a native
  // picker. AI-IDE's remote project dialog browses host folders instead.
  return null;
}
