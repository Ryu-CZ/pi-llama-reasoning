import { isDeepStrictEqual } from "node:util";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isRecord } from "./records.ts";

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const QWEN_THINKING_MAP = {
  off: "off",
  minimal: null,
  low: null,
  medium: "medium",
  high: null,
  xhigh: null,
};

type ChatModel = Model<"openai-completions">;

export function hasNativeEfforts(model: Model<Api>): boolean {
  if (model.provider !== "llama.cpp" || model.api !== "openai-completions" || !model.reasoning) return false;
  const { compat, thinkingLevelMap } = model as ChatModel;
  // Match Pi's stock mapping, not custom template variables or level aliases.
  return compat?.thinkingFormat === "chat-template" && compat.supportsReasoningEffort === false &&
    isDeepStrictEqual(compat.chatTemplateKwargs, {
      enable_thinking: { $var: "thinking.enabled" },
      reasoning_effort: { $var: "thinking.effort" },
    }) && !!thinkingLevelMap &&
    Object.keys(thinkingLevelMap).length === EFFORTS.length + (Object.hasOwn(thinkingLevelMap, "off") ? 1 : 0) &&
    (!Object.hasOwn(thinkingLevelMap, "off") || thinkingLevelMap.off === "none") &&
    EFFORTS.every((effort) => thinkingLevelMap[effort] === effort || thinkingLevelMap[effort] === null) &&
    EFFORTS.some((effort) => thinkingLevelMap[effort] === effort);
}

export function isAutomaticCandidate(model: Model<Api>, allowUnrecognized = false, nativeCatalog = false): model is ChatModel {
  if (model.provider !== "llama.cpp" || model.api !== "openai-completions" || (!model.reasoning && !allowUnrecognized)) return false;
  if (nativeCatalog && hasNativeEfforts(model)) return true;
  const compat = (model as ChatModel).compat;
  if (compat?.thinkingFormat && compat.thinkingFormat !== "qwen-chat-template") return false;
  if (compat?.supportsReasoningEffort || compat?.chatTemplateKwargs) return false;
  if (!model.thinkingLevelMap) return true;
  // Pi supplies the stock Qwen map; a different map may be an explicit user override.
  const entries = Object.entries(model.thinkingLevelMap);
  return entries.length === Object.keys(QWEN_THINKING_MAP).length && entries.every(
    ([key, value]) => Object.hasOwn(QWEN_THINKING_MAP, key) && value === QWEN_THINKING_MAP[key as keyof typeof QWEN_THINKING_MAP],
  );
}

export function withReasoningEfforts(model: Model<Api>, props: unknown, allowUnrecognized = false, nativeCatalog = false): ChatModel | undefined {
  if (!isAutomaticCandidate(model, allowUnrecognized, nativeCatalog) || !isRecord(props)) return undefined;
  const caps = props.chat_template_caps;
  if (!isRecord(caps) || caps.supports_reasoning_effort !== true) return undefined;
  const reported = caps.reasoning_effort_levels;
  if (!Array.isArray(reported) || !reported.some((value) => EFFORTS.includes(value))) return undefined;
  // Do not replace Pi's controls with a partial map if an advertised label cannot be represented.
  if (reported.some((value) => value !== "none" && !EFFORTS.includes(value))) return undefined;
  const hasNativeOff = reported.includes("none");

  const thinkingLevelMap: NonNullable<ChatModel["thinkingLevelMap"]> = {
    off: null,
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  };
  for (const effort of EFFORTS) {
    if (reported.includes(effort)) thinkingLevelMap[effort] = effort;
  }

  const nativeEfforts = nativeCatalog && hasNativeEfforts(model);
  const hasToggle = model.reasoning && (model.compat?.thinkingFormat === "qwen-chat-template" ||
    (nativeEfforts && typeof props.chat_template === "string" && props.chat_template.includes("enable_thinking")));
  if (hasNativeOff) thinkingLevelMap.off = "none";
  else if (hasToggle) thinkingLevelMap.off = "off";

  return {
    ...model,
    reasoning: true,
    thinkingLevelMap,
    compat: {
      ...model.compat,
      // Let Pi pair efforts with its budgets unless budget behavior was explicitly configured.
      ...(model.compat?.thinkingTokenBudgetField === undefined && model.compat?.supportsThinkingTokenBudget === undefined
        ? { thinkingTokenBudgetField: "thinking_budget_tokens" as const }
        : {}),
      supportsReasoningEffort: false,
      thinkingFormat: "chat-template",
      chatTemplateKwargs: {
        ...(hasToggle || hasNativeOff || nativeEfforts ? { enable_thinking: { $var: "thinking.enabled" as const } } : {}),
        ...(hasToggle || caps.supports_preserve_reasoning === true ? { preserve_thinking: true } : {}),
        reasoning_effort: { $var: "thinking.effort", omitWhenOff: !hasNativeOff },
      },
    },
  };
}
