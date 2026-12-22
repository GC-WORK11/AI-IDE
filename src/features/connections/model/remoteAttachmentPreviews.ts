import { forEachConcurrent } from "../../../shared/lib/concurrent";
import type { HostSession } from "./protocol";

type Chunk = { data: string; offset: number; size: number };
const downloads = new Map<string, Promise<string>>();

/** Preview bytes live only in desktop snapshots, not in every host database
 * write. Unchanged attachments reuse their previous data across delta syncs. */
export async function withRemoteAttachmentPreviews(
  machineId: string,
  snapshot: HostSession,
  known: HostSession | undefined,
  read: (params: {
    sessionId: string;
    id: string;
    offset: number;
  }) => Promise<Chunk>,
): Promise<HostSession> {
  const previous = new Map(
    (known?.session.id === snapshot.session.id ? known.session.blocks : [])
      .flatMap((block) => block.attachments ?? [])
      .map((file) => [file.id, file]),
  );
  let changed = false;
  const blocks = await Promise.all(
    snapshot.session.blocks.map(async (block) => {
      if (!block.attachments?.length) return block;
      const attachments = await Promise.all(
        block.attachments.map(async (file) => {
          if (
            file.kind !== "image" ||
            file.data ||
            file.previewUrl ||
            file.size > 20 * 1024 * 1024
          )
            return file;
          try {
            let data = previous.get(file.id)?.data;
            if (data === undefined) {
              const key = JSON.stringify([
                machineId,
                snapshot.session.id,
                file.id,
              ]);
              let download = downloads.get(key);
              if (!download) {
                download = (async () => {
                  const readChunk = async (offset: number) => {
                    const chunk = await read({
                      sessionId: snapshot.session.id,
                      id: file.id,
                      offset,
                    });
                    if (
                      chunk.size !== file.size ||
                      chunk.offset <= offset ||
                      chunk.offset > file.size ||
                      atob(chunk.data).length !== chunk.offset - offset ||
                      (chunk.offset < file.size &&
                        (chunk.offset - offset) % 3 !== 0)
                    )
                      throw new Error("Invalid image transfer");
                    return chunk;
                  };
                  const sequential = async () => {
                    const pieces: string[] = [];
                    let offset = 0;
                    while (offset < file.size) {
                      const chunk = await readChunk(offset);
                      pieces.push(chunk.data);
                      offset = chunk.offset;
                    }
                    return pieces.join("");
                  };

                  if (file.size === 0) return "";
                  const first = await readChunk(0);
                  if (first.offset >= file.size) return first.data;
                  const stride = first.offset;
                  const offsets: number[] = [];
                  for (let offset = stride; offset < file.size; offset += stride)
                    offsets.push(offset);
                  const chunks: Chunk[] = new Array(offsets.length);
                  await forEachConcurrent(offsets, 4, async (offset, index) => {
                    chunks[index] = await readChunk(offset);
                  });
                  let covered = first.offset;
                  for (let index = 0; index < offsets.length; index += 1) {
                    covered += chunks[index].offset - offsets[index];
                  }
                  // Host chunks are immutable and fixed-stride, so a short read
                  // should be impossible. Fall back to the old sequential path
                  // rather than ever joining an image with a hole in it.
                  if (covered !== file.size) return sequential();
                  return [first.data, ...chunks.map((chunk) => chunk.data)].join("");
                })().finally(() => downloads.delete(key));
                downloads.set(key, download);
              }
              data = await download;
            }
            return { ...file, data };
          } catch {
            // Missing images must not hide the conversation or mark its host offline.
            return file;
          }
        }),
      );
      if (
        attachments.every((file, index) => file === block.attachments![index])
      )
        return block;
      changed = true;
      return { ...block, attachments };
    }),
  );
  return changed
    ? { ...snapshot, session: { ...snapshot.session, blocks } }
    : snapshot;
}
