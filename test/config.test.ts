import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ConfigurationError,
  loadAliyunSmtpOptions,
  loadAzureTranslatorOptions,
  loadEmailTemplateDefinitions,
  loadHttpConfig,
  loadNotificationConfig,
  loadPowerSchoolCredentials,
  loadWeComApprovalConfig,
} from "../src/config.js";

describe("configuration", () => {
  const temporaryDirectories: string[] = [];

  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("loads Azure and HTTP settings with secure defaults", () => {
    const environment = {
      AZURE_TRANSLATOR_KEY: "azure-secret",
      AZURE_TRANSLATOR_REGION: "eastasia",
      AZURE_TRANSLATOR_CATEGORY: "custom-category",
      SERVICE_API_KEYS: "first-client-key-value, second-client-key-value",
    };

    expect(loadAzureTranslatorOptions(environment)).toEqual({
      endpoint: "https://api.cognitive.microsofttranslator.com",
      key: "azure-secret",
      region: "eastasia",
      category: "custom-category",
    });
    expect(loadHttpConfig(environment)).toEqual({
      host: "127.0.0.1",
      port: 3030,
      apiKeys: ["first-client-key-value", "second-client-key-value"],
      allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
    });
    expect(
      loadAliyunSmtpOptions({
        SMTP_USERNAME: "smtp-user",
        SMTP_PASSWORD: "smtp-password",
      }),
    ).toEqual({
      host: "smtpdm.aliyun.com",
      port: 25,
      secure: false,
      username: "smtp-user",
      password: "smtp-password",
    });
  });

  it("does not require HTTP credentials for stdio MCP configuration", () => {
    expect(loadAzureTranslatorOptions({ AZURE_TRANSLATOR_KEY: "azure-secret" })).toMatchObject({
      key: "azure-secret",
    });
  });

  it("normalizes ALLOWED_ORIGINS entries to bare hostnames", () => {
    const environment = {
      SERVICE_API_KEYS: "first-client-key-value",
      ALLOWED_ORIGINS: "https://ps.ykpaoschool.cn, localhost:3000, ykpaoschool.cn",
    };

    expect(loadHttpConfig(environment).allowedOrigins).toEqual([
      "ps.ykpaoschool.cn",
      "localhost",
      "ykpaoschool.cn",
    ]);
  });

  it("leaves SMTP email disabled when credentials are omitted", () => {
    expect(loadAliyunSmtpOptions({})).toBeUndefined();
  });

  it("loads email templates from a JSON catalog", () => {
    const directory = mkdtempSync(join(tmpdir(), "ykps-email-templates-"));
    temporaryDirectories.push(directory);
    const filePath = join(directory, "templates.json");
    writeFileSync(filePath, JSON.stringify([{
      id: "welcome",
      defaultLocale: "en",
      locales: {
        en: { subject: "Welcome", html: "<p>Welcome</p>", text: "Welcome" },
      },
    }]));

    expect(loadEmailTemplateDefinitions({ EMAIL_TEMPLATES_FILE: filePath }))
      .toEqual([expect.objectContaining({ id: "welcome", defaultLocale: "en" })]);
    expect(loadEmailTemplateDefinitions({})).toBeUndefined();
  });

  it("rejects malformed email template files", () => {
    const directory = mkdtempSync(join(tmpdir(), "ykps-email-templates-"));
    temporaryDirectories.push(directory);
    const filePath = join(directory, "templates.json");
    writeFileSync(filePath, JSON.stringify([{ id: "welcome" }]));

    expect(() => loadEmailTemplateDefinitions({ EMAIL_TEMPLATES_FILE: filePath }))
      .toThrow("EMAIL_TEMPLATES_FILE is invalid");
  });

  it("loads notification channels and event routes from JSON", () => {
    const directory = mkdtempSync(join(tmpdir(), "ykps-notifications-"));
    temporaryDirectories.push(directory);
    const filePath = join(directory, "notifications.json");
    writeFileSync(filePath, JSON.stringify({
      channels: [{
        id: "operations",
        type: "slack",
        url: "https://hooks.slack.com/services/test",
      }],
      routes: [{ eventTypes: ["deployment.failed"], channelIds: ["operations"] }],
      defaultTimeoutMs: 3000,
    }));

    expect(loadNotificationConfig({ NOTIFICATION_CONFIG_FILE: filePath }))
      .toMatchObject({
        channels: [{ id: "operations", type: "slack" }],
        routes: [{ eventTypes: ["deployment.failed"], channelIds: ["operations"] }],
        defaultTimeoutMs: 3000,
      });
    expect(loadNotificationConfig({})).toBeUndefined();
  });

  it("rejects unknown notification route channels", () => {
    const directory = mkdtempSync(join(tmpdir(), "ykps-notifications-"));
    temporaryDirectories.push(directory);
    const filePath = join(directory, "notifications.json");
    writeFileSync(filePath, JSON.stringify({
      channels: [{
        id: "operations",
        type: "teams",
        url: "https://example.com/teams-hook",
      }],
      routes: [{ eventTypes: ["*"], channelIds: ["missing"] }],
    }));

    expect(() => loadNotificationConfig({ NOTIFICATION_CONFIG_FILE: filePath }))
      .toThrow("Unknown channel ID: missing");
  });

  it("loads WeCom approval and PowerSchool credentials from the environment", () => {
    const directory = mkdtempSync(join(tmpdir(), "ykps-wecom-"));
    temporaryDirectories.push(directory);
    const mappingPath = join(directory, "wecom-approval.json");
    writeFileSync(mappingPath, JSON.stringify({
      templateId: "TPL-1",
      approvedStatus: 2,
      tables: { log: "u_log", pending: "u_pending" },
      logFields: {
        sp_no: { meta: "spNo" },
        status: { meta: "spStatus" },
      },
      pendingFields: {
        sp_no: { meta: "spNo" },
        studentid: { control: "student_id" },
        status: { value: "pending" },
      },
    }));

    expect(loadWeComApprovalConfig({
      WECOM_CORP_ID: "corp",
      WECOM_CORP_SECRET: "secret",
      WECOM_CALLBACK_TOKEN: "token",
      WECOM_CALLBACK_ENCODING_AES_KEY:
        Buffer.alloc(32, 7).toString("base64").slice(0, 43),
      WECOM_APPROVAL_CONFIG_FILE: mappingPath,
    })).toMatchObject({
      corpId: "corp",
      corpSecret: "secret",
      callbackToken: "token",
      apiBaseUrl: "https://qyapi.weixin.qq.com",
      mapping: {
        templateId: "TPL-1",
        tables: { log: "u_log", pending: "u_pending" },
      },
    });

    expect(loadPowerSchoolCredentials({
      POWERSCHOOL_BASE_URL: "https://school.example.com/admin/home.html",
      POWERSCHOOL_CLIENT_ID: "client-id",
      POWERSCHOOL_CLIENT_SECRET: "client-secret",
    })).toEqual({
      baseUrl: "https://school.example.com",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
  });

  it("returns undefined when WeCom or PowerSchool settings are absent", () => {
    expect(loadWeComApprovalConfig({})).toBeUndefined();
    expect(loadPowerSchoolCredentials({})).toBeUndefined();
  });

  it("rejects partial WeCom settings", () => {
    expect(() => loadWeComApprovalConfig({
      WECOM_CORP_ID: "corp",
      WECOM_CORP_SECRET: "secret",
    })).toThrowError("must be provided together");
  });

  it("rejects an invalid WeCom encoding AES key", () => {
    const directory = mkdtempSync(join(tmpdir(), "ykps-wecom-"));
    temporaryDirectories.push(directory);
    const mappingPath = join(directory, "wecom-approval.json");
    writeFileSync(mappingPath, JSON.stringify({
      templateId: "TPL-1",
      tables: { log: "u_log", pending: "u_pending" },
      logFields: { sp_no: { meta: "spNo" } },
      pendingFields: { sp_no: { meta: "spNo" } },
    }));

    expect(() => loadWeComApprovalConfig({
      WECOM_CORP_ID: "corp",
      WECOM_CORP_SECRET: "secret",
      WECOM_CALLBACK_TOKEN: "token",
      WECOM_CALLBACK_ENCODING_AES_KEY: "short",
      WECOM_APPROVAL_CONFIG_FILE: mappingPath,
    })).toThrowError("43 characters");
  });

  it("rejects a WeCom encoding AES key that does not decode to 32 bytes", () => {
    const directory = mkdtempSync(join(tmpdir(), "ykps-wecom-"));
    temporaryDirectories.push(directory);
    const mappingPath = join(directory, "wecom-approval.json");
    writeFileSync(mappingPath, JSON.stringify({
      templateId: "TPL-1",
      tables: { log: "u_log", pending: "u_pending" },
      logFields: { sp_no: { meta: "spNo" } },
      pendingFields: { sp_no: { meta: "spNo" } },
    }));

    expect(() => loadWeComApprovalConfig({
      WECOM_CORP_ID: "corp",
      WECOM_CORP_SECRET: "secret",
      WECOM_CALLBACK_TOKEN: "token",
      WECOM_CALLBACK_ENCODING_AES_KEY: "!".repeat(43),
      WECOM_APPROVAL_CONFIG_FILE: mappingPath,
    })).toThrowError("32-byte");
  });

  it("rejects a WeCom API base URL containing credentials", () => {
    const directory = mkdtempSync(join(tmpdir(), "ykps-wecom-"));
    temporaryDirectories.push(directory);
    const mappingPath = join(directory, "wecom-approval.json");
    writeFileSync(mappingPath, JSON.stringify({
      templateId: "TPL-1",
      tables: { log: "u_log", pending: "u_pending" },
      logFields: { sp_no: { meta: "spNo" } },
      pendingFields: { sp_no: { meta: "spNo" } },
    }));

    expect(() => loadWeComApprovalConfig({
      WECOM_CORP_ID: "corp",
      WECOM_CORP_SECRET: "secret",
      WECOM_CALLBACK_TOKEN: "token",
      WECOM_CALLBACK_ENCODING_AES_KEY:
        Buffer.alloc(32, 7).toString("base64").slice(0, 43),
      WECOM_API_BASE_URL: "https://user:pass@qyapi.weixin.qq.com",
      WECOM_APPROVAL_CONFIG_FILE: mappingPath,
    })).toThrowError("must not contain credentials");
  });

  it("requires sp_no in both approval mappings", () => {
    const directory = mkdtempSync(join(tmpdir(), "ykps-wecom-"));
    temporaryDirectories.push(directory);
    const mappingPath = join(directory, "wecom-approval.json");
    writeFileSync(mappingPath, JSON.stringify({
      templateId: "TPL-1",
      tables: { log: "u_log", pending: "u_pending" },
      logFields: { status: { meta: "spStatus" } },
      pendingFields: { sp_no: { meta: "spNo" } },
    }));

    expect(() => loadWeComApprovalConfig({
      WECOM_CORP_ID: "corp",
      WECOM_CORP_SECRET: "secret",
      WECOM_CALLBACK_TOKEN: "token",
      WECOM_CALLBACK_ENCODING_AES_KEY:
        Buffer.alloc(32, 7).toString("base64").slice(0, 43),
      WECOM_APPROVAL_CONFIG_FILE: mappingPath,
    })).toThrowError("sp_no");
  });

  it.each([
    [() => loadAzureTranslatorOptions({}), "AZURE_TRANSLATOR_KEY is required"],
    [() => loadHttpConfig({}), "SERVICE_API_KEYS is required"],
    [
      () => loadAliyunSmtpOptions({ SMTP_USERNAME: "smtp-user" }),
      "SMTP_USERNAME and SMTP_PASSWORD must be provided together",
    ],
    [
      () =>
        loadHttpConfig({
          SERVICE_API_KEYS: "short",
        }),
      "at least 16 characters",
    ],
  ])("rejects unsafe or incomplete settings", (load, expectedMessage) => {
    expect(load).toThrowError(ConfigurationError);
    expect(load).toThrowError(expectedMessage);
  });
});