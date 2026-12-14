import { describe, expect, it } from "vitest";

import {
  WeComCallbackError,
  decryptCallbackPayload,
  verifyCallbackSignature,
} from "../../src/wecom/callback-crypto.js";
import {
  TEST_CALLBACK_TOKEN,
  TEST_CORP_ID,
  TEST_ENCODING_AES_KEY,
  encryptWeComMessage,
  signWeComCallback,
} from "./fixtures.js";

function captureError(operation: () => unknown): WeComCallbackError {
  try {
    operation();
  } catch (error) {
    expect(error).toBeInstanceOf(WeComCallbackError);
    return error as WeComCallbackError;
  }

  throw new Error("Expected the operation to throw.");
}

describe("WeCom callback crypto", () => {
  it("verifies a valid signature and rejects tampering", () => {
    const encrypted = encryptWeComMessage("<xml>ok</xml>");
    const signature = signWeComCallback(
      TEST_CALLBACK_TOKEN,
      "1700000000",
      "nonce-1",
      encrypted,
    );

    expect(verifyCallbackSignature(
      TEST_CALLBACK_TOKEN,
      "1700000000",
      "nonce-1",
      encrypted,
      signature,
    )).toBe(true);
    expect(verifyCallbackSignature(
      "wrong-token",
      "1700000000",
      "nonce-1",
      encrypted,
      signature,
    )).toBe(false);
  });

  it("decrypts a payload and returns the message", () => {
    const encrypted = encryptWeComMessage("<xml>ok</xml>");

    expect(decryptCallbackPayload(
      TEST_ENCODING_AES_KEY,
      encrypted,
      TEST_CORP_ID,
    )).toBe("<xml>ok</xml>");
  });

  it("rejects a tampered encrypted payload", () => {
    const encrypted = encryptWeComMessage("<xml>ok</xml>");
    const tampered = encrypted.slice(0, -4);

    expect(captureError(() => decryptCallbackPayload(
      TEST_ENCODING_AES_KEY,
      tampered,
      TEST_CORP_ID,
    )).code).toBe("INVALID_PAYLOAD");
  });

  it("rejects a mismatched CorpID", () => {
    const encrypted = encryptWeComMessage("<xml>ok</xml>", "other-corp");

    expect(captureError(() => decryptCallbackPayload(
      TEST_ENCODING_AES_KEY,
      encrypted,
      TEST_CORP_ID,
    )).code).toBe("INVALID_CORP_ID");
  });

  it("rejects an invalid encoding AES key", () => {
    expect(captureError(() => decryptCallbackPayload(
      "too-short",
      encryptWeComMessage("<xml>ok</xml>"),
      TEST_CORP_ID,
    )).code).toBe("INVALID_PAYLOAD");
  });
});
