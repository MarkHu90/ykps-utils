import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";

export class WeComCallbackError extends Error {
  constructor(
    message: string,
    readonly code:
      | "INVALID_SIGNATURE"
      | "INVALID_PAYLOAD"
      | "INVALID_CORP_ID",
  ) {
    super(message);
    this.name = "WeComCallbackError";
  }
}

export function createCallbackSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string,
): string {
  return createHash("sha1")
    .update([token, timestamp, nonce, encrypted].sort().join(""))
    .digest("hex");
}

export function verifyCallbackSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string,
  signature: string,
): boolean {
  const expected = Buffer.from(
    createCallbackSignature(token, timestamp, nonce, encrypted),
    "utf8",
  );
  const actual = Buffer.from(signature, "utf8");

  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function decryptCallbackPayload(
  encodingAesKey: string,
  encrypted: string,
  expectedCorpId: string,
): string {
  const normalizedKey = encodingAesKey.endsWith("=")
    ? encodingAesKey
    : `${encodingAesKey}=`;
  const key = Buffer.from(normalizedKey, "base64");
  if (key.length !== 32) {
    throw new WeComCallbackError(
      "Encoding AES key is invalid.",
      "INVALID_PAYLOAD",
    );
  }

  let decrypted: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16));
    decipher.setAutoPadding(false);
    decrypted = Buffer.concat([
      decipher.update(Buffer.from(encrypted, "base64")),
      decipher.final(),
    ]);
  } catch {
    throw new WeComCallbackError(
      "Callback payload could not be decrypted.",
      "INVALID_PAYLOAD",
    );
  }

  const padding = decrypted.at(-1);
  if (
    padding === undefined
    || padding < 1
    || padding > 32
    || padding > decrypted.length
  ) {
    throw new WeComCallbackError(
      "Callback payload has invalid padding.",
      "INVALID_PAYLOAD",
    );
  }
  for (let index = decrypted.length - padding; index < decrypted.length; index += 1) {
    if (decrypted[index] !== padding) {
      throw new WeComCallbackError(
        "Callback payload has invalid padding.",
        "INVALID_PAYLOAD",
      );
    }
  }

  const content = decrypted.subarray(0, decrypted.length - padding);
  if (content.length < 20) {
    throw new WeComCallbackError(
      "Callback payload is too short.",
      "INVALID_PAYLOAD",
    );
  }
  const messageLength = content.readUInt32BE(16);
  if (20 + messageLength > content.length) {
    throw new WeComCallbackError(
      "Callback payload length is invalid.",
      "INVALID_PAYLOAD",
    );
  }

  const message = content.subarray(20, 20 + messageLength).toString("utf8");
  const receiveId = content.subarray(20 + messageLength).toString("utf8");
  if (receiveId !== expectedCorpId) {
    throw new WeComCallbackError(
      "Callback CorpID does not match.",
      "INVALID_CORP_ID",
    );
  }

  return message;
}
