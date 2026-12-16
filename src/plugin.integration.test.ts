import { AsyncLocalStorage } from "node:async_hooks";
import { globSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { resetApiLogger, type OpenClawPluginApi } from "./api.js";
import { defaultStore } from "./session.js";
import { recentReactionEmojis } from "./message-reaction.js";

type DecisionModelTarget = { provider: string; model: string };
type ResolveDecisionModelSetting = (
  config: OpenClawPluginApi["config"],
  agentId?: string,
) => DecisionModelTarget | undefined;

async function loadDecisionModelResolver(): Promise<ResolveDecisionModelSetting> {
  // OpenClaw's runtime uses this chunk, which has no public SDK export.
  const dist = new URL("../node_modules/openclaw/dist/", import.meta.url);
  const [chunk] = globSync("decision-model-setting-*.mjs", { cwd: dist });
  if (!chunk)
    throw new Error("OpenClaw decision model resolver chunk is missing");
  const exports: Record<string, unknown> = await import(
    /* @vite-ignore */ new URL(chunk, dist).href
  );
  const resolver = Object.values(exports).find(
    (value) =>
      typeof value === "function" &&
      value.name === "resolveDecisionModelSetting",
  );
  if (!resolver) throw new Error("OpenClaw decision model resolver is missing");
  return resolver as ResolveDecisionModelSetting;
}

describe("plugin", () => {
  let mockApi: OpenClawPluginApi;

  afterEach(() => {
    defaultStore.sessions.clear();
    defaultStore.contexts.clear();
    const runtimeState = (
      globalThis as Record<
        symbol,
        { activeRegistrations?: number; hasRegistered?: boolean } | undefined
      >
    )[Symbol.for("discord-activity:activity-state:v1")];
    if (runtimeState) {
      runtimeState.activeRegistrations = 0;
      runtimeState.hasRegistered = false;
    }
    recentReactionEmojis().splice(0);
    resetApiLogger();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    mockApi = {
      on: vi.fn(),
      config: {
        channels: {
          discord: {
            token: "test-token",
          },
        },
      },
      pluginConfig: {},
      agent: {
        events: {
          registerAgentEventSubscription: vi.fn(),
        },
      },
    } as unknown as OpenClawPluginApi;
  });

  it("registers the default entry with the api passed to register", () => {
    expect(plugin.id).toBe("discord-activity");
    expect(typeof plugin.register).toBe("function");

    plugin.register(mockApi);

    expect(mockApi.on).toHaveBeenCalledTimes(11);
    expect(mockApi.on).toHaveBeenCalledWith(
      "gateway_stop",
      expect.any(Function),
    );
    expect(mockApi.on).toHaveBeenCalledWith(
      "message_received",
      expect.any(Function),
    );
    expect(mockApi.on).toHaveBeenCalledWith(
      "before_tool_call",
      expect.any(Function),
    );
    expect(mockApi.on).toHaveBeenCalledWith(
      "after_tool_call",
      expect.any(Function),
    );
    expect(mockApi.on).toHaveBeenCalledWith(
      "message_sending",
      expect.any(Function),
    );
    expect(mockApi.on).toHaveBeenCalledWith(
      "message_sending",
      expect.any(Function),
      { timeoutMs: 60_000 },
    );
    expect(mockApi.on).toHaveBeenCalledWith(
      "before_agent_reply",
      expect.any(Function),
      { eligibleTriggers: ["user"] },
    );
    expect(mockApi.on).toHaveBeenCalledWith("agent_end", expect.any(Function));
    expect(mockApi.on).toHaveBeenCalledWith(
      "before_compaction",
      expect.any(Function),
    );
    expect(mockApi.on).toHaveBeenCalledWith(
      "after_compaction",
      expect.any(Function),
    );
    expect(
      mockApi.agent.events.registerAgentEventSubscription,
    ).toHaveBeenCalledWith({
      id: "discord-activity:lifecycle",
      streams: ["lifecycle"],
      handle: expect.any(Function),
    });
    expect(
      mockApi.agent.events.registerAgentEventSubscription,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "discord-activity:skill-harness-pipeline",
        streams: ["plugin:skill-harness"],
        handle: expect.any(Function),
      }),
    );
    expect(
      mockApi.agent.events.registerAgentEventSubscription,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "discord-activity:hindsight-memory-pipeline",
        streams: ["plugin:hindsight-memory"],
        handle: expect.any(Function),
      }),
    );
  });

  it("recovers a queued user turn after a deleted card and a missed settlement", async () => {
    mockApi.pluginConfig = { messageReaction: { enabled: false } };
    const waitForRun = vi
      .fn()
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "timeout" })
      .mockResolvedValueOnce({
        status: "ok",
        yielded: true,
        livenessState: "paused",
      })
      .mockResolvedValueOnce({ status: "error", pendingError: true })
      .mockRejectedValueOnce(new Error("snapshot unavailable"))
      .mockResolvedValueOnce({ status: "ok", endedAt: Date.now() });
    mockApi.runtime = {
      subagent: { waitForRun },
    } as unknown as OpenClawPluginApi["runtime"];
    plugin.register(mockApi);
    const hook = (name: string) =>
      vi
        .mocked(mockApi.on)
        .mock.calls.filter(([registered]) => registered === name)
        .at(-1)![1] as (event: object, ctx: object) => Promise<unknown>;
    const sessionKey = "agent:main:discord:channel:123";
    const ctx = {
      sessionKey,
      runId: "old",
      channelId: "discord",
      trigger: "user",
    };
    const next = { ...ctx, runId: "next" };
    let posts = 0;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push(`${init.method} ${url.split("/").at(-1)}`);
        if (init.method === "PATCH")
          return Response.json({ code: 10008 }, { status: 404 });
        if (init.method === "DELETE")
          return new Response(null, { status: 204 });
        return Response.json({ id: `card-${++posts}` });
      }),
    );
    await hook("message_received")(
      { messageId: "user", metadata: { to: "channel:123" } },
      ctx,
    );
    const old = defaultStore.sessions.get("discord:channel:123")!;
    for (const toolCallId of ["a", "b", "c"]) {
      await hook("before_tool_call")(
        { toolCallId, toolName: "read", params: {} },
        { ...ctx, toolName: "read" },
      );
      await old.pendingOp;
    }
    expect(old.statusMessageId).toBeUndefined();
    expect(calls).toEqual([
      "POST messages",
      "PATCH card-1",
      "POST messages",
      "PATCH card-2",
    ]);
    for (let i = 0; i < 5; i++) {
      await hook("before_agent_reply")({ cleanedBody: "overlap" }, next);
      expect(defaultStore.sessions.get(old.contextKey)).toBe(old);
    }
    await hook("before_agent_reply")({ cleanedBody: "next turn" }, next);
    expect(waitForRun.mock.calls).toEqual(
      Array(6).fill([{ runId: "old", timeoutMs: 0 }]),
    );
    const replacement = defaultStore.sessions.get(old.contextKey)!;
    expect(replacement.generation).toBe(2);
    expect(replacement.supersededRunIds).toContain("old");
    await hook("before_tool_call")(
      { toolCallId: "late", toolName: "read", params: {} },
      { ...ctx, toolName: "read" },
    );
    await hook("before_tool_call")(
      { toolCallId: "new", toolName: "exec", params: {} },
      { ...next, toolName: "exec" },
    );
    await replacement.pendingOp;
    expect(replacement.toolHistory.map((tool) => tool.toolCallId)).toEqual([
      "new",
    ]);
    expect(replacement.statusMessageId).toBe("card-3");
    expect(calls.slice(4)).toEqual(["POST messages"]);
  });

  it("registers the reaction hook unconditionally and skips reactions when disabled", async () => {
    const evaluate = vi.fn();
    mockApi.config = {
      ...mockApi.config,
      agents: { defaults: { decisionModel: "typesafe/jev-latest" } },
    } as OpenClawPluginApi["config"];
    mockApi.pluginConfig = {
      messageReaction: { enabled: false },
    };
    mockApi.runtime = {
      agent: {
        session: { getSessionEntryAsync: vi.fn(async () => undefined) },
      },
      decisions: { evaluate },
    } as unknown as OpenClawPluginApi["runtime"];
    plugin.register(mockApi);

    expect(mockApi.on).toHaveBeenCalledTimes(11);
    const receivedHooks = (
      mockApi.on as ReturnType<typeof vi.fn>
    ).mock.calls.filter(([name]) => name === "message_received");
    expect(receivedHooks).toHaveLength(2);
    expect(mockApi.on).toHaveBeenCalledWith(
      "gateway_stop",
      expect.any(Function),
    );

    const reactionHook = receivedHooks[0]![1] as (
      event: unknown,
      context: unknown,
    ) => void;
    reactionHook(
      { messageId: "234567890123456789", content: "Hello!" },
      {
        channelId: "discord",
        conversationId: "channel:123456789012345678",
        sessionKey: "agent:main:discord:channel:123456789012345678",
      },
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it.each([
    [{}, "medium"],
    [{ skillLearnedNotice: {} }, "medium"],
    [{ skillLearnedNotice: { thinking: "off" } }, "off"],
    [{ skillLearnedNotice: { thinking: "high" } }, "high"],
  ])(
    "passes learned-notice thinking from config %j as reasoning %s",
    async (pluginConfig, expectedThinking) => {
      const complete = vi.fn(async () => ({
        text: "🔧 Updated `alpha` to check results.",
      }));
      mockApi.pluginConfig = pluginConfig;
      mockApi.runtime = {
        llm: { complete },
      } as unknown as OpenClawPluginApi["runtime"];
      plugin.register(mockApi);
      const learnedHook = (
        mockApi.on as ReturnType<typeof vi.fn>
      ).mock.calls.find(
        ([name, , options]) =>
          name === "message_sending" && options?.timeoutMs === 60_000,
      )?.[1];
      expect(learnedHook).toBeTypeOf("function");

      await learnedHook(
        {
          to: "channel:123",
          content:
            '💾 Learned: updated `alpha` (tweak). Say "undo" to revert this skill change.',
        },
        { channelId: "discord" },
      );

      expect(complete).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reasoning: expectedThinking }),
      );
    },
  );

  it("uses the global Jev decision model for Discord channel messages", async () => {
    const evaluate = vi.fn(async () => ({
      status: "ok",
      result: {
        model: "jev-latest",
        answers: {
          reaction: { type: "choice", choice: "none", probabilities: {} },
        },
      },
      provenance: {
        providerId: "typesafe",
        rubricVersion: "1",
        runtimeGeneration: "test",
      },
    }));
    mockApi.config = {
      ...mockApi.config,
      agents: { defaults: { decisionModel: "typesafe/jev-latest" } },
    } as OpenClawPluginApi["config"];
    mockApi.pluginConfig = {
      messageReaction: { enabled: true, emojis: ["🎉"] },
    };
    mockApi.runtime = {
      agent: {
        session: { getSessionEntryAsync: vi.fn(async () => undefined) },
      },
      decisions: { evaluate },
    } as unknown as OpenClawPluginApi["runtime"];
    plugin.register(mockApi);

    const reactionHook = (
      mockApi.on as ReturnType<typeof vi.fn>
    ).mock.calls.find(([name]) => name === "message_received")?.[1] as (
      event: unknown,
      context: unknown,
    ) => void;
    reactionHook(
      { messageId: "234567890123456789", content: "Done!" },
      {
        channelId: "discord",
        conversationId: "channel:123456789012345678",
        sessionKey: "agent:main:discord:channel:123456789012345678",
      },
    );
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(evaluate).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["secondary", "<a:hello:987654321098765432>"],
    ["secondary", ""],
    [undefined, "<a:hello:987654321098765432>"],
  ] as const)(
    "uses account %s ACK setting %s when replacing reactions",
    async (accountId, ackReaction) => {
      mockApi.config = {
        channels: {
          discord: {
            token: "default-token",
            ackReaction: "🌸",
            accounts: {
              [accountId ?? "default"]: { token: "account-token", ackReaction },
            },
          },
        },
        agents: { defaults: { decisionModel: "typesafe/jev-latest" } },
      } as OpenClawPluginApi["config"];
      mockApi.pluginConfig = { messageReaction: { emojis: ["🎉"] } };
      mockApi.runtime = {
        agent: {
          session: { getSessionEntryAsync: vi.fn(async () => undefined) },
        },
        decisions: {
          evaluate: vi.fn(async () => ({
            status: "ok",
            result: {
              answers: { reaction: { type: "choice", choice: "emoji_0" } },
            },
          })),
        },
      } as unknown as OpenClawPluginApi["runtime"];
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) =>
        init.method === "GET"
          ? Response.json({
              reactions: [
                {
                  me: true,
                  emoji: { id: "987654321098765432", name: "hello" },
                },
              ],
            })
          : new Response(null, { status: 204 }),
      );
      vi.stubGlobal("fetch", fetchMock);
      plugin.register(mockApi);
      const calls = (mockApi.on as ReturnType<typeof vi.fn>).mock.calls;
      const reactionHook = calls.find(
        ([name]) => name === "message_received",
      )?.[1] as (event: unknown, context: unknown) => void;
      const stop = calls.find(
        ([name]) => name === "gateway_stop",
      )?.[1] as () => void;
      reactionHook(
        { messageId: "234567890123456789", content: "Done!" },
        {
          accountId,
          channelId: "discord",
          conversationId: "channel:123456789012345678",
          sessionKey: "agent:main:discord:channel:123456789012345678",
        },
      );
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() =>
        expect(fetchMock).toHaveBeenCalledTimes(ackReaction ? 3 : 1),
      );
      if (ackReaction) {
        expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual([
          "PUT",
          "GET",
          "DELETE",
        ]);
        expect(fetchMock).toHaveBeenLastCalledWith(
          `https://discord.com/api/v10/channels/123456789012345678/messages/234567890123456789/reactions/${encodeURIComponent("hello:987654321098765432")}/@me`,
          expect.objectContaining({
            method: "DELETE",
            headers: { Authorization: "Bot account-token" },
          }),
        );
      }
      stop();
    },
  );

  it("skips reactions when OpenClaw has no decision model", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const evaluate = vi.fn();
    mockApi.pluginConfig = {
      messageReaction: { enabled: true, emojis: ["🎉"] },
    };
    mockApi.runtime = {
      agent: {
        session: { getSessionEntryAsync: vi.fn(async () => undefined) },
      },
      decisions: { evaluate },
    } as unknown as OpenClawPluginApi["runtime"];
    plugin.register(mockApi);

    const reactionHook = (
      mockApi.on as ReturnType<typeof vi.fn>
    ).mock.calls.find(([name]) => name === "message_received")?.[1] as (
      event: unknown,
      context: unknown,
    ) => void;
    reactionHook(
      { messageId: "234567890123456789", content: "Done!" },
      {
        channelId: "discord",
        conversationId: "user:123456789012345678",
        sessionKey: "agent:main:discord:direct:123456789012345678",
      },
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(evaluate).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes the session owner when using the inherited decision model in a multi-agent config", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const evaluate = vi.fn(async () => ({
      status: "unavailable" as const,
      reason: "not-configured" as const,
    }));
    mockApi.config = {
      ...mockApi.config,
      agents: {
        defaults: { decisionModel: "typesafe/jev-latest" },
        entries: { main: {}, work: {} },
      },
    } as OpenClawPluginApi["config"];
    mockApi.pluginConfig = {
      messageReaction: { enabled: true, emojis: ["🎉"] },
    };
    mockApi.runtime = {
      agent: {
        session: { getSessionEntryAsync: vi.fn(async () => undefined) },
      },
      decisions: { evaluate },
    } as unknown as OpenClawPluginApi["runtime"];
    plugin.register(mockApi);

    const reactionHook = (
      mockApi.on as ReturnType<typeof vi.fn>
    ).mock.calls.find(([name]) => name === "message_received")?.[1] as (
      event: unknown,
      context: unknown,
    ) => void;
    reactionHook(
      { messageId: "234567890123456789", content: "Done!" },
      {
        channelId: "discord",
        conversationId: "user:123456789012345678",
        sessionKey: "agent:work:discord:direct:123456789012345678",
      },
    );
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(evaluate).toHaveBeenCalledTimes(1));
    expect(evaluate.mock.calls[0]?.[1]).toHaveProperty("agentId", "work");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips reactions when the agent decisionModel is explicitly empty, even with a global model", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const evaluate = vi.fn();
    mockApi.config = {
      ...mockApi.config,
      agents: {
        defaults: { decisionModel: "typesafe/jev-latest" },
        entries: { main: { decisionModel: "" } },
      },
    } as OpenClawPluginApi["config"];
    mockApi.pluginConfig = {
      messageReaction: { enabled: true, emojis: ["🎉"] },
    };
    mockApi.runtime = {
      agent: {
        session: { getSessionEntryAsync: vi.fn(async () => undefined) },
      },
      decisions: { evaluate },
    } as unknown as OpenClawPluginApi["runtime"];
    plugin.register(mockApi);

    const reactionHook = (
      mockApi.on as ReturnType<typeof vi.fn>
    ).mock.calls.find(([name]) => name === "message_received")?.[1] as (
      event: unknown,
      context: unknown,
    ) => void;
    reactionHook(
      { messageId: "234567890123456789", content: "Done!" },
      {
        channelId: "discord",
        conversationId: "user:123456789012345678",
        sessionKey: "agent:main:discord:direct:123456789012345678",
      },
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(evaluate).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails registration when agent event subscription is missing", () => {
    mockApi.agent = undefined as never;

    expect(() => plugin.register(mockApi)).toThrow(TypeError);
    expect(mockApi.on).toHaveBeenCalledWith(
      "before_agent_reply",
      expect.any(Function),
      { eligibleTriggers: ["user"] },
    );
  });

  describe("current host config snapshots", () => {
    it.each([
      { ownerOverride: "typesafe/owner-model", expectedModel: "owner-model" },
      { ownerOverride: "", expectedModel: undefined },
    ])(
      "uses live Decision settings after the queued owner's override becomes '$ownerOverride'",
      async ({ ownerOverride, expectedModel }) => {
        const resolveDecisionModelSetting = await loadDecisionModelResolver();
        const admissionConfig = {
          channels: { discord: { token: "test-token", ackReaction: "" } },
          agents: {
            defaults: { decisionModel: "typesafe/global-model" },
            entries: { main: {}, work: {} },
          },
          plugins: {
            entries: {
              "discord-activity": {
                config: { messageReaction: { emojis: ["🎉"] } },
              },
            },
          },
        } satisfies OpenClawPluginApi["config"];
        let publishedConfig: OpenClawPluginApi["config"] = admissionConfig;
        const current = vi.fn(() => publishedConfig);
        const dispatch = vi.fn(async (target: DecisionModelTarget) => ({
          status: "ok" as const,
          result: {
            model: target.model,
            answers: {
              reaction: {
                type: "choice" as const,
                choice: "emoji_0",
                probabilities: { emoji_0: 1, none: 0 },
              },
            },
          },
          provenance: {
            providerId: target.provider,
            rubricVersion: "1",
            runtimeGeneration: "test",
          },
        }));
        const evaluate = vi.fn<
          OpenClawPluginApi["runtime"]["decisions"]["evaluate"]
        >(async (_batch, { agentId }) => {
          const target = resolveDecisionModelSetting(publishedConfig, agentId);
          return target
            ? dispatch(target)
            : { status: "unavailable", reason: "disabled" };
        });
        const fetchMock = vi.fn(
          async () => new Response(null, { status: 204 }),
        );
        vi.stubGlobal("fetch", fetchMock);
        const debug = vi.fn<(msg: string) => void>();
        const warn = vi.fn<(msg: string) => void>();
        mockApi.logger = { trace: vi.fn(), debug, info: vi.fn(), warn };
        mockApi.runtime = {
          config: { current },
          agent: {
            session: { getSessionEntryAsync: vi.fn(async () => undefined) },
          },
          decisions: { evaluate },
        } as unknown as OpenClawPluginApi["runtime"];

        plugin.register(mockApi);
        const reactionHook = vi
          .mocked(mockApi.on)
          .mock.calls.find(([name]) => name === "message_received")?.[1] as (
          event: unknown,
          context: unknown,
        ) => void;
        reactionHook(
          { messageId: "234567890123456789", content: "Done!" },
          {
            channelId: "discord",
            conversationId: "channel:123456789012345678",
            sessionKey: "agent:work:discord:channel:123456789012345678",
          },
        );
        await vi.advanceTimersByTimeAsync(2999);
        expect(current).toHaveBeenCalledOnce();
        expect(evaluate).not.toHaveBeenCalled();

        publishedConfig = {
          ...admissionConfig,
          agents: {
            ...admissionConfig.agents,
            entries: {
              ...admissionConfig.agents.entries,
              work: { decisionModel: ownerOverride },
            },
          },
        };
        await vi.advanceTimersByTimeAsync(2001);

        expect(current).toHaveBeenCalledOnce();
        expect(evaluate).toHaveBeenCalledExactlyOnceWith(
          expect.anything(),
          expect.objectContaining({ agentId: "work" }),
        );
        expect(debug).toHaveBeenCalledWith(
          expect.stringMatching(
            /message reaction decision started\..*"decisionRoute":"global","decisionRoutePhase":"admission"/,
          ),
        );
        if (expectedModel) {
          expect(dispatch).toHaveBeenCalledExactlyOnceWith({
            provider: "typesafe",
            model: expectedModel,
          });
          expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining(
              `/reactions/${encodeURIComponent("🎉")}/@me`,
            ),
            expect.objectContaining({ method: "PUT" }),
          );
        } else {
          expect(dispatch).not.toHaveBeenCalled();
          expect(fetchMock).not.toHaveBeenCalled();
          expect(warn).toHaveBeenCalledWith(
            expect.stringMatching(
              /message reaction decision unavailable\..*"reason":"disabled"/,
            ),
          );
        }
      },
    );

    it("reads runtime.config.current() once per reaction, notice, and status operation", async () => {
      const logMessages: string[] = [];
      let publishedConfig = {
        channels: {
          discord: {
            token: "synthetic-token-v1",
            ackReaction: "👀",
          },
        },
        agents: {
          defaults: {
            decisionModel: "typesafe/jev-v1",
            utilityModel: "bifrost/utility-v1",
          },
          entries: {
            main: {},
          },
        },
      } as unknown as OpenClawPluginApi["config"];

      const current = vi.fn(() => publishedConfig);
      const evaluate = vi.fn(async () => ({
        status: "ok" as const,
        result: {
          model: "jev",
          answers: {
            reaction: {
              type: "choice" as const,
              choice: "emoji_0",
              probabilities: {},
            },
          },
        },
      }));
      const complete = vi.fn(async () => ({
        text: "🔧 Updated `alpha` to use the current utility model.",
      }));
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          return Response.json({ id: "900000000000000001" });
        }
        if (init?.method === "GET") {
          return Response.json({
            reactions: [
              { me: true, emoji: { id: null, name: "👀" } },
              { me: true, emoji: { id: null, name: "✅" } },
            ],
          });
        }
        return new Response(null, { status: 204 });
      });
      vi.stubGlobal("fetch", fetchMock);

      mockApi.logger = {
        trace: (msg) => logMessages.push(msg),
        debug: (msg) => logMessages.push(msg),
        info: (msg) => logMessages.push(msg),
        warn: (msg) => logMessages.push(msg),
      };
      mockApi.config = {
        channels: { discord: { token: "stale-registration-token" } },
      } as OpenClawPluginApi["config"];
      mockApi.pluginConfig = {
        messageReaction: { enabled: true, emojis: ["🎉"] },
      };
      mockApi.runtime = {
        config: { current },
        agent: {
          session: { getSessionEntryAsync: vi.fn(async () => undefined) },
        },
        decisions: { evaluate },
        llm: { complete },
      } as unknown as OpenClawPluginApi["runtime"];

      plugin.register(mockApi);
      expect(current).not.toHaveBeenCalled();

      const calls = (mockApi.on as ReturnType<typeof vi.fn>).mock.calls;
      const [reactionHook, activityReceivedHook] = calls
        .filter(([name]) => name === "message_received")
        .map(([, fn]) => fn as (event: unknown, ctx: unknown) => unknown);
      const beforeToolHook = calls.find(
        ([name]) => name === "before_tool_call",
      )?.[1] as (event: unknown, ctx: unknown) => Promise<void>;
      const learnedHook = calls.find(
        ([name, , opts]) =>
          name === "message_sending" && opts?.timeoutMs === 60_000,
      )?.[1] as (
        event: unknown,
        ctx: unknown,
      ) => Promise<{ content: string } | undefined>;

      const sessionCtx = {
        channelId: "discord",
        conversationId: "channel:123456789012345678",
        sessionKey: "agent:main:discord:channel:123456789012345678",
      };

      // 1. Reaction operation: mutate published config mid-delay and verify single captured snapshot.
      reactionHook!(
        { messageId: "234567890123456789", content: "First message" },
        sessionCtx,
      );
      expect(current).toHaveBeenCalledTimes(1);

      publishedConfig = {
        channels: {
          discord: {
            token: "synthetic-token-v2",
            ackReaction: "✅",
          },
        },
        agents: {
          defaults: {
            decisionModel: "",
            utilityModel: "bifrost/utility-v2",
          },
          entries: {
            main: {
              decisionModel: "typesafe/agent-jev-v2",
              utilityModel: "bifrost/agent-utility-v2",
            },
          },
        },
      } as unknown as OpenClawPluginApi["config"];

      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      // Still 1 snapshot read for the entire first reaction operation, using v1 token and 👀 ACK.
      expect(current).toHaveBeenCalledTimes(1);
      expect(evaluate.mock.calls[0]?.[1]).toHaveProperty("agentId", "main");
      expect(logMessages).toContainEqual(
        expect.stringMatching(
          /message reaction decision started\..*"decisionRoute":"global"/,
        ),
      );
      expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
        Authorization: "Bot synthetic-token-v1",
      });
      expect(fetchMock.mock.calls[2]?.[0]).toContain(encodeURIComponent("👀"));

      // 2. Next reaction operation sees newly published v2 config (agent decisionModel + v2 token + ✅ ACK).
      fetchMock.mockClear();
      reactionHook!(
        { messageId: "234567890123456790", content: "Second message" },
        sessionCtx,
      );
      expect(current).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      expect(current).toHaveBeenCalledTimes(2);
      expect(evaluate.mock.calls[1]?.[1]).toMatchObject({ agentId: "main" });
      expect(logMessages).toContainEqual(
        expect.stringMatching(
          /message reaction decision started\..*"decisionRoute":"agent"/,
        ),
      );
      expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
        Authorization: "Bot synthetic-token-v2",
      });
      expect(fetchMock.mock.calls[2]?.[0]).toContain(encodeURIComponent("✅"));

      // 3. Learned notice operation picks up v2 per-agent utility model in one snapshot read.
      await learnedHook(
        {
          to: "channel:123456789012345678",
          content:
            '💾 Learned: updated `alpha` (tweak). Say "undo" to revert this skill change.',
        },
        sessionCtx,
      );
      expect(current).toHaveBeenCalledTimes(3);
      expect(complete).toHaveBeenCalledWith(
        expect.objectContaining({ model: "bifrost/agent-utility-v2" }),
      );

      // 4. Status operations follow credential rotation -> loss -> recovery without logging secrets.
      fetchMock.mockClear();
      await activityReceivedHook!(
        { messageId: "234567890123456791", content: "Run tool" },
        sessionCtx,
      );
      await beforeToolHook(
        {
          toolName: "web_search",
          toolCallId: "call-1",
          params: { query: "alpha" },
        },
        { sessionKey: sessionCtx.sessionKey },
      );
      await vi.waitFor(() =>
        expect(
          defaultStore.sessions.get("discord:channel:123456789012345678")
            ?.pendingOp,
        ).toBeUndefined(),
      );
      expect(current).toHaveBeenCalledTimes(4);
      expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual(
        expect.objectContaining({ Authorization: "Bot synthetic-token-v2" }),
      );

      // Credential loss fails open without throwing or logging secrets.
      publishedConfig = {
        ...publishedConfig,
        channels: { discord: { token: "" } },
      } as OpenClawPluginApi["config"];
      fetchMock.mockClear();
      await beforeToolHook(
        {
          toolName: "read",
          toolCallId: "call-2",
          params: { path: "README.md" },
        },
        { sessionKey: sessionCtx.sessionKey },
      );
      await vi.waitFor(() =>
        expect(
          defaultStore.sessions.get("discord:channel:123456789012345678")
            ?.pendingOp,
        ).toBeUndefined(),
      );
      expect(current).toHaveBeenCalledTimes(5);
      expect(fetchMock).not.toHaveBeenCalled();

      // Credential recovery resumes status edits with v3 token.
      publishedConfig = {
        ...publishedConfig,
        channels: { discord: { token: "synthetic-token-v3" } },
      } as OpenClawPluginApi["config"];
      await beforeToolHook(
        {
          toolName: "exec",
          toolCallId: "call-3",
          params: { command: "pnpm test" },
        },
        { sessionKey: sessionCtx.sessionKey },
      );
      await vi.waitFor(() =>
        expect(
          defaultStore.sessions.get("discord:channel:123456789012345678")
            ?.pendingOp,
        ).toBeUndefined(),
      );
      expect(current).toHaveBeenCalledTimes(6);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual(
        expect.objectContaining({ Authorization: "Bot synthetic-token-v3" }),
      );

      for (const secret of [
        "synthetic-token-v1",
        "synthetic-token-v2",
        "synthetic-token-v3",
        "stale-registration-token",
      ]) {
        expect(logMessages.join("\n")).not.toContain(secret);
      }
    });

    it("keeps a single captured snapshot across async Learned-notice diff loading and preserves no-cascade Decision failures", async () => {
      vi.useRealTimers();
      const agentDirV1 = await fs.mkdtemp(
        path.join(os.tmpdir(), "notice-cfg-v1-"),
      );
      const agentDirV2 = await fs.mkdtemp(
        path.join(os.tmpdir(), "notice-cfg-v2-"),
      );
      try {
        await fs.mkdir(path.join(agentDirV1, "workshop-skills", "alpha"), {
          recursive: true,
        });
        await fs.writeFile(
          path.join(agentDirV1, "workshop-skills", "alpha", "SKILL.md"),
          "v1 skill body\n",
        );

        let publishedConfig = {
          channels: { discord: { token: "synthetic-token" } },
          agents: {
            defaults: { utilityModel: "bifrost/utility-v1" },
            entries: {
              main: {
                agentDir: agentDirV1,
                decisionModel: "typesafe/agent-jev",
              },
            },
          },
        } as unknown as OpenClawPluginApi["config"];

        const current = vi.fn(() => publishedConfig);
        const fallbackFetch = vi.fn();
        vi.stubGlobal("fetch", fallbackFetch);

        const complete = vi.fn(async () => ({
          text: "🔧 Created `alpha` from v1 snapshot.",
        }));
        const evaluate = vi.fn(async () => {
          throw new Error("provider failure");
        });

        // Swap published config as soon as diff reading opens the v1 directory.
        const realLstat = fs.lstat;
        vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
          if (String(args[0]).startsWith(agentDirV1)) {
            publishedConfig = {
              channels: { discord: { token: "synthetic-token" } },
              agents: {
                defaults: { utilityModel: "bifrost/utility-v2" },
                entries: {
                  main: {
                    agentDir: agentDirV2,
                    decisionModel: "",
                  },
                },
              },
            } as unknown as OpenClawPluginApi["config"];
          }
          return realLstat(...args);
        });

        mockApi.pluginConfig = {
          decisionModel: {
            baseUrl: "https://example.test/typesafe",
            apiKey: "synthetic-fallback-key",
            model: "jev-fallback",
          },
          messageReaction: { enabled: true, emojis: ["🎉"] },
        };
        mockApi.runtime = {
          config: { current },
          agent: {
            session: { getSessionEntryAsync: vi.fn(async () => undefined) },
          },
          decisions: { evaluate },
          llm: { complete },
        } as unknown as OpenClawPluginApi["runtime"];

        plugin.register(mockApi);
        const calls = (mockApi.on as ReturnType<typeof vi.fn>).mock.calls;
        const learnedHook = calls.find(
          ([name, , opts]) =>
            name === "message_sending" && opts?.timeoutMs === 60_000,
        )?.[1] as (
          event: unknown,
          ctx: unknown,
        ) => Promise<{ content: string } | undefined>;

        await learnedHook(
          {
            to: "channel:123",
            content:
              '💾 Learned: created `alpha` (new). Say "undo" to revert this skill change.',
          },
          {
            channelId: "discord",
            sessionKey: "agent:main:discord:channel:123",
          },
        );
        // Even though publishedConfig changed to utility-v2 during collectDiffs,
        // resolveModel still uses the single v1 snapshot captured at notice start.
        expect(current).toHaveBeenCalledTimes(1);
        expect(complete).toHaveBeenCalledWith(
          expect.objectContaining({ model: "bifrost/utility-v1" }),
        );

        // Reset publishedConfig to agent decisionModel and verify provider failure does not cascade to fallback.
        vi.useFakeTimers();
        publishedConfig = {
          channels: { discord: { token: "synthetic-token" } },
          agents: {
            entries: { main: { decisionModel: "typesafe/agent-jev" } },
          },
        } as unknown as OpenClawPluginApi["config"];
        const reactionHook = calls.find(
          ([name]) => name === "message_received",
        )?.[1] as (event: unknown, ctx: unknown) => void;
        reactionHook(
          { messageId: "234567890123456799", content: "Check cascade" },
          {
            channelId: "discord",
            conversationId: "channel:123456789012345678",
            sessionKey: "agent:main:discord:channel:123456789012345678",
          },
        );
        await vi.advanceTimersByTimeAsync(5000);
        await vi.waitFor(() => expect(evaluate).toHaveBeenCalledTimes(1));
        expect(fallbackFetch).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        await fs.rm(agentDirV1, { recursive: true, force: true });
        await fs.rm(agentDirV2, { recursive: true, force: true });
      }
    });
  });

  describe("instance lifecycle background context", () => {
    function createMockLifecycle(
      instanceStore: AsyncLocalStorage<string>,
      instanceId: string,
    ) {
      const controller = new AbortController();
      const disposers: Array<() => void | Promise<void>> = [];
      let retired = false;
      const lifecycle: NonNullable<OpenClawPluginApi["lifecycle"]> = {
        signal: controller.signal,
        onDispose(dispose) {
          disposers.push(dispose);
          return () => {
            const idx = disposers.indexOf(dispose);
            if (idx >= 0) disposers.splice(idx, 1);
          };
        },
        runInBackgroundContext<T>(run: () => T): T {
          if (retired) {
            const err = new Error(`Instance ${instanceId} is retired`);
            err.name = "PluginInstanceUnavailableError";
            throw err;
          }
          return instanceStore.run(instanceId, run);
        },
      };
      return {
        lifecycle,
        async dispose() {
          retired = true;
          controller.abort();
          for (const dispose of [...disposers]) {
            await dispose();
          }
        },
      };
    }

    it("cancels deferred reactions on instance disposal during delay or in-flight HTTP without borrowing a successor instance", async () => {
      const instanceStore = new AsyncLocalStorage<string>();
      const instance1 = createMockLifecycle(instanceStore, "gen-1");
      const instance2 = createMockLifecycle(instanceStore, "gen-2");

      const observedEvaluateInstances: Array<string | undefined> = [];
      const evaluate1 = vi.fn(async () => {
        observedEvaluateInstances.push(instanceStore.getStore());
        return {
          status: "ok" as const,
          result: {
            model: "jev",
            answers: {
              reaction: {
                type: "choice" as const,
                choice: "emoji_0",
                probabilities: {},
              },
            },
          },
          provenance: {
            providerId: "typesafe",
            rubricVersion: "1",
            runtimeGeneration: "gen-1",
          },
        };
      });
      const evaluate2 = vi.fn(async () => {
        throw new Error("successor instance must not be borrowed");
      });

      let inFlightReactionSignal: AbortSignal | undefined;
      let startedInFlightPut = false;
      const fetchMock = vi.fn(
        (_url: string, init?: RequestInit): Promise<Response> => {
          if (init?.method === "PUT") {
            startedInFlightPut = true;
            inFlightReactionSignal = init.signal ?? undefined;
            return new Promise<Response>((_resolve, reject) => {
              init.signal?.addEventListener(
                "abort",
                () =>
                  reject(
                    new DOMException(
                      "The operation was aborted.",
                      "AbortError",
                    ),
                  ),
                { once: true },
              );
            });
          }
          return Promise.resolve(new Response(null, { status: 204 }));
        },
      );
      vi.stubGlobal("fetch", fetchMock);

      const api1 = {
        ...mockApi,
        on: vi.fn(),
        lifecycle: instance1.lifecycle,
        config: {
          channels: {
            discord: { token: "synthetic-token", ackReaction: "👀" },
          },
          agents: { defaults: { decisionModel: "typesafe/jev-latest" } },
        },
        pluginConfig: {
          messageReaction: { enabled: true, emojis: ["🎉"] },
        },
        runtime: {
          agent: {
            session: { getSessionEntryAsync: vi.fn(async () => undefined) },
          },
          decisions: { evaluate: evaluate1 },
          llm: { complete: vi.fn() },
        },
      } as unknown as OpenClawPluginApi;

      const api2 = {
        ...api1,
        on: vi.fn(),
        lifecycle: instance2.lifecycle,
        runtime: {
          agent: {
            session: { getSessionEntryAsync: vi.fn(async () => undefined) },
          },
          decisions: { evaluate: evaluate2 },
          llm: { complete: vi.fn() },
        },
      } as unknown as OpenClawPluginApi;

      plugin.register(api1);
      plugin.register(api2);

      const reactionHook1 = (
        api1.on as ReturnType<typeof vi.fn>
      ).mock.calls.find(([name]) => name === "message_received")?.[1] as (
        event: unknown,
        ctx: unknown,
      ) => void;

      const sessionCtx = {
        channelId: "discord",
        conversationId: "channel:123456789012345678",
        sessionKey: "agent:main:discord:channel:123456789012345678",
      };

      // Case 1: Start message 1, reach in-flight PUT HTTP request under gen-1 context, then reload/dispose gen-1.
      reactionHook1(
        { messageId: "434567890123456781", content: "In-flight HTTP reload" },
        sessionCtx,
      );
      // Queue a second message after 3000ms, then advance 2001ms:
      // message 1 is at 5001ms (> 5000ms max delay, guaranteed mid-HTTP PUT) while
      // message 2 is at 2001ms (< 3000ms min delay, guaranteed mid-delay).
      await vi.advanceTimersByTimeAsync(3000);
      reactionHook1(
        { messageId: "434567890123456782", content: "Mid-delay reload" },
        sessionCtx,
      );
      await vi.advanceTimersByTimeAsync(2001);
      await vi.waitFor(() => expect(startedInFlightPut).toBe(true));
      expect(observedEvaluateInstances).toEqual(["gen-1"]);
      expect(inFlightReactionSignal?.aborted).toBe(false);

      // Dispose gen-1 while message 1 is mid-HTTP PUT and message 2 is mid-delay.
      await instance1.dispose();
      expect(inFlightReactionSignal?.aborted).toBe(true);

      // Advance past all remaining delays/deadlines: neither message 2 nor ACK cleanup runs, and gen-2 is untouched.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(evaluate1).toHaveBeenCalledTimes(1);
      expect(evaluate2).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Any stray hook call on disposed gen-1 is ignored without touching gen-2.
      reactionHook1(
        { messageId: "434567890123456783", content: "After disposal" },
        sessionCtx,
      );
      await vi.advanceTimersByTimeAsync(6000);
      expect(evaluate1).toHaveBeenCalledTimes(1);
      expect(evaluate2).not.toHaveBeenCalled();

      await instance2.dispose();
    });
  });

  describe("learned notice source-agent ownership", () => {
    it("isolates shared-model credentials per owning agent, rejects untrusted/unknown/internal keys, and preserves no-cascade policy denials", async () => {
      vi.useRealTimers();
      const mainDir = await fs.mkdtemp(path.join(os.tmpdir(), "notice-main-"));
      const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "notice-work-"));
      try {
        await fs.mkdir(path.join(mainDir, "workshop-skills", "alpha"), {
          recursive: true,
        });
        await fs.writeFile(
          path.join(mainDir, "workshop-skills", "alpha", "SKILL.md"),
          "main agent skill body\n",
        );
        await fs.mkdir(path.join(workDir, "workshop-skills", "alpha"), {
          recursive: true,
        });
        await fs.writeFile(
          path.join(workDir, "workshop-skills", "alpha", "SKILL.md"),
          "work agent skill body\n",
        );

        // Two configured agents sharing the exact same model ref ("anthropic/claude-haiku-4-5")
        // with distinct fake credential stores.
        const fakeCredentialStores: Record<string, string> = {
          main: "fake-cred-store-main",
          work: "fake-cred-store-work",
        };
        let allowAgentIdOverride = true;
        const observedExecutions: Array<{
          effectiveOwner: string;
          requestedAgentId: string | undefined;
          model: string | undefined;
          credential: string;
          prompt: string;
        }> = [];

        const complete = vi.fn(
          async (params: {
            agentId?: string;
            model?: string;
            messages: [{ role: "user"; content: string }];
          }) => {
            if (params.agentId && !allowAgentIdOverride) {
              throw Object.assign(
                new Error(
                  "Plugin discord-activity is not authorized to override agentId",
                ),
                { code: "LLM_COMPLETION_NOT_AUTHORIZED" },
              );
            }
            const effectiveOwner = params.agentId ?? "main";
            const credential = fakeCredentialStores[effectiveOwner];
            if (!credential) {
              throw new Error(`Unexpected owner ${effectiveOwner}`);
            }
            observedExecutions.push({
              effectiveOwner,
              requestedAgentId: params.agentId,
              model: params.model,
              credential,
              prompt: params.messages[0].content,
            });
            return {
              text: `🔧 Created \`alpha\` using ${effectiveOwner} owner.`,
            };
          },
        );

        const hostConfig = {
          channels: { discord: { token: "synthetic-token" } },
          agents: {
            entries: {
              main: {
                default: true,
                agentDir: mainDir,
                utilityModel: "anthropic/claude-haiku-4-5",
              },
              work: {
                agentDir: workDir,
                utilityModel: "anthropic/claude-haiku-4-5",
              },
            },
          },
        } as unknown as OpenClawPluginApi["config"];

        mockApi.config = hostConfig;
        mockApi.pluginConfig = {};
        mockApi.runtime = {
          config: { current: () => hostConfig },
          agent: {
            session: { getSessionEntryAsync: vi.fn(async () => undefined) },
          },
          decisions: { evaluate: vi.fn() },
          llm: { complete },
        } as unknown as OpenClawPluginApi["runtime"];

        plugin.register(mockApi);
        const learnedHook = (
          mockApi.on as ReturnType<typeof vi.fn>
        ).mock.calls.find(
          ([name, , opts]) =>
            name === "message_sending" && opts?.timeoutMs === 60_000,
        )?.[1] as (
          event: unknown,
          ctx: unknown,
        ) => Promise<{ content: string } | undefined>;

        // 1. Default agent ("main"): omits agentId override while using main's diff, model, and credential store.
        const mainRes = await learnedHook(
          {
            to: "channel:123",
            content:
              '💾 Learned: created `alpha` (new). Say "undo" to revert this skill change.',
          },
          {
            channelId: "discord",
            sessionKey: "agent:main:discord:channel:123",
          },
        );
        expect(mainRes).toEqual({
          content: "🔧 Created `alpha` using main owner.",
        });
        expect(observedExecutions[0]).toMatchObject({
          effectiveOwner: "main",
          requestedAgentId: undefined,
          model: "anthropic/claude-haiku-4-5",
          credential: "fake-cred-store-main",
        });
        expect(observedExecutions[0]?.prompt).toContain(
          "main agent skill body",
        );
        expect(observedExecutions[0]?.prompt).not.toContain(
          "work agent skill body",
        );

        // 2. Non-default agent ("work"): passes agentId="work", reads work's diff, and uses work's credential store.
        const workRes = await learnedHook(
          {
            to: "channel:123",
            content:
              '💾 Learned: created `alpha` (new). Say "undo" to revert this skill change.',
          },
          {
            channelId: "discord",
            sessionKey: "agent:work:discord:channel:123",
          },
        );
        expect(workRes).toEqual({
          content: "🔧 Created `alpha` using work owner.",
        });
        expect(observedExecutions[1]).toMatchObject({
          effectiveOwner: "work",
          requestedAgentId: "work",
          model: "anthropic/claude-haiku-4-5",
          credential: "fake-cred-store-work",
        });
        expect(observedExecutions[1]?.prompt).toContain(
          "work agent skill body",
        );
        expect(observedExecutions[1]?.prompt).not.toContain(
          "main agent skill body",
        );

        // 3. Untrusted notice body or `to` mentioning `agent:work` with missing/unscoped sessionKey cannot select `work`.
        await learnedHook(
          {
            to: "agent:work:discord:channel:123",
            content:
              '💾 Learned: created `alpha` (agent:work sessionKey=agent:work:discord:channel:123). Say "undo" to revert this skill change.',
          },
          {
            channelId: "discord",
          },
        );
        expect(observedExecutions[2]).toMatchObject({
          effectiveOwner: "main",
          requestedAgentId: undefined,
          credential: "fake-cred-store-main",
        });
        expect(observedExecutions[2]?.prompt).not.toContain(
          "work agent skill body",
        );

        // 4. Internal, malformed, and unconfigured agent session keys are rejected without calling `complete`.
        complete.mockClear();
        for (const badSessionKey of [
          "agent:work:discord:channel:123:subagent:child",
          "agent:work:discord:channel:123:skill-harness-review:1",
          "agent:../work:discord:channel:123",
          "agent:ghost:discord:channel:123",
          "untrusted-session-key",
        ]) {
          const res = await learnedHook(
            {
              to: "channel:123",
              content:
                '💾 Learned: created `alpha` (new). Say "undo" to revert this skill change.',
            },
            {
              channelId: "discord",
              sessionKey: badSessionKey,
            },
          );
          expect(res).toBeUndefined();
        }
        expect(complete).not.toHaveBeenCalled();

        // 5. Simulated host policy denial (`allowAgentIdOverride = false`) preserves original notice with zero cascade.
        allowAgentIdOverride = false;
        const deniedRes = await learnedHook(
          {
            to: "channel:123",
            content:
              '💾 Learned: created `alpha` (new). Say "undo" to revert this skill change.',
          },
          {
            channelId: "discord",
            sessionKey: "agent:work:discord:channel:123",
          },
        );
        expect(deniedRes).toBeUndefined();
        expect(complete).toHaveBeenCalledTimes(1);
        expect(complete.mock.calls[0]?.[0]).toMatchObject({ agentId: "work" });
      } finally {
        await fs.rm(mainDir, { recursive: true, force: true });
        await fs.rm(workDir, { recursive: true, force: true });
      }
    });
  });

  describe("dispose cleanup and dynamic runtime config", () => {
    it("preserves shared timers across plugin replacement hot-reload, clears them on final dispose or shutdown, and prevents late POSTs from re-arming timers", async () => {
      let disposeFirst: (() => void | Promise<void>) | undefined;
      let disposeSecond: (() => void | Promise<void>) | undefined;
      let stopFirst:
        ((event?: { reason?: string }) => void | Promise<void>) | undefined;
      let stopSecond:
        ((event?: { reason?: string }) => void | Promise<void>) | undefined;

      const api1 = {
        ...mockApi,
        pluginConfig: { messageReaction: { enabled: false } },
        on: vi.fn((name: string, fn: unknown) => {
          if (name === "gateway_stop") stopFirst = fn as typeof stopFirst;
        }),
        lifecycle: {
          onDispose: vi.fn((cb: () => void | Promise<void>) => {
            disposeFirst = cb;
          }),
        },
        agent: {
          events: {
            // Real OpenClaw 2026.12.12 signature returns void (host-owned retirement).
            registerAgentEventSubscription: vi.fn(() => undefined),
          },
        },
      } as unknown as OpenClawPluginApi;

      const api2 = {
        ...mockApi,
        pluginConfig: { messageReaction: { enabled: false } },
        on: vi.fn((name: string, fn: unknown) => {
          if (name === "gateway_stop") stopSecond = fn as typeof stopSecond;
        }),
        lifecycle: {
          onDispose: vi.fn((cb: () => void | Promise<void>) => {
            disposeSecond = cb;
          }),
        },
        agent: {
          events: {
            registerAgentEventSubscription: vi.fn(() => undefined),
          },
        },
      } as unknown as OpenClawPluginApi;

      plugin.register(api1);
      plugin.register(api2);

      const session = {
        contextKey: "discord:channel:777",
        channelId: "777",
        ownerSessionKey: "agent:main:discord:channel:777",
        generation: 1,
        toolHistory: [],
        clearTimer: setTimeout(() => {}, 60_000),
        maxDisplayTimer: setTimeout(() => {}, 60_000),
      };
      defaultStore.sessions.set(session.contextKey, session);

      // Hot-reload replacement on instance 1 keeps shared timers alive while instance 2 is active.
      await stopFirst!({ reason: "plugin replacement" });
      await disposeFirst!();
      expect(session.clearTimer).toBeDefined();
      expect(session.maxDisplayTimer).toBeDefined();

      // True gateway shutdown clears shared timers immediately.
      await stopSecond!({ reason: "shutdown" });
      await disposeSecond!();
      expect(session.clearTimer).toBeUndefined();
      expect(session.maxDisplayTimer).toBeUndefined();

      // Serial hot-reload order (stop -> dispose -> register, with count hitting 0 in between)
      // preserves both shared timers across the replacement handoff.
      let serialStop:
        ((event?: { reason?: string }) => void | Promise<void>) | undefined;
      let serialDispose: (() => void | Promise<void>) | undefined;
      const serialApi1 = {
        ...mockApi,
        pluginConfig: { messageReaction: { enabled: false } },
        on: vi.fn((name: string, fn: unknown) => {
          if (name === "gateway_stop") serialStop = fn as typeof serialStop;
        }),
        lifecycle: {
          onDispose: vi.fn((cb: () => void | Promise<void>) => {
            serialDispose = cb;
          }),
        },
        agent: {
          events: {
            registerAgentEventSubscription: vi.fn(() => undefined),
          },
        },
      } as unknown as OpenClawPluginApi;
      const serialApi2 = {
        ...mockApi,
        pluginConfig: { messageReaction: { enabled: false } },
        on: vi.fn(),
        lifecycle: {
          onDispose: vi.fn((cb: () => void | Promise<void>) => {
            disposeSecond = cb;
          }),
        },
        agent: {
          events: {
            registerAgentEventSubscription: vi.fn(() => undefined),
          },
        },
      } as unknown as OpenClawPluginApi;

      plugin.register(serialApi1);
      session.clearTimer = setTimeout(() => {}, 60_000);
      session.maxDisplayTimer = setTimeout(() => {}, 60_000);
      await serialStop!({ reason: "plugin replacement" });
      await serialDispose!();
      expect(session.clearTimer).toBeDefined();
      expect(session.maxDisplayTimer).toBeDefined();

      plugin.register(serialApi2);
      expect(session.clearTimer).toBeDefined();
      expect(session.maxDisplayTimer).toBeDefined();
      // Terminal disposal (without plugin replacement) clears both shared timers.
      await disposeSecond!();
      expect(session.clearTimer).toBeUndefined();
      expect(session.maxDisplayTimer).toBeUndefined();

      // A late POST resolving after the last instance disposes must not re-arm maxDisplayTimer.
      let resolvePost!: (res: Response) => void;
      vi.stubGlobal(
        "fetch",
        vi.fn(
          () =>
            new Promise<Response>((resolve) => {
              resolvePost = resolve;
            }),
        ),
      );
      const api3 = {
        ...mockApi,
        pluginConfig: { messageReaction: { enabled: false } },
        on: vi.fn(),
        lifecycle: {
          onDispose: vi.fn((cb: () => void | Promise<void>) => {
            disposeFirst = cb;
          }),
        },
        agent: {
          events: {
            registerAgentEventSubscription: vi.fn(() => undefined),
          },
        },
      } as unknown as OpenClawPluginApi;
      plugin.register(api3);
      const hooks3 = (api3.on as ReturnType<typeof vi.fn>).mock.calls;
      const received3 = hooks3
        .filter(([name]) => name === "message_received")
        .at(-1)![1] as (e: unknown, c: unknown) => Promise<void>;
      const beforeTool3 = hooks3.find(
        ([name]) => name === "before_tool_call",
      )![1] as (e: unknown, c: unknown) => Promise<void>;
      const ctx3 = {
        channelId: "discord",
        sessionKey: "agent:main:discord:channel:888",
      };
      await received3(
        { messageId: "m1", metadata: { to: "channel:888" } },
        ctx3,
      );
      await beforeTool3(
        { toolCallId: "t1", toolName: "read", params: {} },
        ctx3,
      );
      await disposeFirst!();
      resolvePost(
        new Response(JSON.stringify({ id: "card-late" }), {
          headers: { "Content-Type": "application/json" },
        }),
      );
      await defaultStore.sessions.get("discord:channel:888")?.pendingOp;
      expect(
        defaultStore.sessions.get("discord:channel:888")?.maxDisplayTimer,
      ).toBeUndefined();
    });

    it("dynamically reflects live plugin config toggles and defaults without reload", async () => {
      vi.useFakeTimers();
      let liveConfig: Record<string, unknown> = {
        channels: { discord: { token: "tok" } },
        agents: { defaults: { decisionModel: "typesafe/jev-latest" } },
        plugins: {
          entries: {
            "discord-activity": {
              config: { messageReaction: { enabled: false } },
            },
          },
        },
      };
      const evaluate = vi.fn(async () => ({
        status: "ok" as const,
        result: {
          answers: {
            reaction: { type: "choice" as const, choice: "none" },
          },
        },
      }));
      const complete = vi.fn(async () => ({
        text: "🔧 Updated `alpha`.",
      }));
      mockApi.pluginConfig = { messageReaction: { enabled: false } };
      mockApi.runtime = {
        config: { current: () => liveConfig },
        agent: {
          session: { getSessionEntryAsync: vi.fn(async () => undefined) },
        },
        decisions: { evaluate },
        llm: { complete },
      } as unknown as OpenClawPluginApi["runtime"];

      plugin.register(mockApi);
      const calls = (mockApi.on as ReturnType<typeof vi.fn>).mock.calls;
      const reactionHook = calls.find(
        ([name]) => name === "message_received",
      )![1] as (event: unknown, ctx: unknown) => void;
      const learnedHook = calls.find(
        ([name, , opts]) =>
          name === "message_sending" && opts?.timeoutMs === 60_000,
      )![1] as (event: unknown, ctx: unknown) => Promise<unknown>;

      const ctx = {
        channelId: "discord",
        conversationId: "channel:123456789012345678",
        sessionKey: "agent:main:discord:channel:123456789012345678",
      };

      // Initially disabled -> skipped.
      reactionHook({ messageId: "234567890123456781", content: "Hi" }, ctx);
      await vi.advanceTimersByTimeAsync(5000);
      expect(evaluate).not.toHaveBeenCalled();

      // Enable dynamically with custom emojis & promptAppend.
      liveConfig = {
        ...liveConfig,
        plugins: {
          entries: {
            "discord-activity": {
              config: {
                messageReaction: {
                  enabled: true,
                  emojis: ["🚀"],
                  promptAppend: "Dynamic reaction hint.",
                },
                skillLearnedNotice: {
                  thinking: "off",
                  promptAppend: "Dynamic notice hint.",
                },
              },
            },
          },
        },
      };
      reactionHook(
        { messageId: "234567890123456782", content: "Launch!" },
        ctx,
      );
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => expect(evaluate).toHaveBeenCalledTimes(1));
      expect(
        evaluate.mock.calls[0]![0].questions.reaction.instructions,
      ).toContain("Dynamic reaction hint.");
      expect(evaluate.mock.calls[0]![0].questions.reaction.criteria).toEqual(
        expect.objectContaining({ emoji_0: "🚀" }),
      );

      // Learned notice picks up dynamic thinking: "off" (sends temperature: 0.2) and promptAppend.
      await learnedHook(
        {
          to: "channel:123",
          content:
            '💾 Learned: updated `alpha` (tweak). Say "undo" to revert this skill change.',
        },
        ctx,
      );
      expect(complete).toHaveBeenCalledWith(
        expect.objectContaining({
          reasoning: "off",
          temperature: 0.2,
          systemPrompt: expect.stringContaining("Dynamic notice hint."),
        }),
      );

      // Omitting the entire `plugins` section in an authoritative live snapshot resets to defaults
      // rather than reviving startup settings.
      liveConfig = {
        channels: { discord: { token: "tok-v1" } },
        agents: { defaults: { decisionModel: "typesafe/jev-latest" } },
      };
      complete.mockClear();
      await learnedHook(
        {
          to: "channel:123",
          content:
            '💾 Learned: updated `alpha` (tweak). Say "undo" to revert this skill change.',
        },
        ctx,
      );
      expect(complete).toHaveBeenCalledWith(
        expect.objectContaining({ reasoning: "medium" }),
      );
      expect(complete.mock.calls[0]![0]).not.toHaveProperty("temperature");
      expect(complete.mock.calls[0]![0].systemPrompt).not.toContain(
        "Dynamic notice hint.",
      );

      // Idle expiry DELETE resolves the rotated live credential rather than the earlier POST's token.
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ id: "card-idle" }), {
          headers: { "Content-Type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);
      const activityReceivedHook = calls
        .filter(([name]) => name === "message_received")
        .at(-1)![1] as (event: unknown, ctx: unknown) => Promise<void>;
      const beforeToolHook = calls.find(
        ([name]) => name === "before_tool_call",
      )![1] as (event: unknown, ctx: unknown) => Promise<void>;
      liveConfig = {
        channels: { discord: { token: "tok-v1" } },
        plugins: {
          entries: {
            "discord-activity": { config: { maxDisplaySeconds: 5 } },
          },
        },
      };
      await activityReceivedHook(
        { messageId: "m-idle", metadata: { to: "channel:123456789012345678" } },
        ctx,
      );
      await beforeToolHook(
        { toolCallId: "t-idle", toolName: "read", params: {} },
        ctx,
      );
      await defaultStore.sessions.get("discord:channel:123456789012345678")
        ?.pendingOp;
      expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual(
        expect.objectContaining({ Authorization: "Bot tok-v1" }),
      );

      // Rotate credential before idle expiry fires.
      liveConfig = {
        channels: { discord: { token: "tok-v2-rotated" } },
        plugins: {
          entries: {
            "discord-activity": { config: { maxDisplaySeconds: 5 } },
          },
        },
      };
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("DELETE");
      expect(fetchMock.mock.calls[1]?.[1]?.headers).toEqual(
        expect.objectContaining({ Authorization: "Bot tok-v2-rotated" }),
      );
    });
  });
});
