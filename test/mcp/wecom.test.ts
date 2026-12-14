import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";

import { createYkpsMcpServer } from "../../src/mcp/server.js";
import {
  TranslationService,
  type TranslationProvider,
} from "../../src/translation/service.js";
import type { WeComApprovalHandler } from "../../src/wecom/service.js";

const provider: TranslationProvider = {
  name: "test-provider",
  detectLanguages: async (texts) => texts.map(() => "en"),
  translate: async (request) =>
    request.texts.map((text) => ({ text: `translated:${text}` })),
};

describe("WeCom approval MCP tool", () => {
  it("lists and calls sync_wecom_approval", async () => {
    const service: WeComApprovalHandler = {
      verifyUrl: async () => "",
      handleCallback: async () => undefined,
      syncApproval: async (spNo) => ({
        spNo,
        templateId: "TPL-1",
        status: 2,
        logAction: "inserted",
        pendingAction: "inserted",
      }),
    };
    const server = createYkpsMcpServer(
      new TranslationService(provider),
      undefined,
      undefined,
      service,
    );
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("sync_wecom_approval");

      const result = await client.callTool({
        name: "sync_wecom_approval",
        arguments: { spNo: "SP-1" },
      });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({
        spNo: "SP-1",
        templateId: "TPL-1",
        status: 2,
        logAction: "inserted",
        pendingAction: "inserted",
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
