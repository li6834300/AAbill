import {
  AccessCodeSchema,
  BillCreateSchema,
  CredentialsSchema,
  ClaimBatchSchema,
  claimableUnits,
  EnterFamilySchema,
  ItemInputSchema,
  ItemPatchSchema,
  PrintedTotalsSchema,
  LangSchema,
  SessionRequestSchema,
  TaxCountrySetSchema,
  type AuthUser,
  type Bill,
  type Family,
  type FamilyClaimView,
  type TaxCountry,
  type TaxRates,
  type Item,
} from '@aabill/api-types';
import {
  bpFromPercent,
  DEFAULT_TAX_RATES,
  isReducedRateAmbiguous,
  reducedRateOptions,
  settle,
  toMilli,
  validate,
} from '@aabill/core';
import { Hono, type MiddlewareHandler } from 'hono';
import { type Outcome, withKeepAlive } from './keepalive.js';
import { cors } from 'hono/cors';
import { z } from 'zod';
import { createMockParser } from './ai/mock.js';
import { createMockSuggester } from './ai/mock-suggester.js';
import type { ClaimSuggester } from './ai/suggester.js';
import type { ReceiptParser } from './ai/provider.js';
import { issueToken, verifyToken } from './auth/jwt.js';
import {
  createUnconfiguredVerifier,
  type IdentityVerifier,
} from './auth/verifier.js';
import type { BillRepo } from './repo.js';
import { hashPassword, verifyPassword } from './auth/password.js';
import { quotaStatus } from './quota.js';
import { createConsoleMailer, type Mailer } from './mail/mailer.js';
import {
  VERIFICATION_TTL_MS,
  hashVerificationToken,
  isVerificationExpired,
  newVerificationToken,
} from './auth/verification.js';
import {
  createInMemoryUserRepo,
  normalizeEmail,
  subFromEmail,
  type User,
  type UserRepo,
} from './users.js';
import { createNullStore, type FileStore } from './storage/file-store.js';

export interface AppDeps {
  repo: BillRepo;
  userRepo?: UserRepo;
  /** 可注入时钟,便于测试跨月重置 */
  now?: () => Date;
  mailer?: Mailer;
  /**
   * 是否强制邮箱验证。默认 true;由 index.ts 按"是否配了真实发信通道"决定 ——
   * 发不出信却要求用户去点链接,等于注册通道彻底不可用。
   */
  verificationRequired?: boolean;
  /** 验证链接指向的前端地址 */
  appBaseUrl?: string;
  /** 识别超过这么久仍未完成就开始保活(Heroku 30s 路由超时之前) */
  keepAliveAfterMs?: number;
  /** 保活期间写空格的间隔(Heroku 首字节后是 55s 滚动窗口) */
  keepAliveEveryMs?: number;
  parser?: ReceiptParser;
  verifier?: IdentityVerifier;
  jwtSecret?: string;
  fileStore?: FileStore;
  suggester?: ClaimSuggester;
}

/** 每天最多新增多少个**已验证**账号。未验证的注册不占名额。 */
const DAILY_SIGNUP_LIMIT = 10;

// Owner 路由把已鉴权用户挂在 context 上
type Env = { Variables: { user: AuthUser } };

const ParseBodySchema = z.object({
  fileBase64: z.string().min(1),
  // 译名语言由调用方(界面)指定;不给就英文 —— 对陌生用户最安全的回落。
  // 不支持的语言直接 400,不悄悄回落,否则用户会以为翻译了其实没有。
  lang: LangSchema.default('en'),
  // 发票是图片或 PDF(PRD A1);其余类型拒绝
  mimeType: z
    .string()
    .default('image/jpeg')
    .refine(
      (m) => m.startsWith('image/') || m === 'application/pdf',
      '仅支持图片或 PDF',
    ),
});

/** 十进制金额字符串 → 整数分(如 '18.63' → 1863) */
const toCents = (decimal: string) => toMilli(decimal) / 10;

/** 整数千分位 → 十进制字符串,去尾零(1952 → '1.952';2790 → '2.79') */
const decimalOf = (milli: number): string => {
  const frac = String(milli % 1000)
    .padStart(3, '0')
    .replace(/0+$/, '');
  return `${Math.floor(milli / 1000)}${frac ? `.${frac}` : ''}`;
};

/** 某商品已被认领的件数(各家之和) */
const claimedUnits = (bill: Bill, itemId: string): number =>
  bill.claims
    .filter((cl) => cl.itemId === itemId)
    .reduce((sum, cl) => sum + cl.portion, 0);

