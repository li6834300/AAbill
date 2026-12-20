import type { ContentfulStatusCode } from 'hono/utils/http-status';

export interface Outcome {
  status: ContentfulStatusCode;
  body: unknown;
}

/**
 * 慢请求保活:Heroku 路由 30s 内收不到首字节就回 503(H12)。
 *
 * - work 在 afterMs 内完成 → 普通 JSON 响应,状态码照旧(404/502 等语义不变)。
 * - 超时 → 立即回 200 并每 everyMs 写一个空格,work 完成后写出 JSON 结束。
 *   JSON 允许前导空白,客户端 res.json() 照常解析;这时失败只能放在 body.error。
 */
export async function withKeepAlive(
  work: Promise<Outcome>,
  afterMs: number,
  everyMs: number,
): Promise<Response> {
  // 兜底:work 若意外 reject,也按 502 收口,不让请求悬空
  const settled = work.catch((err: unknown): Outcome => ({
    status: 502,
    body: { error: String(err) },
  }));

  let timer: ReturnType<typeof setTimeout> | undefined;
  const early = await Promise.race([
    settled,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), afterMs);
    }),
  ]);
  clearTimeout(timer);
  if (early) return Response.json(early.body, { status: early.status });

  const enc = new TextEncoder();
  let interval: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (s: string) => {
        try {
          controller.enqueue(enc.encode(s));
        } catch {
          // 客户端已断开:忽略,work 仍会跑完并落库
        }
      };
      write(' ');
      interval = setInterval(() => write(' '), everyMs);
      void settled.then((o) => {
        clearInterval(interval);
        write(JSON.stringify(o.body));
        try {
          controller.close();
        } catch {
          // 已关闭
        }
      });
    },
    cancel() {
      clearInterval(interval);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
