import { logger } from "./api.js";
import type { ThinkingLevel } from "./config.js";
import { parseLearnedNotice, type LearnedChange } from "./learned-notice.js";
import { loadSkillDiff } from "./learned-notice-diff.js";
import { isInternalSessionKey } from "./parser.js";
import type { MessageContext, MessageSendingEvent } from "./types.js";

/** Hook budget; operators can still override it with `plugins.entries.<id>.hooks.timeouts`. */
export const LEARNED_NOTICE_HOOK_TIMEOUT_MS = 60_000;
const LLM_TIMEOUT_MS = 45_000;
const MAX_PROMPT_DIFF_CHARS = 24_000;
/** Well under Discord's 2000-character message limit. */
const MAX_NOTICE_CHARS = 1_500;

const BASE_SYSTEM_PROMPT = `You rewrite a notice that tells the person chatting with an AI assistant that a background review changed the assistant's learned skills.

The message you write must include:
- one emoji that fits the change, at the very start;
- every changed skill name, exactly as given, wrapped in backticks;
- what happened to each skill (created, updated, archived, or restored);
- for created or updated skills, a short description of what the assistant will now do differently, based on the diff; describe the practical effect, not file names or diff mechanics.

Do not include any hint or instruction about saying "undo" or reverting the change (the interface already provides an Undo button).

For each skill, write the action, then the skill name in backticks, then a space and the description. Put no colon or other punctuation right after the skill name.

Write exactly one version of the message, as one short paragraph consisting of a single change-summary sentence covering all changed skills in their original order. Mention each distinct skill name exactly once; combine all information about that skill into that one mention, then stop immediately after its final punctuation.

The original notice and the skill diffs are two sources about the same changes, not separate messages to write. Merge their information into a single summary; do not output a rewrite of each source separately. Use only one leading emoji for the entire response.

Before returning, silently check that there is only one notice: no repeated skill name, repeated change summary, or second emoji-led opening, and no undo or revert hint. A paraphrase or translation of the same notice is still a duplicate even when its wording or punctuation differs. If you drafted more than one version, keep only one complete version that covers every changed skill and discard the rest. Do not print this check or any draft.

Reply with only that final paragraph: no alternatives, quotes, code fences, preamble, or trailing text.

Example input:
Original notice: 💾 Learned: updated \`deploy-staging\` (tightened the rollback step). Say "undo" to revert this skill change.
## deploy-staging (updated)
\`\`\`diff
*** SKILL.md
 1. Build the image.
+2. Check that the image tag matches the release before deploying.
-2. Deploy.
+3. Deploy.
\`\`\`

Example output:
🔧 Updated \`deploy-staging\` to check that the image tag matches the release before deploying.`;

/** Base instructions plus operator-supplied text such as the message language. */
export function buildSystemPrompt(extra?: string): string {
  const appended = extra?.trim();
  return appended ? `${BASE_SYSTEM_PROMPT}\n\n${appended}` : BASE_SYSTEM_PROMPT;
}

export type LearnedNoticeCompletion = (params: {
  agentId?: string;
  model?: string;
  reasoning?: ThinkingLevel;
  messages: [{ role: "user"; content: string }];
  systemPrompt: string;
  purpose: string;
  maxTokens: number;
  temperature?: number;
  signal: AbortSignal;
}) => Promise<{ text: string }>;

export type LearnedNoticeOwner =
  | { kind: "unscoped" }
  | {
      kind: "agent";
      agentId: string;
      completionAgentId?: string;
    }
  | {
      kind: "invalid";
      reason: "internal-session" | "invalid-session-key" | "unknown-agent";
      rawAgentId?: string;
    };

const VALID_AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const UNSCOPED_DISCORD_SESSION_KEY_RE =
  /^discord:(?:channel|direct|group|dm|chat):[^:]+$/i;

/**
 * Resolves the source-agent owner strictly from the host-supplied `ctx.sessionKey`.
 * Notice text and delivery targets never influence agent selection.
 */
