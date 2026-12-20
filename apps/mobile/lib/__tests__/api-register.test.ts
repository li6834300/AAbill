import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { api } from '../api';
import { clearToken, getToken } from '../auth';

// Bug 复现:服务端在"没配发信通道"时注册即开通(201 + token,见 m22),
// 但客户端无论如何都显示"去邮箱验证" —— 用户卡在一封永远不会来的信上。
// 规格:201 带 token → 存 token、视为已登录;202 → 待验证。

const realFetch = global.fetch;
beforeEach(() => clearToken());
afterEach(() => {
  global.fetch = realFetch;
});

const respond = (body: unknown, status: number) => {
  global.fetch = jest.fn(
    async () => new Response(JSON.stringify(body), { status }),
  ) as never;
};

describe('api.register', () => {
  it('201 + token:注册即开通 → 存 token,返回已登录', async () => {
    respond(
      {
        token: 'jwt-new',
        user: { sub: 's1', email: 'a@example.com', plan: 'free' },
      },
      201,
    );
    await expect(api.register('a@example.com', 'pw-12345678')).resolves.toEqual(
      { signedIn: true },
    );
    expect(getToken()).toBe('jwt-new');
  });

  it('202:待验证 → 不存 token,返回待验证邮箱', async () => {
    respond({ pendingVerification: true, email: 'a@example.com' }, 202);
    await expect(api.register('A@example.com', 'pw-12345678')).resolves.toEqual(
      { pendingVerification: true, email: 'a@example.com' },
    );
    expect(getToken()).toBeNull();
  });
});
