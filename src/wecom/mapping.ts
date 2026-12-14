import type {
  WeComApprovalControl,
  WeComApprovalDetail,
} from "./client.js";
import type { FieldSource } from "./contracts.js";

export function flattenApprovalControls(
  detail: WeComApprovalDetail,
): Map<string, unknown> {
  const controls = new Map<string, unknown>();
  for (const item of detail.apply_data?.contents ?? []) {
    if (typeof item.id !== "string" || item.id.length === 0) {
      continue;
    }
    const value = flattenControlValue(item);
    if (value !== undefined) {
      controls.set(item.id, value);
    }
  }

  return controls;
}

export function buildApprovalMeta(
  detail: WeComApprovalDetail,
  callbackInfo: Record<string, unknown> = {},
): Record<string, unknown> {
  const applyer = isRecord(detail.applyer) ? detail.applyer : undefined;
  return {
    spNo:
      stringValue(detail.sp_no)
      ?? stringValue(callbackInfo.SpNoStr)
      ?? stringValue(callbackInfo.SpNo),
    templateId:
      stringValue(detail.template_id) ?? stringValue(callbackInfo.TemplateId),
    spName: stringValue(detail.sp_name) ?? stringValue(callbackInfo.SpName),
    spStatus:
      numberValue(detail.sp_status) ?? numberValue(callbackInfo.SpStatus),
    applyTime: numberValue(detail.apply_time),
    finishTime: findFinishTime(detail),
    applyer,
    $raw: JSON.stringify(detail),
  };
}

export function buildRow(
  fields: Record<string, FieldSource>,
  controls: Map<string, unknown>,
  meta: Record<string, unknown>,
): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [column, source] of Object.entries(fields)) {
    const value = resolveSource(source, controls, meta);
    if (value !== undefined) {
      row[column] = value;
    }
  }

  return row;
}

export function stringValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  return undefined;
}

export function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return value;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }

  return undefined;
}

function flattenControlValue(control: WeComApprovalControl): unknown {
  const value = control.value;
  if (value === null || value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    return value;
  }

  switch (control.control) {
    case "Text":
      return stringValue(value.text);
    case "Number":
      return stringValue(value.new_number);
    case "Money":
      return stringValue(value.new_money);
    case "Date":
      return stringValue(value.new_date);
    case "Selector":
      return stringValue(value.selected_number)
        ?? stringValue(value.selected_name);
    default:
      return JSON.stringify(value);
  }
}

function resolveSource(
  source: FieldSource,
  controls: Map<string, unknown>,
  meta: Record<string, unknown>,
): unknown {
  if ("control" in source) {
    return controls.get(source.control);
  }
  if ("meta" in source) {
    return readMeta(meta, source.meta);
  }

  return source.value;
}

function readMeta(meta: Record<string, unknown>, path: string): unknown {
  let current: unknown = meta;
  for (const segment of path.split(".")) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[segment];
  }

  return current;
}

function findFinishTime(detail: WeComApprovalDetail): number | undefined {
  const records = detail.sp_record;
  if (!Array.isArray(records)) {
    return undefined;
  }
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (!isRecord(record)) {
      continue;
    }
    const value = numberValue(record.approve_time) ?? numberValue(record.spe_time);
    if (value !== undefined) {
      return value;
    }
  }

  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
