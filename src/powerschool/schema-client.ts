import { PowerSchoolError, PowerSchoolService } from "./service.js";

export interface SchemaTableClient {
  queryRows(
    table: string,
    filter: string,
  ): Promise<Record<string, unknown>[]>;
  createRow(
    table: string,
    row: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  updateRow(
    table: string,
    id: string | number,
    row: Record<string, unknown>,
  ): Promise<void>;
}

export interface PowerSchoolSchemaClientOptions {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

const REQUEST_TIMEOUT_MS = 3_000;
const TOKEN_REFRESH_MARGIN_SECONDS = 300;

export class PowerSchoolSchemaClient implements SchemaTableClient {
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly powerSchool: PowerSchoolService;
  private token: { value: string; expiresAt: number } | undefined;
  private tokenPromise: Promise<string> | undefined;

  constructor(options: PowerSchoolSchemaClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.powerSchool = new PowerSchoolService(this.fetch);
  }

  async queryRows(
    table: string,
    filter: string,
  ): Promise<Record<string, unknown>[]> {
    const path = `/ws/schema/table/${encodeURIComponent(table)}`
      + `?q=${encodeURIComponent(filter)}`;
    const payload = await this.send(path, "GET", undefined, "strict");

    return normalizeRecordList(payload, table);
  }

  async createRow(
    table: string,
    row: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const payload = await this.send(
      `/ws/schema/table/${encodeURIComponent(table)}`,
      "POST",
      row,
    );

    return normalizeSingleRecord(payload, table);
  }

  async updateRow(
    table: string,
    id: string | number,
    row: Record<string, unknown>,
  ): Promise<void> {
    await this.send(
      `/ws/schema/table/${encodeURIComponent(table)}/${encodeURIComponent(String(id))}`,
      "PUT",
      row,
    );
  }

  private async send(
    path: string,
    method: "GET" | "POST" | "PUT",
    body?: Record<string, unknown>,
    bodyParsing: "strict" | "lenient" = "lenient",
  ): Promise<unknown> {
    const token = await this.getAccessToken();
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: "application/json",
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }

    let response: Response;
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new PowerSchoolError(
        "PowerSchool could not be reached.",
        "PROVIDER_ERROR",
      );
    }

    if (!response.ok) {
      throw new PowerSchoolError(
        `PowerSchool schema request failed with status ${response.status}.`,
        "PROVIDER_ERROR",
      );
    }
    if (response.status === 204) {
      return undefined;
    }
    // Writes may succeed with an empty or non-JSON 2xx body; queries still
    // require a JSON payload so a broken response cannot look like no rows.
    if (bodyParsing === "lenient") {
      return response.json().catch(() => undefined);
    }

    try {
      return await response.json();
    } catch {
      throw new PowerSchoolError(
        "PowerSchool returned an invalid schema response.",
        "PROVIDER_ERROR",
      );
    }
  }

  private async getAccessToken(): Promise<string> {
    const now = this.now();
    if (this.token !== undefined && this.token.expiresAt > now) {
      return this.token.value;
    }
    if (this.tokenPromise !== undefined) {
      return this.tokenPromise;
    }

    this.tokenPromise = this.requestAccessToken().finally(() => {
      this.tokenPromise = undefined;
    });
    return this.tokenPromise;
  }

  private async requestAccessToken(): Promise<string> {
    const result = await this.powerSchool.getAccessToken({
      baseUrl: this.baseUrl,
      clientId: this.clientId,
      clientSecret: this.clientSecret,
    });
    const ttlSeconds = Math.max(
      result.expiresIn - TOKEN_REFRESH_MARGIN_SECONDS,
      60,
    );
    this.token = {
      value: result.accessToken,
      expiresAt: this.now() + ttlSeconds * 1000,
    };

    return result.accessToken;
  }
}

function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PowerSchoolError(
      "baseUrl must be a valid HTTP or HTTPS URL.",
      "INVALID_REQUEST",
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new PowerSchoolError(
      "baseUrl must be a valid HTTP or HTTPS URL.",
      "INVALID_REQUEST",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new PowerSchoolError(
      "baseUrl must not contain credentials.",
      "INVALID_REQUEST",
    );
  }

  return url.origin;
}

function normalizeRecordList(
  payload: unknown,
  table: string,
): Record<string, unknown>[] {
  if (!isRecord(payload) || !Array.isArray(payload.record)) {
    throw new PowerSchoolError(
      "PowerSchool returned an invalid schema response.",
      "PROVIDER_ERROR",
    );
  }

  return payload.record
    .filter(isRecord)
    .map((item) => squashRecord(item, table));
}

function normalizeSingleRecord(
  payload: unknown,
  table: string,
): Record<string, unknown> {
  if (!isRecord(payload)) {
    return {};
  }
  if (Array.isArray(payload.record) && payload.record.length === 1) {
    const first = payload.record[0];
    if (isRecord(first)) {
      return squashRecord(first, table);
    }
  }

  return squashRecord(payload, table);
}

function squashRecord(
  item: Record<string, unknown>,
  table: string,
): Record<string, unknown> {
  if (isRecord(item.tables) && isRecord(item.tables[table])) {
    return {
      ...(item.id === undefined ? {} : { id: item.id }),
      ...item.tables[table],
    };
  }

  return item;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
