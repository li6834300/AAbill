/**
 * OpenAI 模型与推理强度的唯一配置入口(识别与认领建议共用)。
 * 选型依据见 docs/tdd-log/011-model-upgrade.md:gpt-5.5 + low 在真实多页发票上
 * 48/48 行、差 0.01~0.03 €、~22s,落在 Heroku 30s 路由超时之内。
 */
export const DEFAULT_OPENAI_MODEL = 'gpt-5.5';
export const DEFAULT_REASONING_EFFORT = 'low';

export interface OpenAIConfig {
  model: string;
  /** undefined = 请求里不带 reasoning 字段(非推理模型如 gpt-4.1 带了会 400) */
  reasoningEffort: string | undefined;
}

export function resolveOpenAIConfig(
  env: Record<string, string | undefined>,
): OpenAIConfig {
  const model = env.OPENAI_MODEL?.trim() || undefined;
  const effort = env.OPENAI_REASONING_EFFORT?.trim() || undefined;
  return {
    model: model ?? DEFAULT_OPENAI_MODEL,
    // 换了模型就不替它猜 effort —— 默认 effort 只配默认模型
    reasoningEffort: effort ?? (model ? undefined : DEFAULT_REASONING_EFFORT),
  };
}

/** 有 effort 才展开出 reasoning 字段;没有就什么都不加。 */
export function reasoningField(effort: string | undefined) {
  return effort ? { reasoning: { effort } } : {};
}
