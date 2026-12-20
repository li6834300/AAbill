import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OPENAI_MODEL,
  DEFAULT_REASONING_EFFORT,
  resolveOpenAIConfig,
} from '../src/ai/openai-config.js';
import { createOpenAIParser } from '../src/ai/openai.js';
import { createOpenAISuggester } from '../src/ai/openai-suggester.js';
import { selectParser } from '../src/ai/provider.js';
import { selectSuggester } from '../src/ai/suggester.js';

// tdd-log 011:gpt-4.1 对同一张 48 行多页 Metro 发票三次识别,
// 分别读出 16 行(差 -469.61 €)、48 行(差 -0.01 €)、48 行(差 -12.72 €)—— 不稳定。
// gpt-5.5 + reasoning effort low:48 行、差 0.01~0.03 €、~22s,
// 在 Heroku 路由 30s 超时之内(gpt-6.x 同样准,但 ~35s 会被掐断)。

describe('resolveOpenAIConfig', () => {
  it('默认:gpt-5.5 + low effort', () => {
    expect(DEFAULT_OPENAI_MODEL).toBe('gpt-5.5');
    expect(DEFAULT_REASONING_EFFORT).toBe('low');
    expect(resolveOpenAIConfig({})).toEqual({
      model: 'gpt-5.5',
      reasoningEffort: 'low',
    });
  });

  it('OPENAI_MODEL 覆盖模型时不套默认 effort —— 非推理模型(gpt-4.1)收到 reasoning 会 400', () => {
    expect(resolveOpenAIConfig({ OPENAI_MODEL: ' gpt-4.1 ' })).toEqual({
      model: 'gpt-4.1',
      reasoningEffort: undefined,
    });
  });

  it('OPENAI_REASONING_EFFORT 显式指定时总是生效', () => {
    expect(
      resolveOpenAIConfig({
        OPENAI_MODEL: 'gpt-6.2-sol',
        OPENAI_REASONING_EFFORT: 'medium',
      }),
    ).toEqual({ model: 'gpt-6.2-sol', reasoningEffort: 'medium' });
    expect(resolveOpenAIConfig({ OPENAI_REASONING_EFFORT: 'high' })).toEqual({
      model: 'gpt-5.5',
      reasoningEffort: 'high',
    });
  });

  it('空白值等同未设置', () => {
    expect(
      resolveOpenAIConfig({ OPENAI_MODEL: '  ', OPENAI_REASONING_EFFORT: '' }),
    ).toEqual({ model: 'gpt-5.5', reasoningEffort: 'low' });
  });
});

describe('selectParser / selectSuggester 用同一份配置,并报出实际模型', () => {
  it('启动日志要能看出线上跑的是哪个模型', () => {
    expect(selectParser({ OPENAI_API_KEY: 'sk-x' }).model).toBe('gpt-5.5');
    expect(
      selectParser({ OPENAI_API_KEY: 'sk-x', OPENAI_MODEL: 'gpt-4.1' }).model,
    ).toBe('gpt-4.1');
    expect(selectParser({}).model).toBe('mock');
    expect(selectSuggester({ OPENAI_API_KEY: 'sk-x' }).model).toBe('gpt-5.5');
  });
});

describe('reasoning effort 进请求体', () => {
  afterEach(() => vi.unstubAllGlobals());

  const reply = (text: string) =>
    Response.json({ output: [{ content: [{ type: 'output_text', text }] }] });
  const receipt = JSON.stringify({
    detectedTaxCountry: 'DE',
    detectedRates: { A: '19,00', B: '7,00' },
    items: [],
    totals: { net: '0', vatA: '0', vatB: '0', gross: '0' },
  });
  const bodyOf = (spy: ReturnType<typeof vi.fn>) =>
    JSON.parse(
      (spy.mock.calls[0] as unknown as [string, { body: string }])[1].body,
    ) as { reasoning?: { effort: string }; max_output_tokens: number };

  it('识别:设了 effort 就带 reasoning.effort;没设就不带该字段', async () => {
    const spy = vi.fn(async () => reply(receipt));
    vi.stubGlobal('fetch', spy);
    await createOpenAIParser({
      apiKey: 'sk-t',
      model: 'gpt-5.5',
      reasoningEffort: 'low',
    }).parseReceipt({ fileBase64: 'aGk=', mimeType: 'image/jpeg' });
    expect(bodyOf(spy).reasoning).toEqual({ effort: 'low' });

    const spy2 = vi.fn(async () => reply(receipt));
    vi.stubGlobal('fetch', spy2);
    await createOpenAIParser({ apiKey: 'sk-t', model: 'gpt-4.1' }).parseReceipt(
      { fileBase64: 'aGk=', mimeType: 'image/jpeg' },
    );
    expect('reasoning' in bodyOf(spy2)).toBe(false);
  });

  it('认领建议:同样带 effort,且输出上限给推理留足空间', async () => {
    // 推理模型的思考 token 也计入 max_output_tokens;
    // 旧上限 2000 可能被思考吃光,导致"OpenAI 返回空内容"
    const spy = vi.fn(async () => reply('{"matchedIndexes":[]}'));
    vi.stubGlobal('fetch', spy);
    await createOpenAISuggester({
      apiKey: 'sk-t',
      model: 'gpt-5.5',
      reasoningEffort: 'low',
    }).suggestItems({
      fileBase64: 'aGk=',
      mimeType: 'image/jpeg',
      candidates: [],
    });
    const body = bodyOf(spy);
    expect(body.reasoning).toEqual({ effort: 'low' });
    expect(body.max_output_tokens).toBeGreaterThanOrEqual(8000);
  });
});
