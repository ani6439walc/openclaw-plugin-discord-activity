import {
  definePluginEntry,
  logger,
  setApiLogger,
  type OpenClawConfig,
  type OpenClawPluginApi,
} from "./api.js";
import { resolveDiscordToken } from "./token.js";
import {
  defaultStore,
  defaultOrphans,
  registerActivityRuntimeInstance,
} from "./session.js";
import { createHookHandlers } from "./hooks.js";
import { resolveConfig, type PluginConfig } from "./config.js";
import { SKILL_HARNESS_EVENT_STREAM } from "./skill-harness-status.js";
import { HINDSIGHT_MEMORY_EVENT_STREAM } from "./hindsight-memory-status.js";
import {
  createLearnedNoticeHandler,
  LEARNED_NOTICE_HOOK_TIMEOUT_MS,
  resolveLearnedNoticeOwner,
} from "./learned-notice-hook.js";
import {
  listAgentIds,
  resolveAgentConfig,
  resolveAgentDir,
  tryResolveDefaultAgentId,
} from "openclaw/plugin-sdk/agent-scope-runtime";
import { resolveLearnedNoticeModel } from "./learned-notice-model.js";
import {
  normalizeAccountId,
  parseAgentSessionKey,
} from "openclaw/plugin-sdk/routing";
import { createMessageReactionHandler } from "./message-reaction.js";
import {
  addReactionWithResult,
  removeAckReactionWithResult,
  resolveDmChannel,
} from "./discord-api.js";
import { resolveAckReaction } from "openclaw/plugin-sdk/channel-feedback";

const PLUGIN_ID = "discord-activity";

function readCurrentHostConfig(api: OpenClawPluginApi): OpenClawConfig {
  return api.runtime?.config?.current
    ? (api.runtime.config.current() as OpenClawConfig)
    : api.config;
}

function createPluginConfigReader(
  api: OpenClawPluginApi,
): (snapshot?: OpenClawConfig) => PluginConfig {
  const warnedInvalidObjects = new WeakSet<object>();
  let warnedInvalidPrimitive = false;
  let warnedCurrentThrow = false;
  const startupConfig = resolveConfig(api.pluginConfig ?? {});
  let lastValid = startupConfig;
  let cachedRaw: unknown = api.pluginConfig;
  let cachedHasLiveSnapshot = false;

  return (snapshot?: OpenClawConfig) => {
    const hasCurrentFn = typeof api.runtime?.config?.current === "function";
    if (!hasCurrentFn) {
      return startupConfig;
    }

    let liveCfg: OpenClawConfig;
    if (snapshot) {
      liveCfg = snapshot;
    } else {
      try {
        liveCfg = api.runtime.config.current() as OpenClawConfig;
        warnedCurrentThrow = false;
      } catch (error) {
        if (!warnedCurrentThrow) {
          warnedCurrentThrow = true;
          logger.warn(
            "Unable to read live host config; retaining last valid plugin config.",
            { error: String(error) },
          );
        }
        return lastValid;
      }
    }

    const pluginsSection = (
      liveCfg as {
        plugins?: { entries?: Record<string, { config?: unknown }> };
      }
    )?.plugins;
    const raw = pluginsSection?.entries?.[PLUGIN_ID]?.config;

    if (cachedHasLiveSnapshot && raw === cachedRaw) {
      return lastValid;
    }

    if (
      raw !== undefined &&
      (typeof raw !== "object" || raw === null || Array.isArray(raw))
    ) {
      if (typeof raw === "object" && raw !== null) {
        if (!warnedInvalidObjects.has(raw)) {
          warnedInvalidObjects.add(raw);
          logger.warn(
            "Invalid live discord-activity plugin config; using defaults.",
          );
        }
      } else if (!warnedInvalidPrimitive) {
        warnedInvalidPrimitive = true;
        logger.warn(
          "Invalid live discord-activity plugin config; using defaults.",
        );
      }
      lastValid = resolveConfig({});
      cachedRaw = raw;
      cachedHasLiveSnapshot = true;
      return lastValid;
    }

    lastValid = resolveConfig(raw ?? {});
    cachedRaw = raw;
    cachedHasLiveSnapshot = true;
    return lastValid;
  };
}