/**
 * 尚未认领满的商品(PRD D1:全部认领完成才可锁定/结算)。
 * portion 是**实际件数**,所以"认领完"= 各家件数之和 == 商品件数,
 * 只领了 8/10 盒也算没完 —— 否则 settle 会把 8 盒的人按 10 盒摊,金额是错的。
 */
const unclaimedNames = (bill: Bill): string[] =>
  bill.items
    .filter((i) => !i.isShared)
    .map((i) => ({
      i,
      missing: claimableUnits(i.qtyMilli) - claimedUnits(bill, i.id),
    }))
    .filter(({ missing }) => missing > 0)
    .map(({ i, missing }) => `${i.name}(还差 ${missing} 件)`);

/** 生成账单内唯一的 5 位数字认领口令(冲突极少,撞了就重摇)。用 Web Crypto,跨运行时通用 */
const genAccessCode = (bill: Bill): string => {
  const used = new Set(bill.families.map((f) => f.accessCode));
  for (;;) {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    const code = String(buf[0]! % 100_000).padStart(5, '0');
    if (!used.has(code)) return code;
  }
};

/** 某商品被别家(排除 self)已领的件数之和 */
const claimedByOthers = (bill: Bill, itemId: string, selfFamilyId: string) =>
  bill.claims
    .filter((cl) => cl.itemId === itemId && cl.familyId !== selfFamilyId)
    .reduce((s, cl) => s + cl.portion, 0);

/**
 * family-scoped 视图:只含自己家 + 每件剩余可领/自己已领。
 * 刻意不下发别家 claims 明细、不下发任何家的 accessCode。
 */
const familyView = (bill: Bill, family: Family): FamilyClaimView => ({
  billTitle: bill.title,
  status: bill.status,
  translationLang: bill.translationLang,
  taxRates: bill.taxRates,
  family: { id: family.id, name: family.name },
  items: bill.items.map((i) => {
    const claimable = claimableUnits(i.qtyMilli);
    const mine = bill.claims
      .filter((cl) => cl.itemId === i.id && cl.familyId === family.id)
      .reduce((s, cl) => s + cl.portion, 0);
    return {
      ...i,
      claimable,
      remaining: claimable - claimedByOthers(bill, i.id, family.id),
      myPortion: mine,
    };
  }),
});

const LOCKED_MSG = '账单已锁定,不可再修改';
// 税率按账单国家取(NL 21/9,DE 19/7),国家未知就无从算税 —— 挡在校验/结算之前
const NO_TAX_MSG = '尚未确定税制,请先选择账单所属国家(发票未能识别出)';

/**
 * 决定这张账单实际用哪套税率。
 * 发票上印的百分比是权威 —— 国家表会过时(芬兰、爱沙尼亚近年都调过税率),
 * 而发票印的就是当时当地真实收的税。两档都读得出才采用,否则整体回落到国家表。
 */
const ratesFrom = (
  printed: { A: string; B: string },
  country: TaxCountry | null,
): TaxRates | null => {
  try {
    return { A: bpFromPercent(printed.A), B: bpFromPercent(printed.B) };
  } catch {
    // 国家表兜底只在低税率唯一时可信。多档时(法国有 7 档,含海外省与科西嘉)
    // 「食品用哪档」推导不出来,取最低会选中 0.9% —— 宁可留空让用户选。
    if (!country || isReducedRateAmbiguous(country)) return null;
    return DEFAULT_TAX_RATES[country];
  }
};

