import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { api } from '../api';

// 识别慢时服务端先回 200 再保活(见 server/test/parse-keepalive.test.ts),
// 这时识别失败只能写在 body.error 里。客户端必须把它当失败,而不是当成一张账单渲染。

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

const respond = (text: string, status = 200) => {
  global.fetch = jest.fn(async () => new Response(text, { status })) as never;
};

describe('api.parse', () => {
  it('前导空白 + 账单 JSON → 正常返回账单', async () => {
    respond('   {"id":"b1","items":[]}');
    await expect(api.parse('b1', 'aGk=', 'image/jpeg', 'zh')).resolves.toEqual({
      id: 'b1',
      items: [],
    });
  });

  it('200 但 body 只有 error → 抛错,错误信息原样带出', async () => {
    respond('    {"error":"识别失败: upstream 500"}');
    await expect(api.parse('b1', 'aGk=', 'image/jpeg', 'zh')).rejects.toThrow(
      /识别失败: upstream 500/,
    );
  });

  it('非 200 仍按原样抛错', async () => {
    respond('{"error":"bill not found"}', 404);
    await expect(api.parse('b1', 'aGk=', 'image/jpeg', 'zh')).rejects.toThrow(
      /404/,
    );
  });
});
