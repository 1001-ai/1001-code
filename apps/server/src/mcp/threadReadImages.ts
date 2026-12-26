// @effect-diagnostics nodeBuiltinImport:off - FileSystem.open does not expose O_NOFOLLOW or O_NONBLOCK.
import * as NodeFS from "node:fs";
import {
  type ChatAttachment,
  ChatAttachmentId,
  type ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestratorMcpThreadReadResult,
  isProviderSendTurnSupportedImageMimeType,
} from "@t3tools/contracts";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Prompt from "effect/ai/Prompt";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";

const MAX_IMAGES = 4;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ATTEMPTS = 8;
const isAttachmentId = Schema.is(ChatAttachmentId);

// Toolkit encodes the public fields as structuredContent. Only toModelOutput needs the bytes.
const images = Symbol("threadReadImages");
type Image = { readonly data: Uint8Array; readonly mediaType: string };

export function threadReadModelOutput(
  result: OrchestratorMcpThreadReadResult & { readonly [images]?: readonly Image[] },
) {
  return [
    Prompt.textPart({ text: JSON.stringify(result) }),
    ...(result[images] ?? []).map((image) => Prompt.filePart(image)),
  ];
}

function decodeImage(data: string, mediaType: string, remaining: number): Image | undefined {
  if (data.length > Math.ceil(remaining / 3) * 4) return;
  const bytes = Buffer.from(data, "base64");
  if (
    bytes.length > remaining ||
    imageMimeTypeFromBytes(bytes) !== mediaType ||
    bytes.toString("base64") !== data
  )
    return;
  return { data: bytes, mediaType };
}

const readAttachment = Effect.fn("OrchestratorMcpService.readAttachment")(function* (
  attachmentsDir: string | undefined,
  sourceThreadId: string,
  attachment: ChatAttachment,
  remaining: number,
) {
  const { id, sizeBytes, mimeType } = attachment;
  const segment = toSafeThreadAttachmentSegment(sourceThreadId);
  if (
    !attachmentsDir ||
    !segment ||
    !isAttachmentId(id) ||
    parseThreadSegmentFromAttachmentId(id) !== segment ||
    !isProviderSendTurnSupportedImageMimeType(mimeType) ||
    sizeBytes <= 0 ||
    sizeBytes > remaining
  )
    return;
  const path = resolveAttachmentPath({ attachmentsDir, attachment });
  if (!path) return;
  return yield* Effect.tryPromise({
    try: async () => {
      const stat = await NodeFS.promises.lstat(path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== sizeBytes) return;
      const file = await NodeFS.promises.open(
        path,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      try {
        const opened = await file.stat();
        if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== sizeBytes) return;
        const data = new Uint8Array(sizeBytes);
        let offset = 0;
        while (offset < sizeBytes) {
          const { bytesRead } = await file.read(data.subarray(offset));
          if (bytesRead === 0) return;
          offset += bytesRead;
        }
        const mediaType = imageMimeTypeFromBytes(data);
        if (mediaType === mimeType.toLowerCase()) return { data, mediaType };
      } finally {
        await file.close();
      }
    },
    catch: () => "unavailable" as const,
  }).pipe(Effect.orElseSucceed(() => undefined));
});

export const threadReadImages = Effect.fn("OrchestratorMcpService.threadReadImages")(function* (
  page: readonly OrchestrationV2ProjectedTurnItem[],
  attachmentsDir: string | undefined,
  newestFirst: boolean,
  messages: ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection["messages"]>,
) {
  const blocks: Image[] = [];
  const imagePositions: number[] = [];
  let remaining = MAX_BYTES;
  let attempts = 0;
  let omittedImages = 0;
  const candidates = ({ item, sourceThreadId }: OrchestrationV2ProjectedTurnItem) => {
    if (item.type === "dynamic_tool") return toolOutputImages(item.output);
    if (item.type !== "assistant_message" && item.type !== "user_message") return [];
    const attachments =
      item.attachments ??
      messages.get(sourceThreadId)?.find((message) => message.id === item.messageId)?.attachments;
    return attachments?.filter((attachment) => attachment.type === "image") ?? [];
  };
  for (const row of newestFirst ? page.toReversed() : page) {
    for (const candidate of candidates(row)) {
      if (blocks.length === MAX_IMAGES || remaining === 0 || ++attempts > MAX_ATTEMPTS) {
        omittedImages++;
        continue;
      }
      const image =
        "id" in candidate
          ? yield* readAttachment(attachmentsDir, row.sourceThreadId, candidate, remaining)
          : candidate.data && decodeImage(candidate.data, candidate.mimeType, remaining);
      if (!image) {
        omittedImages++;
        continue;
      }
      remaining -= image.data.length;
      blocks.push(image);
      imagePositions.push(row.position);
    }
  }
  return {
    ...(blocks.length ? { [images]: blocks, imagePositions } : {}),
    ...(omittedImages ? { omittedImages } : {}),
  };
});

export function withPeerThreadImages<A>(
  value: A,
  content: readonly { type: string; data?: string | undefined; mimeType?: string | undefined }[],
): A {
  if (
    !value ||
    typeof value !== "object" ||
    !("imagePositions" in value) ||
    !Array.isArray(value.imagePositions)
  )
    return value;
  const blocks: Image[] = [];
  let remaining = MAX_BYTES;
  for (const part of content) {
    if (part.type !== "image") continue;
    if (
      blocks.length === value.imagePositions.length ||
      blocks.length === MAX_IMAGES ||
      !part.data ||
      !part.mimeType
    )
      break;
    const image = decodeImage(part.data, part.mimeType, remaining);
    if (!image) break;
    blocks.push(image);
    remaining -= image.data.length;
  }
  const dropped = value.imagePositions.length - blocks.length;
  if (dropped === 0) return { ...value, [images]: blocks };
  const omitted =
    "omittedImages" in value && typeof value.omittedImages === "number" ? value.omittedImages : 0;
  return {
    ...value,
    [images]: blocks,
    imagePositions: value.imagePositions.slice(0, blocks.length),
    omittedImages: omitted + dropped,
  };
}
