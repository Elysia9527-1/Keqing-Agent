import { describe, expect, it } from "vitest";
import type { KeqingRunOptions } from "../orchestrator/keqing-agent";
import { enforceChannelAgentPolicy, resolveChannelAgentPolicy } from "./agent-policy";

describe("mobile channel agent policy", () => {
  it("routes off through ChatLoop without tools", () => {
    expect(resolveChannelAgentPolicy("off")).toEqual({
      executionMode: "chat",
      exposeTools: false,
      includeInteractiveTools: false,
      permissionMode: "normal",
    });
  });

  it("routes all through KeqingHarness without Ask or approval", () => {
    expect(resolveChannelAgentPolicy("all")).toEqual({
      executionMode: "work",
      exposeTools: true,
      includeInteractiveTools: false,
      permissionMode: "allow_all",
    });
  });

  it("disables tools for QQ group chats by default", () => {
    const policy = resolveChannelAgentPolicy("all", { channel: "qq", chatType: "group" });
    expect(policy).toEqual({
      executionMode: "chat",
      exposeTools: false,
      includeInteractiveTools: false,
      permissionMode: "normal",
    });

    const options = {
      tools: [{ id: "shell" }],
      toolSystemContent: "TOOL CATALOG",
      skillLayerContent: "SKILL CATALOG",
      capabilities: {
        mode: "chat",
        tools: [{ id: "shell" }],
        toolIds: new Set(["shell"]),
        skills: [],
        skillIds: new Set<string>(),
      },
    } as unknown as KeqingRunOptions;
    enforceChannelAgentPolicy(options, policy);
    expect(options.tools).toEqual([]);
    expect(options.toolSystemContent).toBe("");
    expect(options.skillLayerContent).toBe("");
    expect(options.capabilities?.tools).toEqual([]);
    expect(options.capabilities?.toolIds.size).toBe(0);
  });

  it("allows tools for qqbot group chats when explicitly enabled", () => {
    expect(
      resolveChannelAgentPolicy("all", {
        channel: "qqbot",
        chatType: "group",
        groupToolsEnabled: true,
      }),
    ).toEqual({
      executionMode: "work",
      exposeTools: true,
      includeInteractiveTools: false,
      permissionMode: "allow_all",
    });
  });
});
