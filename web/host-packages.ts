import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { version } from "../package.json";

const HEX = /^[0-9a-f]{64}$/;
const PACKAGE_NAME = /^monocode-host-(?:darwin|linux|win32)-(?:arm64|x64)\.(?:tar\.gz|zip)$/;

export type HostPackageManifest = {
  version: string;
  nodeVersion: string;
  artifacts: Record<string, { file: string; sha256: string }>;
};

const REQUIRED_TARGETS = [
  "linux-x64",
  "linux-arm64",
  "darwin-x64",
  "darwin-arm64",
  "win32-x64",
  "win32-arm64",
] as const;

type Verified = { mtimeMs: number; size: number; sha256: string; expected: string };

export class HostPackages {
  private constructor(
    private readonly directory: string,
    private manifest: HostPackageManifest,
  ) {}

  private readonly verified = new Map<string, Promise<Verified>>();

  private static async readManifest(directory: string): Promise<HostPackageManifest> {
    const manifest: HostPackageManifest = JSON.parse(await readFile(join(directory, "host-packages.json"), "utf8"));
    if (!manifest || typeof manifest.version !== "string" || !manifest.artifacts)
      throw new Error("Invalid host package manifest");
    if (manifest.version !== version)
      throw new Error(`Host package manifest version ${manifest.version} does not match AI-IDE ${version}`);
    for (const target of REQUIRED_TARGETS) {
      if (!manifest.artifacts[target])
        throw new Error(`Host package manifest is incomplete; missing ${target}. Build with npm run host:package -- --all.`);
    }
    for (const [target, artifact] of Object.entries(manifest.artifacts)) {
      const extension = target.startsWith("win32-") ? "zip" : "tar.gz";
      if (
        artifact.file !== `monocode-host-${target}.${extension}` ||
        !PACKAGE_NAME.test(artifact.file) ||
        !HEX.test(artifact.sha256)
      )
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

  private async verify(file: string, expected: string): Promise<Verified> {
    const path = join(this.directory, file);
    const info = await stat(path);
    if (!info.isFile()) throw new Error("Host package is not a file");
    const key = `${path}:${expected}`;
    const cachedPromise = this.verified.get(key);
    if (cachedPromise) {
      const cached = await cachedPromise.catch(() => undefined);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size)
        return cached;
    }
    const next = (async () => {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
      const sha256 = hash.digest("hex");
      if (sha256 !== expected) throw new Error(`Host package checksum mismatch for ${file}`);
      return { mtimeMs: info.mtimeMs, size: info.size, sha256, expected };
    })();
    this.verified.set(key, next);
    if (this.verified.size > 32) this.verified.delete(this.verified.keys().next().value!);
    return next;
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
      let file = decodeURIComponent(url.pathname.slice(prefix.length));
      const checksum = file.endsWith(".sha256");
      if (checksum) file = file.slice(0, -".sha256".length);
      const artifact = Object.values(manifest.artifacts).find((entry) => entry.file === file);
      if (!artifact) {
        response.writeHead(404).end();
        return;
      }
      if (checksum) {
        const body = `${artifact.sha256}  ${artifact.file}\n`;
        response.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Length": Buffer.byteLength(body),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        response.end(request.method === "GET" ? body : undefined);
        return;
      }
      const verified = await this.verify(artifact.file, artifact.sha256);
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": verified.size,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      if (request.method === "HEAD") response.end();
      else createReadStream(join(this.directory, artifact.file)).pipe(response);
    } catch (error) {
      if (!response.headersSent) {
        response.writeHead(500, { "Cache-Control": "no-store" }).end(
          error instanceof Error ? error.message : "Host package failed",
        );
      } else response.destroy();
    }
  }
}
