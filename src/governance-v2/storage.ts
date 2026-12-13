import { mkdir, readFile, writeFile, rename, realpath } from "node:fs/promises";
import { gzipSync, gunzipSync } from "node:zlib";
import path from "node:path";
import { fingerprint, canonicalJson } from "./rules.js";
import { batchInputSchema, type BatchInput } from "./contracts.js";

export type StoredPayload = {
  ref: string;
  hash: string;
  bytes: number;
  gzip: Buffer;
};

export function encodeBatchPayload(input: BatchInput): StoredPayload {
  const hash = fingerprint(input);
  const gzip = gzipSync(canonicalJson(input));
  return {
    ref: `${hash}.json.gz`,
    hash,
    bytes: gzip.length,
    gzip,
  };
}

export function decodeBatchPayload(
  gzip: Buffer | Uint8Array,
  hash: string,
): BatchInput {
  const value = batchInputSchema.parse(
    JSON.parse(
      gunzipSync(gzip, {
        maxOutputLength: 64 * 1024 * 1024,
      }).toString("utf8"),
    ),
  );
  if (fingerprint(value) !== hash) throw new Error("Payload hash mismatch");
  return value;
}

export interface PayloadStore {
  put(input: BatchInput): Promise<{ ref: string; hash: string; bytes: number; gzip?: Buffer }>;
  get(ref: string, hash: string, payloadGzip?: Buffer | Uint8Array | null): Promise<BatchInput>;
}

/**
 * Pure DB-backed payload store: encodes gzip bytes in memory for storage in
 * governance."GovernanceBatch"."payloadGzip" without requiring a local payload directory.
 */
export class InlinePayloadStore implements PayloadStore {
  async put(input: BatchInput): Promise<StoredPayload> {
    return encodeBatchPayload(input);
  }
  async get(_ref: string, hash: string, payloadGzip?: Buffer | Uint8Array | null): Promise<BatchInput> {
    if (!payloadGzip || payloadGzip.byteLength === 0) {
      throw new Error(
        "Batch payloadGzip is missing and GOVERNANCE_PAYLOAD_DIR is not configured for legacy file fallback",
      );
    }
    return decodeBatchPayload(payloadGzip, hash);
  }
}

export class DirectoryPayloadStore implements PayloadStore {
  constructor(readonly directory: string) {
    if (!path.isAbsolute(directory))
      throw new Error("Payload directory must be absolute and persistent");
  }
  async put(input: BatchInput): Promise<StoredPayload> {
    // 文件名由内容 hash 决定，便于幂等复用并在读取时验证原始输入未被替换。
    const encoded = encodeBatchPayload(input);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const dest = path.join(this.directory, encoded.ref);
    const temp = `${dest}.${crypto.randomUUID()}.tmp`;
    await writeFile(temp, encoded.gzip, { mode: 0o600, flag: "wx" });
    await rename(temp, dest);
    return encoded;
  }
  async get(ref: string, hash: string, payloadGzip?: Buffer | Uint8Array | null): Promise<BatchInput> {
    // 优先读取数据库内联 payloadGzip；仅在历史批次 payloadGzip 为空时回退到磁盘文件。
    if (payloadGzip && payloadGzip.byteLength > 0) {
      return decodeBatchPayload(payloadGzip, hash);
    }
    // 先校验引用格式和真实路径，再解析 schema 和 hash，拒绝损坏或越界 payload。
    if (!/^[a-f0-9]{64}\.json\.gz$/.test(ref) || ref !== `${hash}.json.gz`)
      throw new Error("Invalid payload reference");
    const root = await realpath(this.directory),
      file = await realpath(path.join(root, ref));
    if (path.dirname(file) !== root)
      throw new Error("Payload escaped storage directory");
    return decodeBatchPayload(await readFile(file), hash);
  }
}