export function resolveLearnedNoticeOwner(params: {
  sessionKey?: string;
  parseSessionAgentId: (sessionKey: string) => string | undefined;
  configuredAgentIds: readonly string[];
  ambientOwnerId?: string;
}): LearnedNoticeOwner {
  const trimmed = params.sessionKey?.trim();
  if (!trimmed) return { kind: "unscoped" };
  if (isInternalSessionKey(trimmed)) {
    return { kind: "invalid", reason: "internal-session" };
  }
  if (UNSCOPED_DISCORD_SESSION_KEY_RE.test(trimmed)) {
    return { kind: "unscoped" };
  }
  if (!/^agent:/i.test(trimmed)) {
    return { kind: "invalid", reason: "invalid-session-key" };
  }
  const rest = trimmed.slice("agent:".length);
  const sep = rest.indexOf(":");
  const rawAgent = sep > 0 ? rest.slice(0, sep) : "";
  if (!VALID_AGENT_ID_RE.test(rawAgent)) {
    return {
      kind: "invalid",
      reason: "invalid-session-key",
      rawAgentId: rawAgent || undefined,
    };
  }
  const parsed = params.parseSessionAgentId(trimmed);
  const normalizedRaw = rawAgent.toLowerCase();
  if (!parsed || parsed.toLowerCase() !== normalizedRaw) {
    return {
      kind: "invalid",
      reason: "invalid-session-key",
      rawAgentId: normalizedRaw,
    };
  }
  if (!params.configuredAgentIds.includes(normalizedRaw)) {
    return {
      kind: "invalid",
      reason: "unknown-agent",
      rawAgentId: normalizedRaw,
    };
  }
  return {
    kind: "agent",
    agentId: normalizedRaw,
    completionAgentId:
      normalizedRaw === params.ambientOwnerId ? undefined : normalizedRaw,
  };
}

export type LearnedNoticeOperationResolvers = {
  /** Agent state directory for an agent id, e.g. `resolveAgentDir(config, agentId)`. */
  resolveAgentDir: (agentId: string) => string;
  /** Model ref for the rewrite of an agent's notice; undefined lets the host choose its default. */
  resolveModel?: (agentId: string | undefined) => string | undefined;
  /** Validated source-agent ownership resolved from `ctx.sessionKey` against the operation snapshot. */
  resolveNoticeOwner?: (sessionKey: string | undefined) => LearnedNoticeOwner;
  /** Thinking level resolved from the operation snapshot. */
  thinking?: ThinkingLevel;
  /** Extra system prompt text resolved from the operation snapshot. */
  promptAppend?: string;
};

type LearnedNoticeBaseDeps = {
  /** Legacy agent id resolver for standalone unit tests when `resolveNoticeOwner` is omitted. */
  resolveAgentId?: (sessionKey: string) => string | undefined;
  complete: LearnedNoticeCompletion;
  /** Thinking level for the rewrite; undefined sends none, so the host and model decide. */
  thinking?: ThinkingLevel | (() => ThinkingLevel | undefined);
  /** Appended to the system prompt, e.g. the language of the message. */
  promptAppend?: string | (() => string | undefined);
  now?: () => number;
};

export type LearnedNoticeDeps = LearnedNoticeBaseDeps &
  (
    | (LearnedNoticeOperationResolvers & {
        prepareOperation?: undefined;
      })
    | {
        prepareOperation: () => LearnedNoticeOperationResolvers;
      }
  );

function isDiscordMessage(ctx: MessageContext): boolean {
  return ctx.channelId === "discord" || ctx.messageProvider === "discord";
}

/**
 * Models occasionally emit the whole message twice. When the reply, ignoring whitespace, is one
 * block repeated, keep only the first copy; any other text is returned unchanged.
 */
export function collapseRepetition(message: string): string {
  const chars = Array.from(message);
  const compact = chars.filter((char) => !/\s/.test(char));
  const length = compact.length;
  for (let period = 1; period <= length / 2; period++) {
    if (length % period !== 0) continue;
    let repeats = true;
    for (let i = period; i < length && repeats; i++) {
      repeats = compact[i] === compact[i - period];
    }
    if (!repeats) continue;
    // Cut the original text right after the first block's last non-space character.
    let seen = 0;
    for (const [index, char] of chars.entries()) {
      if (/\s/.test(char)) continue;
      seen++;
      if (seen === period) return chars.slice(0, index + 1).join("");
    }
  }
  return message;
}

/**
 * Accepts the model's message only when it names every changed skill and fits the limit;
 * otherwise returns undefined so the original notice is sent unchanged.
 */
export function normalizeNoticeReply(
  text: string,
  skillNames: readonly string[],
): string | undefined {
  const message = collapseRepetition(
    text
      .trim()
      .replace(/^```[a-z]*\n?|\n?```$/g, "")
      .trim()
      .replace(/^"([\s\S]*)"$/, "$1")
      .trim(),
  );
  if (!message || Array.from(message).length > MAX_NOTICE_CHARS) {
    return undefined;
  }
  return skillNames.every((name) => message.includes(name))
    ? message
    : undefined;
}

function buildPrompt(
  original: string,
  diffs: ReadonlyMap<string, string>,
): string {
  const budget = Math.floor(MAX_PROMPT_DIFF_CHARS / Math.max(diffs.size, 1));
  const sections = [...diffs].map(([name, diff]) => {
    const body =
      diff.length > budget ? `${diff.slice(0, budget)}\n… (truncated)` : diff;
    return [`## ${name}`, "```diff", body, "```"].join("\n");
  });
  return [`Original notice: ${original}`, ...sections].join("\n\n");
}

