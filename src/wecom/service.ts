import { XMLParser } from "fast-xml-parser";

import type { SchemaTableClient } from "../powerschool/schema-client.js";
import { PowerSchoolError } from "../powerschool/service.js";
import {
  WeComCallbackError,
  decryptCallbackPayload,
  verifyCallbackSignature,
} from "./callback-crypto.js";
import type { WeComApprovalDetailClient } from "./client.js";
import { WeComError } from "./client.js";
import type {
  ApprovalMappingConfig,
  CallbackEventQuery,
  CallbackVerificationQuery,
} from "./contracts.js";
import {
  buildApprovalMeta,
  buildRow,
  flattenApprovalControls,
  numberValue,
  stringValue,
} from "./mapping.js";

export interface WeComCallbackCredentials {
  token: string;
  encodingAesKey: string;
  corpId: string;
}

export interface ApprovalSyncResult {
  spNo: string;
  templateId: string;
  status: number;
  logAction: "inserted" | "updated";
  pendingAction: "inserted" | "skipped" | "not-approved";
}

export interface WeComApprovalHandler {
  verifyUrl(query: CallbackVerificationQuery): Promise<string>;
  handleCallback(query: CallbackEventQuery, body: string): Promise<void>;
  syncApproval(spNo: string): Promise<ApprovalSyncResult>;
}

export interface WeComApprovalServiceOptions {
  client: WeComApprovalDetailClient;
  schema: SchemaTableClient;
  mapping: ApprovalMappingConfig;
  callback: WeComCallbackCredentials;
}

interface ParsedApprovalEvent {
  spNo: string;
  templateId: string;
  info: Record<string, unknown>;
}

const xmlParser = new XMLParser({
  ignoreAttributes: true,
  trimValues: true,
});
const CALLBACK_DEADLINE_MS = 4_500;

export class WeComApprovalService implements WeComApprovalHandler {
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(private readonly options: WeComApprovalServiceOptions) {}

  async verifyUrl(query: CallbackVerificationQuery): Promise<string> {
    if (!verifyCallbackSignature(
      this.options.callback.token,
      query.timestamp,
      query.nonce,
      query.echostr,
      query.msg_signature,
    )) {
      throw new WeComCallbackError(
        "Invalid callback signature.",
        "INVALID_SIGNATURE",
      );
    }

    return decryptCallbackPayload(
      this.options.callback.encodingAesKey,
      query.echostr,
      this.options.callback.corpId,
    );
  }

  async handleCallback(
    query: CallbackEventQuery,
    body: string,
  ): Promise<void> {
    const encrypted = extractEncryptedCallback(body);
    if (!verifyCallbackSignature(
      this.options.callback.token,
      query.timestamp,
      query.nonce,
      encrypted,
      query.msg_signature,
    )) {
      throw new WeComCallbackError(
        "Invalid callback signature.",
        "INVALID_SIGNATURE",
      );
    }

    const plaintext = decryptCallbackPayload(
      this.options.callback.encodingAesKey,
      encrypted,
      this.options.callback.corpId,
    );
    const event = parseApprovalEvent(plaintext);
    if (event === undefined) {
      return;
    }
    if (event.templateId !== this.options.mapping.templateId) {
      return;
    }

    await withDeadline(
      this.process(event.spNo, event.info),
      CALLBACK_DEADLINE_MS,
    );
  }

  async syncApproval(spNo: string): Promise<ApprovalSyncResult> {
    return this.withLock(spNo, () => this.processUnlocked(spNo, {}));
  }

  private async process(
    spNo: string,
    callbackInfo: Record<string, unknown>,
  ): Promise<ApprovalSyncResult> {
    return this.withLock(spNo, () => this.processUnlocked(spNo, callbackInfo));
  }

