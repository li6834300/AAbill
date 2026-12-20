import type { ParsedReceipt } from '@aabill/api-types';
import { describe, expect, it } from 'vitest';
import type { ReceiptParser } from '../src/ai/provider.js';
import { issueToken } from '../src/auth/jwt.js';
import { TEST_SECRET, testApp } from './helpers.js';

// Heroku 路由:30s 内收不到首字节就回 503(H12)。新模型识别一张多页发票要 22~34s。
// 规则:识别 keepAliveAfterMs 内完成 → 照常返回(状态码语义不变);
// 超过 → 先回 200 并每隔 keepAliveEveryMs 写一个空格保活,最后写 JSON。
// JSON 允许前导空白,所以客户端 res.json() 不受影响;
// 此时失败只能放在 body 的 error 字段里(状态码已经发出去了)。

const TOKEN = await issueToken(
  { sub: 'alice', email: 'alice@example.com' },
  TEST_SECRET,
);
const headers = {
  'content-type': 'application/json',
  authorization: `Bearer ${TOKEN}`,
};

const RECEIPT: ParsedReceipt = {
  detectedTaxCountry: 'DE',
  detectedRates: { A: '19,00', B: '7,00' },
  items: [
    {
      name: 'Eier',
      nameTranslated: '鸡蛋',
      qty: '2',
      unit: 'PG',
      unitPriceNet: '2.79',
      lineNet: '5.58',
      taxClass: 'B',
    },
  ],
  totals: { net: '5.58', vatA: '0.00', vatB: '0.39', gross: '5.97' },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const slow = (ms: number, outcome: 'ok' | 'fail'): ReceiptParser => ({
  parseReceipt: async () => {
    await sleep(ms);
    if (outcome === 'fail') throw new Error('upstream 500');
    return RECEIPT;
  },
});

async function setup(parser: ReceiptParser) {
  const app = testApp({ parser, keepAliveAfterMs: 20, keepAliveEveryMs: 10 });
  const res = await app.request(
    new Request('http://x/bills', {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Metro', taxCountry: 'DE' }),
    }),
  );
  const { id } = (await res.json()) as { id: string };
  const parse = () =>
    app.request(
      new Request(`http://x/bills/${id}/parse`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ fileBase64: 'aGk=', mimeType: 'image/jpeg' }),
      }),
    );
  return { app, id, parse };
}

describe('识别慢时保活,避免 Heroku 30s 掐断', () => {
  it('快:照常返回,不带前导空白', async () => {
    const { parse } = await setup(slow(0, 'ok'));
    const res = await parse();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text.startsWith('{')).toBe(true);
  });

  it('慢且成功:200 + 前导空白保活 + 完整账单 JSON', async () => {
    const { parse } = await setup(slow(80, 'ok'));
    const res = await parse();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    const text = await res.text();
    expect(text).toMatch(/^ +\{/); // 至少写过一次保活空格
    const bill = JSON.parse(text) as { items: Array<{ name: string }> };
    expect(bill.items.map((i) => i.name)).toEqual(['Eier']);
  });

  it('慢且失败:200 已发出,错误放在 body.error,且不扣额度', async () => {
    const { app, id, parse } = await setup(slow(80, 'fail'));
    const res = await parse();
    expect(res.status).toBe(200);
    const body = JSON.parse(await res.text()) as { error?: string };
    expect(body.error).toMatch(/识别失败/);

    const bill = (await (
      await app.request(new Request(`http://x/bills/${id}`, { headers }))
    ).json()) as { quotaChargedAt: string | null };
    expect(bill.quotaChargedAt).toBeNull();
  });

  it('快且失败:仍是 502(状态码语义不变)', async () => {
    const { parse } = await setup(slow(0, 'fail'));
    expect((await parse()).status).toBe(502);
  });
});