function resolveAmbientNoticeOwnerId(
  cfg: OpenClawConfig,
  configuredAgentIds: readonly string[],
): string | undefined {
  const rawSystemAgent = (
    cfg.agents?.defaults as { systemAgent?: { agentId?: unknown } } | undefined
  )?.systemAgent?.agentId;
  if (typeof rawSystemAgent === "string") {
    const trimmed = rawSystemAgent.trim();
    if (/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(trimmed)) {
      const normalized = trimmed.toLowerCase();
      if (configuredAgentIds.includes(normalized)) {
        return normalized;
      }
    }
  }
  return tryResolveDefaultAgentId(cfg);
}

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "Discord Activity",
  description:
    "Shows live agent and tool activity as a Discord message that is updated and deleted when the agent finishes.",
  register(api: OpenClawPluginApi) {
    if (api.logger) {
      setApiLogger(api.logger);
    }

    const getPluginConfig = createPluginConfigReader(api);
    let disposed = false;
    const handlers = createHookHandlers({
      store: defaultStore,
      orphans: defaultOrphans,
      isDisposed: () => disposed,
      isRunSettled: async (runId) => {
        const result = await api.runtime.subagent.waitForRun({
          runId,
          timeoutMs: 0,
        });
        const terminal =
          result.status === "ok" ||
          result.status === "error" ||
          (result.status === "timeout" &&
            result.endedAt !== undefined &&
            result.stopReason === "timeout");
        return (
          terminal &&
          !result.pendingError &&
          !result.retryableTransportError &&
          !result.yielded &&
          result.livenessState !== "paused"
        );
      },
      getToken: (accountId?: string) =>
        resolveDiscordToken(readCurrentHostConfig(api), { accountId }).token,
      config: getPluginConfig,
      readSnapshot: () => {
        const cfg = readCurrentHostConfig(api);
        return {
          config: getPluginConfig(cfg),
          getToken: (accountId?: string) =>
            resolveDiscordToken(cfg, { accountId }).token,
        };
      },
    });

    const lifecycle = api.lifecycle;
    const runInBackgroundContext =
      lifecycle?.runInBackgroundContext?.bind(lifecycle);
    const reactionHandler = createMessageReactionHandler({
      config: () => getPluginConfig().messageReaction,
      runInBackgroundContext,
      prepareOperation: () => {
        const cfg = readCurrentHostConfig(api);
        const pluginConfig = getPluginConfig(cfg);
        return {
          messageReaction: pluginConfig.messageReaction,
          resolveDecisionModel: (agentId) =>
            resolveAgentConfig(cfg, agentId)?.decisionModel,
          resolveGlobalDecisionModel: () => cfg.agents?.defaults?.decisionModel,
          getToken: (accountId) =>
            resolveDiscordToken(cfg, { accountId }).token,
          resolveAckReaction: (agentId, accountId) =>
            resolveAckReaction(cfg, agentId, {
              channel: "discord",
              accountId: normalizeAccountId(accountId),
            }),
        };
      },
      getSessionEntry: (agentId, sessionKey) =>
        api.runtime.agent.session.getSessionEntryAsync({
          agentId,
          sessionKey,
          readConsistency: "latest",
        }),
      evaluate: (batch, options) =>
        api.runtime.decisions.evaluate(batch, options),
      resolveDmChannel,
      addReaction: addReactionWithResult,
      removeAckReaction: removeAckReactionWithResult,
    });

    api.on("message_received", reactionHandler.onMessageReceived);
    api.on("message_received", handlers.onMessageReceived);
    api.on("before_tool_call", handlers.onBeforeToolCall);
    api.on("after_tool_call", handlers.onAfterToolCall);
    api.on("message_sending", handlers.onMessageSending);
    api.on(
      "message_sending",
      createLearnedNoticeHandler({
        prepareOperation: () => {
          const cfg = readCurrentHostConfig(api);
          const pluginConfig = getPluginConfig(cfg);
          const configuredAgentIds = listAgentIds(cfg);
          const ambientOwnerId = resolveAmbientNoticeOwnerId(
            cfg,
            configuredAgentIds,
          );
          return {
            resolveNoticeOwner: (sessionKey) =>
              resolveLearnedNoticeOwner({
                sessionKey,
                parseSessionAgentId: (key) =>
                  parseAgentSessionKey(key)?.agentId,
                configuredAgentIds,
                ambientOwnerId,
              }),
            resolveAgentDir: (agentId) => resolveAgentDir(cfg, agentId),
            resolveModel: (agentId) =>
              resolveLearnedNoticeModel({
                configured: pluginConfig.skillLearnedNotice?.model,
                cfg,
                agentId,
                resolveAgentConfig,
              }),
            thinking: pluginConfig.skillLearnedNotice?.thinking,
            promptAppend: pluginConfig.skillLearnedNotice?.promptAppend,
          };
        },
        complete: (params) => api.runtime.llm.complete(params),
      }),
      { timeoutMs: LEARNED_NOTICE_HOOK_TIMEOUT_MS },
    );
    api.on("before_agent_reply", handlers.onBeforeAgentReply, {
      eligibleTriggers: ["user"],
    });
    api.on("agent_end", handlers.onAgentEnd);
    const unsubscribes: unknown[] = [
      api.agent.events.registerAgentEventSubscription({
        id: "discord-activity:lifecycle",
        streams: ["lifecycle"],
        handle: handlers.onAgentLifecycleEvent,
      }),
      api.agent.events.registerAgentEventSubscription({
        id: "discord-activity:skill-harness-pipeline",
        streams: [SKILL_HARNESS_EVENT_STREAM],
        handle: handlers.onSkillHarnessPipelineEvent,
      }),
      api.agent.events.registerAgentEventSubscription({
        id: "discord-activity:hindsight-memory-pipeline",
        streams: [HINDSIGHT_MEMORY_EVENT_STREAM],
        handle: handlers.onHindsightMemoryPipelineEvent,
      }),
    ];
    api.on("before_compaction", handlers.onBeforeCompaction);
    api.on("after_compaction", handlers.onAfterCompaction);

    const releaseRuntime = registerActivityRuntimeInstance();
    const dispose = (forceClearTimers = false): Promise<void> => {
      if (!disposed) {
        disposed = true;
        lifecycle?.signal?.removeEventListener("abort", onLifecycleAbort);
        for (const unsubscribe of unsubscribes) {
          if (typeof unsubscribe === "function") {
            try {
              (unsubscribe as () => void)();
            } catch (error) {
              logger.warn("Failed to unsubscribe agent event listener.", {
                error: String(error),
              });
            }
          }
        }
      }
      releaseRuntime(forceClearTimers);
      return reactionHandler.stop();
    };
    const onLifecycleAbort = () => {
      void dispose(false);
    };
    if (lifecycle?.signal) {
      if (lifecycle.signal.aborted) {
        void dispose(false);
      } else {
        lifecycle.signal.addEventListener("abort", onLifecycleAbort, {
          once: true,
        });
      }
    }
    lifecycle?.onDispose?.(() => dispose(false));
    api.on("gateway_stop", (event?: { reason?: string }) =>
      dispose(event?.reason !== "plugin replacement"),
    );
  },
});
