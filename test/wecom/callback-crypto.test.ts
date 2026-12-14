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

  it("rejects a mismatched CorpID", () => {
    const encrypted = encryptWeComMessage("<xml>ok</xml>", "other-corp");

    expect(() => decryptCallbackPayload(
      TEST_ENCODING_AES_KEY,
      encrypted,
      TEST_CORP_ID,
    )).toThrowError(WeComCallbackError);
  });

  it("rejects an invalid encoding AES key", () => {
    expect(() => decryptCallbackPayload(
      "too-short",
      encryptWeComMessage("<xml>ok</xml>"),
      TEST_CORP_ID,
    )).toThrowError(WeComCallbackError);
  });
});
