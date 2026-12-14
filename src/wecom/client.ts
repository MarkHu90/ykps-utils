export interface WeComApprovalControl {
  control: string;
  id: string;
  title?: string;
  value?: unknown;
}

export interface WeComApprovalDetail {
  sp_no?: string;
  sp_name?: string;
  sp_status?: number;
  template_id?: string;
  apply_time?: number;
  applyer?: { userid?: string; [key: string]: unknown };
  apply_data?: { contents?: WeComApprovalControl[] };
  sp_record?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface WeComApprovalDetailClient {
  getApprovalDetail(spNo: string): Promise<WeComApprovalDetail>;
}

export class WeComError extends Error {
  constructor(
    message: string,
    readonly code:
      | "INVALID_REQUEST"
      | "PROVIDER_ERROR"
      | "PROVIDER_NOT_CONFIGURED"
      | "CALLBACK_TIMEOUT",
  ) {
    super(message);
    this.name = "WeComError";
  }
}

export interface WeComClientOptions {
  corpId: string;
  corpSecret: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

const DEFAULT_BASE_URL = "https://qyapi.weixin.qq.com";
const REQUEST_TIMEOUT_MS = 3_000;
const TOKEN_REFRESH_MARGIN_SECONDS = 300;

export class WeComClient implements WeComApprovalDetailClient {
  private readonly corpId: string;
  private readonly corpSecret: string;
  private readonly baseUrl: string;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private token: { value: string; expiresAt: number } | undefined;
  private tokenPromise: Promise<string> | undefined;

  constructor(options: WeComClientOptions) {
    this.corpId = options.corpId;
    this.corpSecret = options.corpSecret;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  async getApprovalDetail(spNo: string): Promise<WeComApprovalDetail> {
    const token = await this.getAccessToken();
    const url = new URL("/cgi-bin/oa/getapprovaldetail", this.baseUrl);
    url.searchParams.set("access_token", token);

    let response: Response;
    try {
      response = await this.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sp_no: spNo }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new WeComError("WeCom could not be reached.", "PROVIDER_ERROR");
    }

    if (!response.ok) {
      throw new WeComError(
        `WeCom rejected the approval request with status ${response.status}.`,
        "PROVIDER_ERROR",
      );
    }

    const payload: unknown = await response.json().catch(() => undefined);
    if (!isRecord(payload) || payload.errcode !== 0) {
      throw new WeComError(
        "WeCom returned an invalid approval response.",
        "PROVIDER_ERROR",
      );
    }
    if (!isRecord(payload.info)) {
      throw new WeComError(
        "WeCom returned an invalid approval response.",
        "PROVIDER_ERROR",
      );
    }

    return payload.info as WeComApprovalDetail;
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
    const url = new URL("/cgi-bin/gettoken", this.baseUrl);
    url.searchParams.set("corpid", this.corpId);
    url.searchParams.set("corpsecret", this.corpSecret);

    let response: Response;
    try {
      response = await this.fetch(url, {
        method: "GET",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new WeComError("WeCom could not be reached.", "PROVIDER_ERROR");
    }

    if (!response.ok) {
      throw new WeComError(
        `WeCom rejected the token request with status ${response.status}.`,
        "PROVIDER_ERROR",
      );
    }

    const payload: unknown = await response.json().catch(() => undefined);
    if (
      !isRecord(payload)
      || payload.errcode !== 0
      || typeof payload.access_token !== "string"
      || payload.access_token.length === 0
      || typeof payload.expires_in !== "number"
      || !Number.isSafeInteger(payload.expires_in)
      || payload.expires_in <= 0
    ) {
      throw new WeComError(
        "WeCom returned an invalid token response.",
        "PROVIDER_ERROR",
      );
    }

    const ttlSeconds = Math.max(
      payload.expires_in - TOKEN_REFRESH_MARGIN_SECONDS,
      60,
    );
    this.token = {
      value: payload.access_token,
      expiresAt: this.now() + ttlSeconds * 1000,
    };
    return payload.access_token;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
