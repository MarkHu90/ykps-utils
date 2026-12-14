import { createCipheriv, createHash } from "node:crypto";

export const TEST_CORP_ID = "ww-test-corp";
export const TEST_CALLBACK_TOKEN = "callback-token";
export const TEST_ENCODING_AES_KEY = Buffer.alloc(32, 7)
  .toString("base64")
  .slice(0, 43);

export function signWeComCallback(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string,
): string {
  return createHash("sha1")
    .update([token, timestamp, nonce, encrypted].sort().join(""))
    .digest("hex");
}

export function encryptWeComMessage(
  message: string,
  receiveId: string = TEST_CORP_ID,
): string {
  const key = Buffer.from(`${TEST_ENCODING_AES_KEY}=`, "base64");
  const iv = key.subarray(0, 16);
  const messageBuffer = Buffer.from(message, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(messageBuffer.length, 0);
  const raw = Buffer.concat([
    Buffer.alloc(16, 1),
    length,
    messageBuffer,
    Buffer.from(receiveId, "utf8"),
  ]);
  const padding = 32 - (raw.length % 32);
  const padded = Buffer.concat([raw, Buffer.alloc(padding, padding)]);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}

export function buildEncryptedCallbackXml(message: string): {
  body: string;
  timestamp: string;
  nonce: string;
  signature: string;
} {
  const encrypted = encryptWeComMessage(message);
  const timestamp = "1700000000";
  const nonce = "nonce-1";
  return {
    body:
      `<xml><ToUserName>${TEST_CORP_ID}</ToUserName>` +
      `<Encrypt><![CDATA[${encrypted}]]></Encrypt>` +
      `<AgentID>1000002</AgentID></xml>`,
    timestamp,
    nonce,
    signature: signWeComCallback(
      TEST_CALLBACK_TOKEN,
      timestamp,
      nonce,
      encrypted,
    ),
  };
}

export function approvalEventXml(
  options: {
    spNo?: string;
    templateId?: string;
    status?: number;
  } = {},
): string {
  const spNo = options.spNo ?? "SP-1";
  const templateId = options.templateId ?? "TPL-1";
  const status = options.status ?? 2;
  return (
    "<xml><ToUserName>" + TEST_CORP_ID + "</ToUserName>" +
    "<FromUserName>sys</FromUserName>" +
    "<CreateTime>1700000000</CreateTime>" +
    "<MsgType>event</MsgType>" +
    "<Event>sys_approval_change</Event>" +
    "<ApprovalInfo>" +
    `<SpNo>${spNo}</SpNo>` +
    `<SpNoStr>${spNo}</SpNoStr>` +
    "<SpName>Grade change</SpName>" +
    `<SpStatus>${status}</SpStatus>` +
    `<TemplateId>${templateId}</TemplateId>` +
    "<ApplyTime>1700000000</ApplyTime>" +
    "<Applyer><UserId>teacher1</UserId></Applyer>" +
    "</ApprovalInfo></xml>"
  );
}
