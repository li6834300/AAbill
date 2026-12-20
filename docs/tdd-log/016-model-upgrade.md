# 016: 识别模型升级(gpt-4.1 → gpt-5.5)+ 慢请求保活 + 版本号

日期:2026-12-20 · 分支:m23-model-upgrade-version

## 现象

用户反馈"识别出来总是对不上实际的"。生产 `OPENAI_MODEL=gpt-4.1`(2025-04 的模型)。

## 排查(真实发票 receipts/18.07.2026_…pdf,48 行、多页、印刷净额 732.37 €)

新增 `server/scripts/eval-recognition.ts`:用我们自己的识别管线跑真实发票,
指标就是用户看到的"对不上" —— Σ 行净额 与 印刷净额 之差。

| 模型 | 行数 | 差额 | 耗时 |
| --- | --- | --- | --- |
| gpt-4.1(三次) | 16 / 48 / 48 | **-469.61** / -0.01 / -12.72 € | 12~20s |
| gpt-5.5(默认 effort,三次) | 48 | 0.01~0.02 € | 55~70s |
| gpt-5.5 @low(五次) | 48 | 0.02~0.04 € | 22~34s |
| gpt-6.2-sol / gpt-6.3-astra | 48 | 0.01 €(稳定) | 35~46s(@low 仍 ~35s) |
| gpt-6.1-terra | 48 | -12.64 € | 44s |

结论:gpt-4.1 **不稳定**,同一张发票有时只读第 1 页(tdd-log 010 的老病复发)。
新模型都读全 48 行;剩下几分钱是逐行四舍五入,落在前端 20 分容差内("基本吻合")。

## 取舍

- **gpt-5.5 + reasoning effort low**:唯一既准、又最接近 Heroku 30s 路由超时之内的。
  gpt-6.x 同样准但 ~35s 起步。价格:gpt-5.5 $5/$30,gpt-6.2-sol $2/$10(每百万 token),
  一张发票都在几美分量级,速度优先。
- 即便 @low,五次里有一次 33.9s —— 会被 Heroku 掐成 503(H12)。所以另做**保活**(ADR 0009)。
- `OPENAI_MODEL` 覆盖模型时**不**套默认 effort:非推理模型(gpt-4.1)收到 reasoning 字段会 400。
- 认领建议器 `max_output_tokens` 2000 → 8000:推理 token 也计入上限,2000 可能被思考吃光。

## 先写的测试

- `server/test/openai-config.test.ts`:默认 gpt-5.5@low;覆盖规则;effort 进请求体;启动日志报出模型。
- `server/test/parse-keepalive.test.ts`:快 → 原样;慢成功 → 200 + 前导空格 + 账单;
  慢失败 → 200 + body.error 且不扣额度;快失败 → 仍 502。
- `apps/mobile/lib/__tests__/api-parse.test.ts`:前导空白照常解析;200 + error 必须抛错。
- `apps/mobile/components/__tests__/VersionTag.test.tsx`:版本号与 app.json 一致。

## 顺带修的 bug(先写复现测试)

m22 让服务端在没配发信通道时"注册即开通"(201 + token),但客户端仍一律显示"去邮箱验证",
用户卡在一封永远不会来的信上。`api-register.test.ts` 复现后修:201 带 token → 直接登录。
这是 m22 只改了服务端、没在浏览器里走完注册流程留下的 —— 这次是在本地浏览器实走时发现的。

## 端到端验证(本地真 OpenAI + 真发票,经真实 HTTP)

20.0s 收到响应头与首个保活空格,28.4s 收到账单;48 行,净额差 0.03 €,税额 0 差;CORS 头在。
