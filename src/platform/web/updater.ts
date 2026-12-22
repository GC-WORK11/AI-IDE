export type DownloadEvent =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

export class Update {
  constructor(
    public readonly version: string,
    public readonly currentVersion: string,
    public readonly body?: string,
  ) {}

  async downloadAndInstall(): Promise<void> {}

  async download(): Promise<void> {}

  async install(): Promise<void> {}
}

export async function check(): Promise<Update | null> {
  return null;
}
