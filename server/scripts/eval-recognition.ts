/**
 * 识别质量评测:用真实发票跑我们自己的识别管线,对比不同模型。
 *
 *   OPENAI_API_KEY=… npx tsx server/scripts/eval-recognition.ts <发票.pdf|jpg> <模型1> [模型2 …]
 *
 * 模型可写成 `gpt-5.5@low` 指定 reasoning effort。
 *
 * 指标就是用户在界面上看到的"对不上":Σ 行净额 与 发票印刷净额 的差。
 * 另外核对 净额 + 税额 = 含税总额(模型抄合计是否自洽)。每次调用都会真实计费。
 */
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { createOpenAIParser } from '../src/ai/openai.js';

const [file, ...models] = process.argv.slice(2);
const apiKey = process.env.OPENAI_API_KEY;
if (!file || models.length === 0 || !apiKey) {
  console.error(
    '用法: OPENAI_API_KEY=… tsx eval-recognition.ts <发票> <模型…>',
  );
  process.exit(1);
}

const MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};
const mimeType = MIME[extname(file).toLowerCase()];
if (!mimeType) throw new Error(`不支持的文件类型: ${file}`);
const fileBase64 = readFileSync(file).toString('base64');

const cents = (s: string) => Math.round(Number(s) * 100);
const eur = (c: number) => (c / 100).toFixed(2);

for (const spec of models) {
  const [model = spec, reasoningEffort] = spec.split('@');
  const started = Date.now();
  try {
    const r = await createOpenAIParser({
      apiKey,
      model,
      reasoningEffort,
    }).parseReceipt({
      fileBase64,
      mimeType,
      lang: 'zh',
    });
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const sumLines = r.items.reduce((s, it) => s + cents(it.lineNet), 0);
    const net = cents(r.totals.net);
    const vat = cents(r.totals.vatA) + cents(r.totals.vatB);
    const gross = cents(r.totals.gross);
    console.log(
      [
        `${spec.padEnd(22)} ${secs.padStart(5)}s`,
        `行数 ${String(r.items.length).padStart(3)}`,
        `Σ行净额 ${eur(sumLines)}`,
        `印刷净额 ${eur(net)}`,
        `差 ${eur(sumLines - net)}`,
        `合计自洽差 ${eur(net + vat - gross)}`,
        `国家 ${r.detectedTaxCountry} 税率 A=${r.detectedRates.A} B=${r.detectedRates.B}`,
      ].join(' | '),
    );
  } catch (err) {
    console.log(`${spec.padEnd(22)} 失败: ${String(err).slice(0, 300)}`);
  }
}
