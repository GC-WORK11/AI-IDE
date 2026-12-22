import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";

const HEX = /^[0-9a-f]{64}$/;
const PACKAGE_NAME = /^monocode-host-(?:darwin|linux|win32)-(?:arm64|x64)\.(?:tar\.gz|zip)$/;

export type HostPackageManifest = {
  version: string;
  nodeVersion: string;
  artifacts: Record<string, { file: string; sha256: string }>;
};

export class HostPackages {
  private constructor(
    private readonly directory: string,
    private manifest: HostPackageManifest,
  ) {}

  private static async readManifest(directory: string): Promise<HostPackageManifest> {
    const manifest: HostPackageManifest = JSON.parse(await readFile(join(directory, "host-packages.json"), "utf8"));
    if (!manifest || typeof manifest.version !== "string" || !manifest.artifacts)
      throw new Error("Invalid host package manifest");
    for (const artifact of Object.values(manifest.artifacts)) {
      if (!PACKAGE_NAME.test(artifact.file) || !HEX.test(artifact.sha256))
        throw new Error("Invalid host package manifest entry");
    }
    return manifest;
  }

  static async load(directoryInput: string): Promise<HostPackages | null> {
    const directory = resolve(directoryInput);
    try {
      return new HostPackages(directory, await this.readManifest(directory));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  checksum(target: string): string {
    const artifact = this.manifest.artifacts[target];
    if (!artifact) throw new Error(`No AI-IDE host package exists for ${target}`);
    return artifact.sha256;
  }

  checksums(): Record<string, string> {
    return Object.fromEntries(
      Object.entries(this.manifest.artifacts).map(([target, artifact]) => [target, artifact.sha256]),
    );
  }

  async startJobServer(): Promise<{
    port: number;
    nonce: string;
    close(): Promise<void>;
  }> {
    const manifest = await HostPackages.readManifest(this.directory);
    this.manifest = manifest;
    const nonce = randomBytes(18).toString("base64url");
    const prefix = `/pkg/${nonce}/`;
    const server: Server = createServer(
      { requestTimeout: 300_000, headersTimeout: 10_000 },
      (request, response) => void this.serve(manifest, prefix, request, response),
    );
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolvePromise);
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    if (!port) throw new Error("Could not allocate a host package port");
    return {
      port,
      nonce,
      close: () =>
        new Promise((resolvePromise) => {
          server.closeAllConnections();
          server.close(() => resolvePromise());
        }),
    };
  }

  private async serve(
    manifest: HostPackageManifest,
    prefix: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (!url.pathname.startsWith(prefix) || (request.method !== "GET" && request.method !== "HEAD")) {
        response.writeHead(404).end();
        return;
      }
      const file = url.pathname.slice(prefix.length);
      const artifact = Object.values(manifest.artifacts).find((entry) => entry.file === file);
      if (!artifact) {
        response.writeHead(404).end();
        return;
      }
      const path = join(this.directory, artifact.file);
      const info = await stat(path);
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": info.size,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      if (request.method === "HEAD") response.end();
      else createReadStream(path).pipe(response);
    } catch {
      if (!response.headersSent) response.writeHead(404).end();
      else response.destroy();
    }
  }
}