/** 路由薄壳:IO 与 schema 校验在此,金额业务一律调 core。 */
export function createApp({
  repo,
  parser = createMockParser(),
  verifier = createUnconfiguredVerifier(),
  jwtSecret = 'dev-insecure-secret',
  fileStore = createNullStore(),
  suggester = createMockSuggester(),
  userRepo = createInMemoryUserRepo(),
  now = () => new Date(),
  mailer = createConsoleMailer(),
  verificationRequired = true,
  appBaseUrl = 'http://localhost:8081',
  keepAliveAfterMs = 20_000,
  keepAliveEveryMs = 10_000,
}: AppDeps) {
  const app = new Hono<Env>();
  app.use('*', cors());

  app.get('/health', (c) => c.json({ status: 'ok' }));

  /**
   * 取得(必要时补建)用户记录。
   * 老 token 与 OAuth/dev 登录都没有 users 行,额度又必须挂在用户上,
   * 故在此惰性补建 —— 默认 free 套餐,不影响其既有账单归属。
   */
  async function ensureUser(sub: string, email: string): Promise<User> {
    const existing = await userRepo.findById(sub);
    if (existing) return existing;
    // OAuth/dev 登录的邮箱已由身份提供方验证过,直接算已验证
    const at = now().toISOString();
    return userRepo.create({
      id: sub,
      email: normalizeEmail(email),
      passwordHash: null,
      plan: 'free',
      createdAt: at,
      emailVerifiedAt: at,
      verificationTokenHash: null,
      verificationExpiresAt: null,
    });
  }

  /** 当天(UTC)起点,每日注册名额按自然日重置。 */
  function dayStart(at: Date): string {
    return new Date(
      Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()),
    ).toISOString();
  }

  /** 今日已验证账号是否已满。未验证的注册不占名额。 */
  async function dailySignupFull(at: Date): Promise<boolean> {
    return (
      (await userRepo.countVerifiedSince(dayStart(at))) >= DAILY_SIGNUP_LIMIT
    );
  }

  /** 生成新验证令牌、写回用户、发信。返回原文仅用于发信。 */
  async function issueVerification(user: User): Promise<void> {
    const raw = newVerificationToken();
    const at = now();
    await userRepo.save({
      ...user,
      verificationTokenHash: hashVerificationToken(raw),
      verificationExpiresAt: new Date(
        at.getTime() + VERIFICATION_TTL_MS,
      ).toISOString(),
    });
    const link = `${appBaseUrl}/verify?token=${raw}`;
    await mailer.send({
      to: user.email,
      subject: 'AAbill:验证你的邮箱',
      text: `点击链接完成注册(24 小时内有效):\n${link}\n\n如果不是你本人操作,忽略这封信即可。`,
    });
  }

  /** 会话响应体:绝不外泄 passwordHash。 */
  async function sessionBody(user: User) {
    return {
      token: await issueToken({ sub: user.id, email: user.email }, jwtSecret),
      user: { sub: user.id, email: user.email, plan: user.plan },
    };
  }

  // 邮箱+密码注册。生产此前无任何可用登录方式(未配 GOOGLE_CLIENT_ID
  // 且禁开 ALLOW_DEV_LOGIN),这是第一条能真正注册进来的路径。
  app.post('/auth/register', async (c) => {
    const parsed = CredentialsSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const email = normalizeEmail(parsed.data.email);

    if (await userRepo.findByEmail(email)) {
      return c.json({ error: '该邮箱已注册,请直接登录' }, 409);
    }
    // 名额预检:满了当场告知,不让人白等一封信、点了链接才被拒
    if (await dailySignupFull(now())) {
      return c.json(
        {
          error: `今天的注册名额已满(每天 ${DAILY_SIGNUP_LIMIT} 个),请明天再来`,
        },
        429,
      );
    }
    const at = now().toISOString();
    const user = await userRepo.create({
      id: subFromEmail(email),
      email,
      passwordHash: await hashPassword(parsed.data.password),
      plan: 'free',
      createdAt: at,
      // 没有真实发信通道时直接算已验证 —— 见 verificationRequired 的说明
      emailVerifiedAt: verificationRequired ? null : at,
      verificationTokenHash: null,
      verificationExpiresAt: null,
    });
    if (!verificationRequired) {
      // 发不出去的信就别发,直接签发 JWT
      return c.json(await sessionBody(user), 201);
    }
    await issueVerification(user);
    // 202:已受理但还不能用 —— 不签发 JWT,必须先验证邮箱
    return c.json({ pendingVerification: true, email }, 202);
  });

  /**
   * 点验证链接。名额检查在这里才作准 —— 账号是在这一刻才真正可用的。
   * 名额满时**不作废**令牌:用户第二天还能用同一个链接(只要没过 24h)。
   */
  app.post('/auth/verify', async (c) => {
    const body = await c.req.json().catch(() => null);
    const raw = (body as { token?: unknown } | null)?.token;
    if (typeof raw !== 'string' || !raw) {
      return c.json({ error: '验证链接无效' }, 400);
    }
    const user = await userRepo.findByVerificationTokenHash(
      hashVerificationToken(raw),
    );
    const at = now();
    if (!user || isVerificationExpired(user.verificationExpiresAt, at)) {
      return c.json({ error: '验证链接无效或已过期,请重新发送' }, 400);
    }
    if (await dailySignupFull(at)) {
      return c.json(
        {
          error: `今天的注册名额已满(每天 ${DAILY_SIGNUP_LIMIT} 个),这个链接明天仍然有效`,
        },
        429,
      );
    }
    // 令牌一次性:验证后清空,防重放
    const verified = await userRepo.save({
      ...user,
      emailVerifiedAt: at.toISOString(),
      verificationTokenHash: null,
      verificationExpiresAt: null,
    });
    return c.json(await sessionBody(verified));
  });

  /**
   * 重发验证信。一律返回 202 —— 否则这个接口能被用来探测哪些邮箱注册过。
   * 重发会换新令牌,旧的随即失效。
   */
  app.post('/auth/resend-verification', async (c) => {
    const body = await c.req.json().catch(() => null);
    const raw = (body as { email?: unknown } | null)?.email;
    const accepted = c.json({ ok: true }, 202);
    if (typeof raw !== 'string' || !raw) return accepted;

    const user = await userRepo.findByEmail(raw);
    // 已验证的不再发:重发对它没意义,也避免被当成骚扰工具
    if (!user || user.emailVerifiedAt !== null) return accepted;
    await issueVerification(user);
    return accepted;
  });

  // 邮箱+密码登录。密码错与账号不存在必须返回**完全相同**的响应,
  // 否则接口能被用来枚举哪些邮箱已注册。
  app.post('/auth/login', async (c) => {
    const parsed = CredentialsSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const denied = c.json({ error: '邮箱或密码不正确' }, 401);

    const user = await userRepo.findByEmail(parsed.data.email);
    if (!user?.passwordHash) return denied;
    if (!(await verifyPassword(parsed.data.password, user.passwordHash))) {
      return denied;
    }
    // 密码对了才提示"待验证" —— 放在密码校验之后,才不会泄露账号是否存在
    if (user.emailVerifiedAt === null) {
      return c.json(
        { error: '邮箱还没验证,请查收验证邮件', needsVerification: true },
        403,
      );
    }
    return c.json(await sessionBody(user));
  });

  // OAuth id token → 应用 JWT(PRD §5.3)。校验交给 verifier(Google/Apple/dev)。
  app.post('/auth/session', async (c) => {
    const parsed = SessionRequestSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    let identity;
    try {
      identity = await verifier.verify(
        parsed.data.provider,
        parsed.data.idToken,
      );
    } catch (err) {
      // 只记失败原因,不记 token(排障用)
      console.warn(
        `auth/session 校验失败 (provider=${parsed.data.provider}): ${String(err)}`,
      );
      return c.json({ error: '登录校验失败' }, 401);
    }
    // OAuth/dev 登录同样补建用户行 —— 额度挂在用户上,三条登录路径必须收敛到同一处
    const record = await ensureUser(identity.sub, identity.email);
    return c.json(await sessionBody(record));
  });

  /** 读某用户本计费期的额度状态(纯读,不扣减)。 */
  async function readQuota(user: User) {
    const at = now();
    const status = quotaStatus(
      user.plan,
      await repo.countChargedSince(
        user.id,
        quotaStatus(user.plan, 0, at).periodStart.toISOString(),
      ),
      at,
    );
    return status;
  }

  // Owner 鉴权:/bills 全部路由需有效 JWT(Participant 走 /share/*,不经此)
  const requireOwner: MiddlewareHandler<Env> = async (c, next) => {
    const header = c.req.header('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const user = token ? await verifyToken(token, jwtSecret) : null;
    if (!user) return c.json({ error: '需要登录' }, 401);
    c.set('user', user);
    await next();
  };
  app.use('/bills', requireOwner);
  app.use('/bills/*', requireOwner);
  app.use('/me', requireOwner);

  // 当前用户 + 本月额度,供界面显示"本月还剩几次"。绝不返回 passwordHash。
  app.get('/me', async (c) => {
    const auth = c.get('user');
    const user = await ensureUser(auth.sub, auth.email);
    const q = await readQuota(user);
    return c.json({
      sub: user.id,
      email: user.email,
      plan: user.plan,
      quota: {
        plan: q.plan,
        limit: q.limit,
        used: q.used,
        remaining: q.remaining,
        resetsAt: q.resetsAt.toISOString(),
      },
    });
  });

  // 锁定守卫(PRD D1):锁定后 Owner 的一切修改拒绝;/lock 除外(幂等)
  app.use('/bills/:id/*', async (c, next) => {
    const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method);
    if (isWrite && !c.req.path.endsWith('/lock')) {
      const bill = await repo.get(c.req.param('id'));
      if (bill?.status === 'locked') return c.json({ error: LOCKED_MSG }, 423);
    }
    await next();
  });

  app.post('/bills', async (c) => {
    const parsed = BillCreateSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const bill: Bill = {
      id: crypto.randomUUID(),
      ownerId: c.get('user').sub,
      title: parsed.data.title,
      // 建单时通常还没看到发票 —— 留空,等识别时 AI 读出(或用户后补)
      translationLang: null,
      taxCountry: parsed.data.taxCountry ?? null,
      taxRates: parsed.data.taxCountry
        ? DEFAULT_TAX_RATES[parsed.data.taxCountry]
        : null,
      status: 'draft',
      createdAt: new Date().toISOString(),
      shareToken: crypto.randomUUID(),
      invoiceUrl: null,
      quotaChargedAt: null,
      printedTotals: null,
      items: [],
      families: [],
      claims: [],
    };
    return c.json(await repo.create(bill), 201);
  });

  app.get('/bills', async (c) => {
    const ownerId = c.get('user').sub;
    const bills = (await repo.list())
      .filter((b) => b.ownerId === ownerId)
      .map(({ id, title, taxCountry, status, createdAt }) => ({
        id,
        title,
        taxCountry,
        status,
        createdAt,
      }));
    return c.json({ bills });
  });

  /** 取自己的账单;不存在或不属于当前 owner 都当 undefined(不泄露存在性) */
  const loadBill = async (c: { get: (k: 'user') => AuthUser }, id: string) => {
    const bill = await repo.get(id);
    return bill && bill.ownerId === c.get('user').sub ? bill : undefined;
  };

  app.get('/bills/:id', async (c) => {
    const bill = await loadBill(c, c.req.param('id'));
    return bill ? c.json(bill) : c.json({ error: 'bill not found' }, 404);
  });

  app.put('/bills/:id/totals', async (c) => {
    const bill = await loadBill(c, c.req.param('id'));
    if (!bill) return c.json({ error: 'bill not found' }, 404);
    const parsed = PrintedTotalsSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    bill.printedTotals = parsed.data;
    return c.json(await repo.save(bill));
  });

  app.post('/bills/:id/items', async (c) => {
    const bill = await loadBill(c, c.req.param('id'));
    if (!bill) return c.json({ error: 'bill not found' }, 404);
    const parsed = ItemInputSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const item: Item = {
      id: crypto.randomUUID(),
      source: 'manual',
      ...parsed.data,
    };
    bill.items.push(item);
    await repo.save(bill);
    return c.json(item, 201);
  });

  app.patch('/bills/:id/items/:itemId', async (c) => {
    const bill = await loadBill(c, c.req.param('id'));
    if (!bill) return c.json({ error: 'bill not found' }, 404);
    const item = bill.items.find((i) => i.id === c.req.param('itemId'));
    if (!item) return c.json({ error: 'item not found' }, 404);
    // 必须用不带默认值的 patch schema:partial() 会给未提交字段补默认值,
    // 从而清空中文名 / 重置单位 / 取消均摊(见 bills.test 的复现用例)
    const parsed = ItemPatchSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    Object.assign(item, parsed.data);
    await repo.save(bill);
    return c.json(item);
  });

  app.delete('/bills/:id/items/:itemId', async (c) => {
    const bill = await loadBill(c, c.req.param('id'));
    if (!bill) return c.json({ error: 'bill not found' }, 404);
    const itemId = c.req.param('itemId');
    const before = bill.items.length;
    bill.items = bill.items.filter((i) => i.id !== itemId);
    if (bill.items.length === before)
      return c.json({ error: 'item not found' }, 404);
    bill.claims = bill.claims.filter((cl) => cl.itemId !== itemId);
    await repo.save(bill);
    return c.body(null, 204);
  });

  app.post('/bills/:id/families', async (c) => {
    const bill = await loadBill(c, c.req.param('id'));
    if (!bill) return c.json({ error: 'bill not found' }, 404);
    const parsed = (await c.req.json().catch(() => null)) as {
      name?: unknown;
    } | null;
    if (
      !parsed ||
      typeof parsed.name !== 'string' ||
      parsed.name.length === 0
    ) {
      return c.json({ error: 'name 不能为空' }, 400);
    }
    const family = {
      id: crypto.randomUUID(),
      name: parsed.name,
      sortOrder: bill.families.length,
      accessCode: genAccessCode(bill),
    };
    bill.families.push(family);
    await repo.save(bill);
    return c.json(family, 201);
  });

  app.delete('/bills/:id/families/:familyId', async (c) => {
    const bill = await loadBill(c, c.req.param('id'));
    if (!bill) return c.json({ error: 'bill not found' }, 404);
    const familyId = c.req.param('familyId');
    const before = bill.families.length;
    bill.families = bill.families.filter((f) => f.id !== familyId);
    if (bill.families.length === before)
      return c.json({ error: 'family not found' }, 404);
    bill.claims = bill.claims.filter((cl) => cl.familyId !== familyId);
    await repo.save(bill);
    return c.body(null, 204);
  });

  // ---- Participant(免登录,凭 share_token;只能读账单、写 claims)----

  /** 输入口令前的最小首屏:只给标题/状态/有无家庭,不泄露条目、别家、口令 */
  app.get('/share/:token', async (c) => {
    const bill = await repo.getByToken(c.req.param('token'));
    if (!bill) return c.json({ error: 'share link 无效' }, 404);
    return c.json({
      title: bill.title,
      status: bill.status,
      hasFamilies: bill.families.length > 0,
    });
  });

  /** 凭口令进入自己那家:返回 family-scoped 视图(只见自己 + 每件剩余可领) */
  app.post('/share/:token/enter', async (c) => {
    const bill = await repo.getByToken(c.req.param('token'));
    if (!bill) return c.json({ error: 'share link 无效' }, 404);
    const parsed = EnterFamilySchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const family = bill.families.find((f) => f.accessCode === parsed.data.code);
    // 口令不对一律 403,不区分"账单存在但口令错" —— 不给暴力者任何信号
    if (!family) return c.json({ error: '口令不正确' }, 403);
    return c.json(familyView(bill, family));
  });

  // 拍照认领建议(PRD 二期 PRO):只返回建议,不直接写 claims —— 由用户确认后再认领
  app.post('/share/:token/suggest-claims', async (c) => {
    const bill = await repo.getByToken(c.req.param('token'));
    if (!bill) return c.json({ error: 'share link 无效' }, 404);
    if (bill.status === 'locked')
      return c.json({ error: '账单已锁定,认领不可再修改' }, 423);
    const parsed = ParseBodySchema.extend({
      code: AccessCodeSchema,
    }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    // 拍照认领也需口令 —— 否则持分享链接者能拿到商品列表,破坏"只看自己"
    if (!bill.families.some((f) => f.accessCode === parsed.data.code))
      return c.json({ error: '口令不正确' }, 403);

    // 均摊商品由全部家庭平分,不参与认领,故不作候选。
    // 候选必须带重量/件数与单价:同名商品(如 8 块牛肉)只能靠重量区分。
    const candidates = bill.items
      .filter((i) => !i.isShared)
      .map((i) => {
        const units = claimableUnits(i.qtyMilli);
        const isWeight = units === 1 && i.qtyMilli % 1000 !== 0;
        return {
          id: i.id,
          name: i.name,
          nameTranslated: i.nameTranslated,
          qtyLabel: isWeight
            ? `${decimalOf(i.qtyMilli)} ${i.unit}`
            : `${units} 件`,
          priceLabel: isWeight
            ? `${decimalOf(i.unitPriceMilli)} €/${i.unit}`
            : `${decimalOf(i.unitPriceMilli)} €/件`,
        };
      });

    try {
      const suggestedItemIds = await suggester.suggestItems({
        fileBase64: parsed.data.fileBase64,
        mimeType: parsed.data.mimeType,
        candidates,
      });
      return c.json({ suggestedItemIds });
    } catch (err) {
      return c.json({ error: `识别失败: ${String(err)}` }, 502);
    }
  });

  /**
   * 批量提交某家庭的认领:整体替换该家庭在本账单的所有认领。
   * 校验 portion(件数)之和不超过商品件数;超量返回 409 并逐项说明,
   * 用于"朋友先领了、我再领就超了"的并发场景。
   */
  app.put('/share/:token/claims/batch', async (c) => {
    const bill = await repo.getByToken(c.req.param('token'));
    if (!bill) return c.json({ error: 'share link 无效' }, 404);
    if (bill.status === 'locked')
      return c.json({ error: '账单已锁定,认领不可再修改' }, 423);
    const parsed = ClaimBatchSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const { code, claims } = parsed.data;
    // 家庭由口令解析(不再信客户端传的 familyId)—— 口令不对就无法冒充任何家
    const family = bill.families.find((f) => f.accessCode === code);
    if (!family) return c.json({ error: '口令不正确' }, 403);
    const familyId = family.id;

    const conflicts: Array<{
      itemId: string;
      itemName: string;
      requested: number;
      available: number;
      claimedByOthers: number;
    }> = [];
    for (const { itemId, portion } of claims) {
      const item = bill.items.find((i) => i.id === itemId);
      if (!item) return c.json({ error: `item not found: ${itemId}` }, 404);
      if (item.isShared)
        return c.json({ error: '均摊商品由全部家庭平分,无需认领' }, 409);
      // 只和「别家」的认领相加:重新提交自己的认领是替换,不是累加
      const available =
        claimableUnits(item.qtyMilli) - claimedByOthers(bill, itemId, familyId);
      if (portion > available) {
        conflicts.push({
          itemId,
          itemName: item.name,
          requested: portion,
          available,
          claimedByOthers: claimedByOthers(bill, itemId, familyId),
        });
      }
    }
    if (conflicts.length > 0) {
      return c.json(
        { error: '有商品认领数量超出剩余可认领量', conflicts },
        409,
      );
    }

    const now = new Date().toISOString();
    bill.claims = [
      ...bill.claims.filter((cl) => cl.familyId !== familyId),
      ...claims.map(({ itemId, portion }) => ({
        id: crypto.randomUUID(),
        itemId,
        familyId,
        portion,
        updatedAt: now,
      })),
    ];
    await repo.save(bill);
    return c.json({ claims: bill.claims });
  });

  // 单条认领端点已废弃:前端统一走 /claims/batch(整体替换,凭口令定位家庭)

  app.put('/bills/:id/tax-country', async (c) => {
    const bill = await loadBill(c, c.req.param('id'));
    if (!bill) return c.json({ error: 'bill not found' }, 404);
    const parsed = TaxCountrySetSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);
    const { taxCountry, reducedRateBp } = parsed.data;
    const options = reducedRateOptions(taxCountry);
    if (reducedRateBp === undefined && isReducedRateAmbiguous(taxCountry)) {
      return c.json(
        {
          error: `${taxCountry} 有多档低税率,请指明食品适用哪一档`,
          reducedRateOptions: options,
        },
        400,
      );
    }
    if (reducedRateBp !== undefined && !options.includes(reducedRateBp)) {
      return c.json(
        {
          error: `${taxCountry} 没有这一档低税率`,
          reducedRateOptions: options,
        },
        400,
      );
    }
    bill.taxCountry = taxCountry;
    // 人工选国家是显式意图,税率随之改用该国的表值
    bill.taxRates = {
      A: DEFAULT_TAX_RATES[taxCountry].A,
      B: reducedRateBp ?? DEFAULT_TAX_RATES[taxCountry].B,
    };
    return c.json(await repo.save(bill));
  });

  app.post('/bills/:id/parse', async (c) => {
    const bill = await loadBill(c, c.req.param('id'));
    if (!bill) return c.json({ error: 'bill not found' }, 404);
    const parsed = ParseBodySchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success) return c.json({ error: parsed.error.issues }, 400);

    // 额度闸门:只拦**首次**识别。已扣过额度的账单可无限重识别(拍糊了重试不受罚)。
    // 检查放在调用 AI 之前 —— 超限就不该产生 OpenAI 费用。
    const auth = c.get('user');
    const user = await ensureUser(auth.sub, auth.email);
    const isFirstParse = bill.quotaChargedAt === null;
    if (isFirstParse) {
      const q = await readQuota(user);
      if (!q.canConsume) {
        return c.json(
          {
            error: `本月 AI 识别额度已用完(${q.used}/${q.limit})`,
            quota: {
              plan: q.plan,
              limit: q.limit,
              used: q.used,
              remaining: q.remaining,
              resetsAt: q.resetsAt.toISOString(),
            },
          },
          402,
        );
      }
    }

    // AI 调用可能超过 Heroku 的 30s 路由超时(新模型 22~34s),交给保活包装
    const work = async (): Promise<Outcome> => {
      let receipt;
      try {
        receipt = await parser.parseReceipt(parsed.data);
      } catch (err) {
        // 识别失败不扣额度:钱没花出结果,不该记在用户头上
        return { status: 502, body: { error: `识别失败: ${String(err)}` } };
      }

      // 识别成功才落扣减标记
      if (isFirstParse) bill.quotaChargedAt = now().toISOString();

      // 存原始发票供回看(PRD §5.4)。存储失败不阻断识别 —— 存图是次要功能。
      try {
        const url = await fileStore.save(parsed.data);
        if (url) bill.invoiceUrl = url;
      } catch (err) {
        console.warn('发票存储失败(继续识别):', String(err));
      }

      // AI 输出的十进制字符串在此边界统一转整数(ADR 0003);
      // 印刷行总额存 printedLineNetCents,validate 可 0 差额对账。
      const aiItems: Item[] = receipt.items.map((it) => ({
        id: crypto.randomUUID(),
        source: 'ai',
        name: it.name,
        nameTranslated: it.nameTranslated,
        qtyMilli: toMilli(it.qty),
        unit: it.unit,
        unitPriceMilli: toMilli(it.unitPriceNet),
        printedLineNetCents: toCents(it.lineNet),
        taxClass: it.taxClass,
        isShared: false,
      }));
      bill.items = [...bill.items.filter((i) => i.source !== 'ai'), ...aiItems];
      bill.translationLang = parsed.data.lang;
      // 税制:AI 读出即用,但**不覆盖**已确定的值 —— 人工设定优先于重新识别
      if (
        bill.taxCountry === null &&
        receipt.detectedTaxCountry !== 'UNKNOWN'
      ) {
        bill.taxCountry = receipt.detectedTaxCountry;
      }
      // 税率:发票印刷值优先,读不出回落到国家表。国家读不出但税率读得出也能算钱。
      bill.taxRates = ratesFrom(receipt.detectedRates, bill.taxCountry);
      bill.printedTotals = {
        netCents: toCents(receipt.totals.net),
        vatByClass: {
          A: toCents(receipt.totals.vatA),
          B: toCents(receipt.totals.vatB),
        },
        grossCents: toCents(receipt.totals.gross),
      };
      return { status: 200, body: await repo.save(bill) };
    };
    return withKeepAlive(work(), keepAliveAfterMs, keepAliveEveryMs);
  });

  app.post('/bills/:id/lock', async (c) => {
    const bill = await loadBill(c, c.req.param('id'));
    if (!bill) return c.json({ error: 'bill not found' }, 404);
    if (bill.taxRates === null) return c.json({ error: NO_TAX_MSG }, 409);
    if (bill.families.length === 0 || bill.items.length === 0) {
      return c.json({ error: '账单尚未就绪(需先添加家庭与条目)' }, 409);
    }
    const unclaimed = unclaimedNames(bill);
    if (unclaimed.length > 0) {
      return c.json(
        { error: `尚有未认领商品: ${unclaimed.join('、')}`, unclaimed },
        409,
      );
    }
    bill.status = 'locked';
    return c.json(await repo.save(bill));
  });

  app.get('/bills/:id/settlement', async (c) => {
    const bill = await loadBill(c, c.req.param('id'));
    if (!bill) return c.json({ error: 'bill not found' }, 404);
    if (bill.taxRates === null) return c.json({ error: NO_TAX_MSG }, 409);
    // 尚未就绪(无家庭或无条目)→ 409;详情页会据此隐藏汇总,不能让 core.settle 抛错 500
    if (bill.families.length === 0 || bill.items.length === 0) {
      return c.json({ error: '账单尚未就绪(需先添加家庭与条目)' }, 409);
    }
    const unclaimed = unclaimedNames(bill);
    if (unclaimed.length > 0) {
      return c.json(
        { error: `尚有未认领商品: ${unclaimed.join('、')}`, unclaimed },
        409,
      );
    }
    const result = settle({
      items: bill.items.map((i) => ({
        name: i.name,
        qtyMilli: i.qtyMilli,
        unitPriceMilli: i.unitPriceMilli,
        taxClass: i.taxClass,
        ...(i.printedLineNetCents !== undefined && {
          printedLineNetCents: i.printedLineNetCents,
        }),
        ...(i.isShared
          ? { isShared: true }
          : {
              claims: bill.claims
                .filter((cl) => cl.itemId === i.id)
                .map((cl) => ({ familyId: cl.familyId, portion: cl.portion })),
            }),
      })),
      families: bill.families.map((f) => f.id),
      rates: bill.taxRates,
    });
    const nameById = new Map(bill.families.map((f) => [f.id, f.name]));
    return c.json({
      families: result.families.map((f) => ({
        ...f,
        name: nameById.get(f.familyId) ?? f.familyId,
      })),
      totals: result.totals,
    });
  });

  app.get('/bills/:id/validate', async (c) => {
    const bill = await loadBill(c, c.req.param('id'));
    if (!bill) return c.json({ error: 'bill not found' }, 404);
    if (bill.taxRates === null) return c.json({ error: NO_TAX_MSG }, 409);
    if (!bill.printedTotals)
      return c.json({ error: '尚未录入发票印刷合计' }, 409);
    const result = validate({
      items: bill.items.map((i) => ({
        qtyMilli: i.qtyMilli,
        unitPriceMilli: i.unitPriceMilli,
        taxClass: i.taxClass,
        ...(i.printedLineNetCents !== undefined && {
          printedLineNetCents: i.printedLineNetCents,
        }),
      })),
      rates: bill.taxRates,
      printed: bill.printedTotals,
    });
    return c.json(result);
  });

  return app;
}
