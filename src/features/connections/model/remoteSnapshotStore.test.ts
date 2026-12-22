import { expect, it } from "vitest";
import type { HostSession } from "./protocol";
import { snapshotForStoredRemote } from "./remoteSnapshotStore";

function snapshotWithImage(size: number): HostSession {
  return {
    projectId: "project",
    revision: 1,
    status: "idle",
    updatedAt: 1,
    session: {
      id: "session",
      cwd: "/project",
      harness: "codex",
      model: "codex:test",
      title: "test",
      blocks: [
        {
          id: "block",
          role: "user",
          text: "image",
          attachments: [
            {
              id: "00000000-0000-4000-8000-000000000000",
              name: "image.png",
              mimeType: "image/png",
              kind: "image",
              size,
              data: "aGVsbG8=",
              previewUrl: "blob:preview",
            },
          ],
        },
      ],
    },
  };
}

it("keeps small image bytes but strips object URLs", () => {
  const stored = snapshotForStoredRemote(snapshotWithImage(5));
  const file = stored.session.blocks[0].attachments![0];
  expect(file.data).toBe("aGVsbG8=");
  expect(file.previewUrl).toBeUndefined();
});

it("strips large image bytes", () => {
  const stored = snapshotForStoredRemote(snapshotWithImage(600 * 1024));
  const file = stored.session.blocks[0].attachments![0];
  expect(file.data).toBeUndefined();
  expect(file.previewUrl).toBeUndefined();
});