  private async processUnlocked(
    spNo: string,
    callbackInfo: Record<string, unknown>,
  ): Promise<ApprovalSyncResult> {
    if (!/^[A-Za-z0-9_-]+$/.test(spNo)) {
      throw new WeComError("Invalid approval number.", "INVALID_REQUEST");
    }

    const detail = await this.options.client.getApprovalDetail(spNo);
    const templateId = stringValue(detail.template_id);
    if (templateId !== this.options.mapping.templateId) {
      throw new WeComError(
        "Approval does not use the configured template.",
        "INVALID_REQUEST",
      );
    }

    const detailSpNo = stringValue(detail.sp_no);
    if (detailSpNo !== undefined && detailSpNo !== spNo) {
      throw new WeComError(
        "Approval detail does not match the requested approval number.",
        "PROVIDER_ERROR",
      );
    }

    const meta = buildApprovalMeta(detail, callbackInfo);
    // The idempotency column must always equal the requested sp_no, even when
    // the detail response omits sp_no, so later sp_no==<spNo> queries match.
    meta.spNo = spNo;
    const status = numberValue(meta.spStatus);
    if (status === undefined) {
      throw new WeComError(
        "Approval detail is missing sp_status.",
        "PROVIDER_ERROR",
      );
    }

    const controls = flattenApprovalControls(detail);
    const logRow = buildRow(
      this.options.mapping.logFields,
      controls,
      meta,
    );
    const logAction = await this.writeLog(spNo, logRow);

    if (status !== this.options.mapping.approvedStatus) {
      return {
        spNo,
        templateId: this.options.mapping.templateId,
        status,
        logAction,
        pendingAction: "not-approved",
      };
    }

    const pendingAction = await this.writePending(spNo, controls, meta);

    return {
      spNo,
      templateId: this.options.mapping.templateId,
      status,
      logAction,
      pendingAction,
    };
  }

  private async writeLog(
    spNo: string,
    row: Record<string, unknown>,
  ): Promise<"inserted" | "updated"> {
    const table = this.options.mapping.tables.log;
    const existing = await this.options.schema.queryRows(
      table,
      `sp_no==${spNo}`,
    );
    if (existing.length === 0) {
      await this.options.schema.createRow(table, row);
      return "inserted";
    }

    const id = existing[0]?.id;
    if (typeof id !== "string" && typeof id !== "number") {
      throw new PowerSchoolError(
        "PowerSchool log row is missing an id.",
        "PROVIDER_ERROR",
      );
    }
    await this.options.schema.updateRow(table, id, row);
    return "updated";
  }

  private async writePending(
    spNo: string,
    controls: Map<string, unknown>,
    meta: Record<string, unknown>,
  ): Promise<"inserted" | "skipped"> {
    const table = this.options.mapping.tables.pending;
    const existing = await this.options.schema.queryRows(
      table,
      `sp_no==${spNo}`,
    );
    if (existing.length > 0) {
      return "skipped";
    }

    await this.options.schema.createRow(
      table,
      buildRow(this.options.mapping.pendingFields, controls, meta),
    );
    return "inserted";
  }

  private withLock<T>(
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.inFlight.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    this.inFlight.set(key, current);

    return current.finally(() => {
      if (this.inFlight.get(key) === current) {
        this.inFlight.delete(key);
      }
    });
  }
}

function extractEncryptedCallback(body: string): string {
  let parsed: unknown;
  try {
    parsed = xmlParser.parse(body);
  } catch {
    throw new WeComCallbackError(
      "Callback payload could not be parsed.",
      "INVALID_PAYLOAD",
    );
  }
  const root = isRecord(parsed) ? parsed.xml : undefined;
  const encrypted = isRecord(root) ? root.Encrypt : undefined;
  if (typeof encrypted !== "string" || encrypted.length === 0) {
    throw new WeComCallbackError(
      "Callback body is missing Encrypt.",
      "INVALID_PAYLOAD",
    );
  }

  return encrypted;
}

function parseApprovalEvent(xml: string): ParsedApprovalEvent | undefined {
  let parsed: unknown;
  try {
    parsed = xmlParser.parse(xml);
  } catch {
    throw new WeComCallbackError(
      "Callback payload could not be parsed.",
      "INVALID_PAYLOAD",
    );
  }
  const root = isRecord(parsed) ? parsed.xml : undefined;
  if (!isRecord(root)) {
    throw new WeComCallbackError(
      "Callback payload is missing the xml root.",
      "INVALID_PAYLOAD",
    );
  }
  if (root.MsgType !== "event" || root.Event !== "sys_approval_change") {
    return undefined;
  }
  const info = isRecord(root.ApprovalInfo) ? root.ApprovalInfo : undefined;
  if (info === undefined) {
    throw new WeComCallbackError(
      "Approval event is missing ApprovalInfo.",
      "INVALID_PAYLOAD",
    );
  }
  const spNo = stringValue(info.SpNoStr) ?? stringValue(info.SpNo);
  const templateId = stringValue(info.TemplateId);
  if (spNo === undefined || templateId === undefined) {
    throw new WeComCallbackError(
      "Approval event is missing identifiers.",
      "INVALID_PAYLOAD",
    );
  }

  return { spNo, templateId, info };
}

function withDeadline<T>(
  operation: Promise<T>,
  milliseconds: number,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new WeComError(
        "WeCom callback processing timed out.",
        "CALLBACK_TIMEOUT",
      ));
    }, milliseconds);

    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