async function collectDiffs(
  changes: readonly LearnedChange[],
  agentDir: string,
  nowMs: number,
): Promise<Map<string, string>> {
  const diffs = new Map<string, string>();
  for (const change of changes) {
    if (change.verb !== "created" && change.verb !== "updated") continue;
    try {
      const diff = await loadSkillDiff({
        agentDir,
        skillName: change.skillName,
        created: change.verb === "created",
        nowMs,
      });
      if (diff) diffs.set(change.skillName, diff);
    } catch (error) {
      logger.debug("learned notice: skill diff unavailable", {
        skill: change.skillName,
        error: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  return diffs;
}

function resolveFallbackOwner(
  sessionKey: string | undefined,
  resolveAgentId?: (sessionKey: string) => string | undefined,
): LearnedNoticeOwner {
  const trimmed = sessionKey?.trim();
  if (!trimmed) return { kind: "unscoped" };
  if (isInternalSessionKey(trimmed)) {
    return { kind: "invalid", reason: "internal-session" };
  }
  const agentId = resolveAgentId?.(trimmed);
  return agentId ? { kind: "agent", agentId } : { kind: "unscoped" };
}

/**
 * Rewrites the background skill-review notice on Discord. The model writes the whole message
 * from the original notice and, where available, each skill's diff. Any failure sends the
 * original notice unchanged; the message is never cancelled, and undo still works because core
 * queues its own system event.
 */
export function createLearnedNoticeHandler(deps: LearnedNoticeDeps) {
  const now = deps.now ?? Date.now;

  return async function onLearnedNoticeSending(
    event: MessageSendingEvent,
    ctx: MessageContext,
  ): Promise<{ content: string } | undefined> {
    if (!isDiscordMessage(ctx)) return undefined;
    const changes = parseLearnedNotice(event.content);
    if (!changes) return undefined;

    const resolvers = deps.prepareOperation ? deps.prepareOperation() : deps;
    const owner = resolvers.resolveNoticeOwner
      ? resolvers.resolveNoticeOwner(ctx.sessionKey)
      : resolveFallbackOwner(ctx.sessionKey, deps.resolveAgentId);
    if (owner.kind === "invalid") {
      logger.warn(
        "learned notice: untrusted or unknown session owner, sending original",
        {
          reason: owner.reason,
          agentId: owner.rawAgentId,
        },
      );
      return undefined;
    }

    const agentId = owner.kind === "agent" ? owner.agentId : undefined;
    const completionAgentId =
      owner.kind === "agent" ? owner.completionAgentId : undefined;
    let diffs = new Map<string, string>();
    if (agentId) {
      try {
        diffs = await collectDiffs(
          changes,
          resolvers.resolveAgentDir(agentId),
          now(),
        );
      } catch (error) {
        logger.debug("learned notice: skill diffs unavailable", {
          agentId,
          error: error instanceof Error ? error.name : typeof error,
        });
      }
    }
    try {
      const model = resolvers.resolveModel?.(agentId);
      const thinking =
        resolvers.thinking !== undefined
          ? resolvers.thinking
          : typeof deps.thinking === "function"
            ? deps.thinking()
            : deps.thinking;
      const promptAppend =
        resolvers.promptAppend !== undefined
          ? resolvers.promptAppend
          : typeof deps.promptAppend === "function"
            ? deps.promptAppend()
            : deps.promptAppend;
      const systemPrompt = buildSystemPrompt(promptAppend);
      const result = await deps.complete({
        ...(completionAgentId ? { agentId: completionAgentId } : {}),
        ...(model ? { model } : {}),
        ...(thinking ? { reasoning: thinking } : {}),
        messages: [
          { role: "user", content: buildPrompt(event.content, diffs) },
        ],
        systemPrompt,
        purpose: "discord-activity.learned-notice",
        maxTokens: 600,
        ...(thinking === "off" ? { temperature: 0.2 } : {}),
        signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
      });
      const content = normalizeNoticeReply(
        result.text,
        changes.map((change) => change.skillName),
      );
      if (!content) {
        logger.warn(
          "learned notice: rewrite was not usable, sending original",
          {
            agentId,
          },
        );
        return undefined;
      }
      return { content };
    } catch (error) {
      logger.warn("learned notice: rewrite failed, sending original", {
        agentId,
        code: (error as { code?: unknown } | null)?.code,
        error: error instanceof Error ? error.name : typeof error,
      });
      return undefined;
    }
  };
}
