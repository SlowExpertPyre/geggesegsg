import { db } from "@/db";
import {
  users,
  referralLinks,
  purchases,
  earnings,
  botLogs,
  orders,
  products,
  userStates,
  coupons,
  botSettings,
  referralBalances,
  withdrawalRequests,
} from "@/db/schema";
import { eq, sql, desc, and } from "drizzle-orm";

// ─── Пользователи ──────────────────────────────────────────────────────────────
export async function getOrCreateUser(
  telegramId: number,
  username?: string,
  firstName?: string,
  lastName?: string,
  referralCode?: string
) {
  const existing = await db
    .select()
    .from(users)
    .where(eq(users.telegramId, telegramId))
    .limit(1);

  if (existing.length > 0) {
    await db
      .update(users)
      .set({ username, firstName, lastName })
      .where(eq(users.telegramId, telegramId));
    return existing[0];
  }

  let referredBy: number | undefined;
  if (referralCode) {
    const link = await db
      .select()
      .from(referralLinks)
      .where(eq(referralLinks.code, referralCode))
      .limit(1);
    if (link.length > 0 && link[0].ownerId !== telegramId) {
      referredBy = link[0].ownerId;
      await db
        .update(referralLinks)
        .set({ referredCount: sql`${referralLinks.referredCount} + 1` })
        .where(eq(referralLinks.code, referralCode));
    }
  }

  const [newUser] = await db
    .insert(users)
    .values({ telegramId, username, firstName, lastName, referredBy })
    .returning();

  const code = username ?? `user${telegramId}`;
  const existingCode = await db
    .select()
    .from(referralLinks)
    .where(eq(referralLinks.code, code))
    .limit(1);

  if (existingCode.length === 0) {
    await db.insert(referralLinks).values({
      ownerId: telegramId,
      ownerUsername: username,
      code,
    });
  }

  await ensureEarningsRow(telegramId, username, firstName);
  await ensureReferralBalanceRow(telegramId, username, firstName);
  await logAction(telegramId, username, "JOIN", referredBy ? `via ${referralCode}` : "organic");
  return newUser;
}

export async function getUserByTelegramId(telegramId: number) {
  const rows = await db
    .select()
    .from(users)
    .where(eq(users.telegramId, telegramId))
    .limit(1);
  return rows[0] ?? null;
}

// ─── Реферальные ссылки ────────────────────────────────────────────────────────
export async function getReferralLink(telegramId: number) {
  const rows = await db
    .select()
    .from(referralLinks)
    .where(eq(referralLinks.ownerId, telegramId))
    .limit(1);
  return rows[0] ?? null;
}

export async function getAllReferralLinksWithStats() {
  return db
    .select()
    .from(referralLinks)
    .orderBy(desc(referralLinks.referredCount));
}

export async function incrementLinkClick(code: string) {
  await db
    .update(referralLinks)
    .set({ clickCount: sql`${referralLinks.clickCount} + 1` })
    .where(eq(referralLinks.code, code));
}

// ─── Товары ───────────────────────────────────────────────────────────────────
export async function getActiveProducts() {
  return db
    .select()
    .from(products)
    .where(eq(products.isActive, true))
    .orderBy(products.id);
}

export async function getProductById(id: number) {
  const rows = await db.select().from(products).where(eq(products.id, id)).limit(1);
  return rows[0] ?? null;
}

export async function createProduct(data: {
  name: string;
  description?: string | null;
  price: number;
  productType: string;
  channelId?: string;
  digitalContent?: string;
}) {
  const [p] = await db
    .insert(products)
    .values({
      name: data.name,
      description: data.description ?? null,
      price: data.price.toString(),
      productType: data.productType,
      channelId: data.channelId,
      digitalContent: data.digitalContent,
    })
    .returning();
  return p;
}

export async function updateProduct(id: number, data: Record<string, unknown>) {
  await db.update(products).set(data).where(eq(products.id, id));
}

export async function deleteProduct(id: number) {
  await db.update(products).set({ isActive: false }).where(eq(products.id, id));
}

// ─── Купоны ──────────────────────────────────────────────────────────────────
export async function getCouponByCode(code: string) {
  const rows = await db
    .select()
    .from(coupons)
    .where(eq(coupons.code, code.toUpperCase()))
    .limit(1);
  return rows[0] ?? null;
}

export async function validateCoupon(
  code: string,
  productId?: number
): Promise<{ valid: boolean; coupon?: typeof coupons.$inferSelect; error?: string }> {
  const coupon = await getCouponByCode(code);
  if (!coupon) return { valid: false, error: "Купон не найден" };
  if (!coupon.isActive) return { valid: false, error: "Купон деактивирован" };
  if (coupon.expiresAt && new Date() > coupon.expiresAt) {
    return { valid: false, error: "Купон истёк" };
  }

  // Проверка по типу лимита
  if (coupon.limitType === "activations") {
    if (coupon.usageLimit > 0 && coupon.usageCount >= coupon.usageLimit) {
      return { valid: false, error: "Купон исчерпан (лимит активаций)" };
    }
  } else if (coupon.limitType === "time") {
    if (!coupon.expiresAt) {
      return { valid: false, error: "Купон без срока действия" };
    }
    if (new Date() > coupon.expiresAt) {
      return { valid: false, error: "Купон истёк по времени" };
    }
  } else if (coupon.limitType === "amount") {
    const maxAmt = parseFloat(coupon.maxDiscountAmount.toString());
    const usedAmt = parseFloat(coupon.totalDiscountUsed.toString());
    if (maxAmt > 0 && usedAmt >= maxAmt) {
      return { valid: false, error: "Купон исчерпан (лимит суммы)" };
    }
  }

  // Проверка применимых товаров
  if (productId && coupon.productIds) {
    const allowedIds = coupon.productIds as number[];
    if (allowedIds.length > 0 && !allowedIds.includes(productId)) {
      return { valid: false, error: "Купон не применяется к данному товару" };
    }
  }

  return { valid: true, coupon };
}

export async function useCoupon(code: string, discountAmount = 0) {
  await db
    .update(coupons)
    .set({
      usageCount: sql`${coupons.usageCount} + 1`,
      totalDiscountUsed: sql`${coupons.totalDiscountUsed} + ${discountAmount}`,
    })
    .where(eq(coupons.code, code.toUpperCase()));
}

export async function createCoupon(data: {
  code: string;
  discountType?: string;
  discountPercent?: number;
  discountFixed?: number;
  limitType?: string;
  usageLimit?: number;
  maxDiscountAmount?: number;
  productIds?: number[];
  expiresAt?: Date;
}) {
  const [c] = await db
    .insert(coupons)
    .values({
      code: data.code.toUpperCase(),
      discountType: data.discountType ?? "percent",
      discountPercent: data.discountPercent ?? 0,
      discountFixed: (data.discountFixed ?? 0).toString(),
      limitType: data.limitType ?? "activations",
      usageLimit: data.usageLimit ?? 0,
      maxDiscountAmount: (data.maxDiscountAmount ?? 0).toString(),
      productIds: data.productIds ?? null,
      expiresAt: data.expiresAt,
    })
    .returning();
  return c;
}

export async function getAllCoupons() {
  return db.select().from(coupons).orderBy(desc(coupons.createdAt));
}

export async function deactivateCoupon(id: number) {
  await db.update(coupons).set({ isActive: false }).where(eq(coupons.id, id));
}

// Считает сумму скидки для купона
export function calcDiscount(
  coupon: typeof coupons.$inferSelect,
  baseAmount: number
): number {
  if (coupon.discountType === "fixed") {
    const fixed = parseFloat(coupon.discountFixed.toString());
    return Math.min(fixed, baseAmount);
  }
  return +(baseAmount * (coupon.discountPercent / 100)).toFixed(2);
}

// ─── Заказы ──────────────────────────────────────────────────────────────────
export async function createOrder(data: {
  buyerTelegramId: number;
  productId: number;
  amount: number;
  paymentMethod: string;
  externalPaymentId?: string;
  couponCode?: string;
  discountPercent?: number;
  discountAmount?: number;
}) {
  const buyer = await getUserByTelegramId(data.buyerTelegramId);
  const referrerTelegramId = buyer?.referredBy ?? null;
  const commission = +(data.amount * 0.1).toFixed(2);

  const [order] = await db
    .insert(orders)
    .values({
      buyerTelegramId: data.buyerTelegramId,
      referrerTelegramId,
      productId: data.productId,
      amount: data.amount.toString(),
      commission: commission.toString(),
      paymentMethod: data.paymentMethod,
      status: "pending",
      externalPaymentId: data.externalPaymentId,
      couponCode: data.couponCode,
      discountPercent: data.discountPercent ?? 0,
      discountAmount: (data.discountAmount ?? 0).toString(),
    })
    .returning();

  return order;
}

export async function getOrderByExternalId(externalId: string) {
  const rows = await db
    .select()
    .from(orders)
    .where(eq(orders.externalPaymentId, externalId))
    .limit(1);
  return rows[0] ?? null;
}

export async function getOrderById(id: number) {
  const rows = await db.select().from(orders).where(eq(orders.id, id)).limit(1);
  return rows[0] ?? null;
}

export async function markOrderPaid(orderId: number, deliveredLink?: string) {
  await db
    .update(orders)
    .set({
      status: "paid",
      paidAt: new Date(),
      deliveredLink: deliveredLink ?? null,
    })
    .where(eq(orders.id, orderId));
}

export async function getRecentOrders(limit = 20) {
  return db.select().from(orders).orderBy(desc(orders.createdAt)).limit(limit);
}

// ─── НОВОЕ: Динамический процент комиссии ─────────────────────────────────────
// Базовый процент: 40%
// После 5000₽ суммарных покупок рефералов → 50%
// Каждые 1000₽ свыше 5000 → +1%
// Пример: 5000₽ → 50%, 6000₽ → 51%, 7000₽ → 52% и т.д.
export function calcDynamicCommissionPercent(totalRefPurchases: number): number {
  const BASE_THRESHOLD = 5000; // порог для повышения с 40% до 50%
  const BASE_PERCENT = 40;
  const BOOST_PERCENT = 50; // процент после достижения порога
  const PER_1000 = 1000; // каждые 1000₽ сверх порога

  if (totalRefPurchases < BASE_THRESHOLD) {
    return BASE_PERCENT;
  }

  const extraThousands = Math.floor((totalRefPurchases - BASE_THRESHOLD) / PER_1000);
  return BOOST_PERCENT + extraThousands;
}

// ─── Баланс рефералов ─────────────────────────────────────────────────────────
export async function ensureReferralBalanceRow(
  telegramId: number,
  username?: string,
  firstName?: string
) {
  await db
    .insert(referralBalances)
    .values({
      telegramId,
      username,
      firstName,
      balanceRub: "0",
      totalRefPurchases: "0",
      commissionPercent: "40",
      totalWithdrawn: "0",
    })
    .onConflictDoUpdate({
      target: referralBalances.telegramId,
      set: { username, firstName },
    });
}

export async function getReferralBalance(telegramId: number) {
  const rows = await db
    .select()
    .from(referralBalances)
    .where(eq(referralBalances.telegramId, telegramId))
    .limit(1);
  return rows[0] ?? null;
}

// ─── Покупки / начисления ─────────────────────────────────────────────────────
export async function recordPurchase(
  buyerTelegramId: number,
  amount: number,
  description?: string
) {
  const buyer = await getUserByTelegramId(buyerTelegramId);
  const referrerTelegramId = buyer?.referredBy ?? null;

  // Получаем текущий процент комиссии реферера
  let commissionPercent = 40;
  let referralBalance = null;

  if (referrerTelegramId) {
    await ensureReferralBalanceRow(referrerTelegramId);
    referralBalance = await getReferralBalance(referrerTelegramId);
    if (referralBalance) {
      commissionPercent = calcDynamicCommissionPercent(
        parseFloat(referralBalance.totalRefPurchases.toString())
      );
    }
  }

  const commission = +(amount * (commissionPercent / 100)).toFixed(2);

  const [purchase] = await db
    .insert(purchases)
    .values({
      buyerTelegramId,
      referrerTelegramId,
      amount: amount.toString(),
      commission: commission.toString(),
      description,
    })
    .returning();

  if (referrerTelegramId) {
    // Обновляем таблицу earnings (для лидерборда)
    await db
      .insert(earnings)
      .values({
        telegramId: referrerTelegramId,
        totalEarned: commission.toString(),
      })
      .onConflictDoUpdate({
        target: earnings.telegramId,
        set: {
          totalEarned: sql`${earnings.totalEarned} + ${commission}`,
          updatedAt: sql`now()`,
        },
      });

    // Обновляем реферальный баланс
    const newTotalRefPurchases =
      parseFloat(referralBalance?.totalRefPurchases?.toString() ?? "0") + amount;
    const newCommissionPercent = calcDynamicCommissionPercent(newTotalRefPurchases);

    await db
      .insert(referralBalances)
      .values({
        telegramId: referrerTelegramId,
        balanceRub: commission.toString(),
        totalRefPurchases: amount.toString(),
        commissionPercent: newCommissionPercent.toString(),
        totalWithdrawn: "0",
      })
      .onConflictDoUpdate({
        target: referralBalances.telegramId,
        set: {
          balanceRub: sql`${referralBalances.balanceRub} + ${commission}`,
          totalRefPurchases: sql`${referralBalances.totalRefPurchases} + ${amount}`,
          commissionPercent: newCommissionPercent.toString(),
          updatedAt: sql`now()`,
        },
      });
  }

  return { purchase, commission, referrerTelegramId, commissionPercent };
}

// ─── Лидерборд ───────────────────────────────────────────────────────────────
export async function getTopEarners(limit = 5) {
  return db
    .select()
    .from(earnings)
    .orderBy(desc(earnings.totalEarned))
    .limit(limit);
}

export async function getEarningsByTelegramId(telegramId: number) {
  const rows = await db
    .select()
    .from(earnings)
    .where(eq(earnings.telegramId, telegramId))
    .limit(1);
  return rows[0] ?? null;
}

// Получить место пользователя в лидерборде по сумме покупок рефералов
export async function getUserLeaderboardRank(telegramId: number): Promise<number> {
  const result = await db.execute(
    sql`SELECT COUNT(*) + 1 as rank 
        FROM referral_balances 
        WHERE total_ref_purchases > (
          SELECT COALESCE(total_ref_purchases, 0) 
          FROM referral_balances 
          WHERE telegram_id = ${telegramId}
        )`
  );
  const row = result.rows[0] as { rank: string };
  return parseInt(row?.rank ?? "1");
}

// Топ-5 по покупкам рефералов (для лидерборда в /profile)
export async function getTopByRefPurchases(limit = 5) {
  return db
    .select()
    .from(referralBalances)
    .orderBy(desc(referralBalances.totalRefPurchases))
    .limit(limit);
}

// ─── Заявки на вывод ──────────────────────────────────────────────────────────
export async function createWithdrawalRequest(data: {
  telegramId: number;
  username?: string;
  firstName?: string;
  amountRub: number;
  amountUsdt: number;
  rateUsed: number;
}) {
  // Проверяем, нет ли уже pending заявки
  const pendingRows = await db
    .select()
    .from(withdrawalRequests)
    .where(
      and(
        eq(withdrawalRequests.telegramId, data.telegramId),
        eq(withdrawalRequests.status, "pending")
      )
    )
    .limit(1);

  if (pendingRows.length > 0) {
    return { success: false, error: "У вас уже есть активная заявка на вывод" };
  }

  // Проверяем баланс
  const balance = await getReferralBalance(data.telegramId);
  const currentBalance = parseFloat(balance?.balanceRub?.toString() ?? "0");

  if (currentBalance < data.amountRub) {
    return { success: false, error: "Недостаточно средств на балансе" };
  }

  // Списываем с баланса (замораживаем)
  await db
    .update(referralBalances)
    .set({
      balanceRub: sql`${referralBalances.balanceRub} - ${data.amountRub}`,
      updatedAt: sql`now()`,
    })
    .where(eq(referralBalances.telegramId, data.telegramId));

  const [request] = await db
    .insert(withdrawalRequests)
    .values({
      telegramId: data.telegramId,
      username: data.username,
      firstName: data.firstName,
      amountRub: data.amountRub.toString(),
      amountUsdt: data.amountUsdt.toString(),
      rateUsed: data.rateUsed.toString(),
      status: "pending",
    })
    .returning();

  return { success: true, request };
}

export async function getPendingWithdrawals() {
  return db
    .select()
    .from(withdrawalRequests)
    .where(eq(withdrawalRequests.status, "pending"))
    .orderBy(withdrawalRequests.createdAt);
}

export async function getAllWithdrawals(limit = 50) {
  return db
    .select()
    .from(withdrawalRequests)
    .orderBy(desc(withdrawalRequests.createdAt))
    .limit(limit);
}

export async function processWithdrawal(
  requestId: number,
  status: "paid" | "rejected",
  cryptoCheckToken?: string,
  adminNote?: string
) {
  const rows = await db
    .select()
    .from(withdrawalRequests)
    .where(eq(withdrawalRequests.id, requestId))
    .limit(1);

  const request = rows[0];
  if (!request) return null;

  await db
    .update(withdrawalRequests)
    .set({
      status,
      cryptoCheckToken: cryptoCheckToken ?? null,
      adminNote: adminNote ?? null,
      processedAt: new Date(),
    })
    .where(eq(withdrawalRequests.id, requestId));

  // Если отклонена — возвращаем средства на баланс
  if (status === "rejected") {
    await db
      .update(referralBalances)
      .set({
        balanceRub: sql`${referralBalances.balanceRub} + ${request.amountRub}`,
        updatedAt: sql`now()`,
      })
      .where(eq(referralBalances.telegramId, request.telegramId));
  }

  // Если оплачена — обновляем totalWithdrawn
  if (status === "paid") {
    await db
      .update(referralBalances)
      .set({
        totalWithdrawn: sql`${referralBalances.totalWithdrawn} + ${request.amountRub}`,
        updatedAt: sql`now()`,
      })
      .where(eq(referralBalances.telegramId, request.telegramId));
  }

  return request;
}

export async function getUserWithdrawals(telegramId: number, limit = 10) {
  return db
    .select()
    .from(withdrawalRequests)
    .where(eq(withdrawalRequests.telegramId, telegramId))
    .orderBy(desc(withdrawalRequests.createdAt))
    .limit(limit);
}

// ─── Статистика ───────────────────────────────────────────────────────────────
export async function getTotalStats() {
  const [userCount] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(users);
  const [linkCount] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(referralLinks);
  const [purchaseStats] = await db
    .select({
      count: sql<number>`count(*)::int`,
      total: sql<string>`coalesce(sum(amount),0)::text`,
      commissions: sql<string>`coalesce(sum(commission),0)::text`,
    })
    .from(purchases);
  const [orderStats] = await db
    .select({
      count: sql<number>`count(*)::int`,
      total: sql<string>`coalesce(sum(amount),0)::text`,
    })
    .from(orders)
    .where(eq(orders.status, "paid"));
  const [earningsStats] = await db
    .select({
      total: sql<string>`coalesce(sum(total_earned),0)::text`,
    })
    .from(earnings);
  const [pendingWithdrawals] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(withdrawalRequests)
    .where(eq(withdrawalRequests.status, "pending"));

  return {
    users: userCount.count,
    links: linkCount.count,
    purchases: purchaseStats.count,
    totalRevenue: purchaseStats.total,
    totalCommissions: purchaseStats.commissions,
    totalPaidOut: earningsStats.total,
    paidOrders: orderStats.count,
    ordersRevenue: orderStats.total,
    pendingWithdrawals: pendingWithdrawals.count,
  };
}

export async function getAllUsers() {
  return db.select().from(users).orderBy(desc(users.joinedAt));
}

export async function getRecentPurchases(limit = 20) {
  return db
    .select()
    .from(purchases)
    .orderBy(desc(purchases.createdAt))
    .limit(limit);
}

export async function getUserDetailedStats(telegramId: number) {
  const user = await getUserByTelegramId(telegramId);
  if (!user) return null;

  const link = await getReferralLink(telegramId);
  const earned = await getEarningsByTelegramId(telegramId);
  const balance = await getReferralBalance(telegramId);

  const [refPurchaseStats] = await db
    .select({
      count: sql<number>`count(*)::int`,
      total: sql<string>`coalesce(sum(amount),0)::text`,
    })
    .from(purchases)
    .where(eq(purchases.referrerTelegramId, telegramId));

  const [ownPurchaseStats] = await db
    .select({
      count: sql<number>`count(*)::int`,
      total: sql<string>`coalesce(sum(amount),0)::text`,
    })
    .from(purchases)
    .where(eq(purchases.buyerTelegramId, telegramId));

  const [ownOrderStats] = await db
    .select({
      count: sql<number>`count(*)::int`,
      total: sql<string>`coalesce(sum(amount),0)::text`,
    })
    .from(orders)
    .where(
      and(
        eq(orders.buyerTelegramId, telegramId),
        eq(orders.status, "paid")
      )
    );

  const rank = await getUserLeaderboardRank(telegramId);
  const commissionPercent = calcDynamicCommissionPercent(
    parseFloat(balance?.totalRefPurchases?.toString() ?? "0")
  );

  return {
    user,
    link,
    totalEarned: earned?.totalEarned ?? "0",
    refPurchases: refPurchaseStats.count,
    refRevenue: refPurchaseStats.total,
    ownPurchases: ownPurchaseStats.count,
    ownSpent: ownPurchaseStats.total,
    ownOrders: ownOrderStats.count,
    ownOrdersTotal: ownOrderStats.total,
    balance: balance?.balanceRub ?? "0",
    totalRefPurchases: balance?.totalRefPurchases ?? "0",
    totalWithdrawn: balance?.totalWithdrawn ?? "0",
    commissionPercent,
    rank,
  };
}

// Публичные данные профиля по telegramId
export async function getPublicProfile(telegramId: number) {
  const user = await getUserByTelegramId(telegramId);
  if (!user) return null;

  const link = await getReferralLink(telegramId);
  const balance = await getReferralBalance(telegramId);

  const [refPurchaseStats] = await db
    .select({
      count: sql<number>`count(*)::int`,
      total: sql<string>`coalesce(sum(amount),0)::text`,
    })
    .from(purchases)
    .where(eq(purchases.referrerTelegramId, telegramId));

  // Количество уникальных рефералов, сделавших покупку
  const [uniqueBuyers] = await db
    .select({
      count: sql<number>`count(distinct buyer_telegram_id)::int`,
    })
    .from(purchases)
    .where(eq(purchases.referrerTelegramId, telegramId));

  const rank = await getUserLeaderboardRank(telegramId);
  const totalRefPurchases = parseFloat(balance?.totalRefPurchases?.toString() ?? "0");
  const commissionPercent = calcDynamicCommissionPercent(totalRefPurchases);

  // Следующий порог для повышения процента
  let nextThreshold = 5000;
  let nextPercent = 50;
  if (totalRefPurchases >= 5000) {
    const step = Math.floor((totalRefPurchases - 5000) / 1000);
    nextThreshold = 5000 + (step + 1) * 1000;
    nextPercent = 50 + step + 1;
  }

  return {
    telegramId,
    username: user.username,
    firstName: user.firstName,
    lastName: user.lastName,
    joinedAt: user.joinedAt,
    referralCode: link?.code ?? null,
    clickCount: link?.clickCount ?? 0,
    referredCount: link?.referredCount ?? 0,
    refPurchasesCount: refPurchaseStats.count,
    refRevenue: refPurchaseStats.total,
    uniqueBuyers: uniqueBuyers.count,
    commissionPercent,
    nextThreshold,
    nextPercent,
    totalRefPurchases,
    rank,
  };
}

// ─── FSM ─────────────────────────────────────────────────────────────────────
export async function getUserState(telegramId: number) {
  const rows = await db
    .select()
    .from(userStates)
    .where(eq(userStates.telegramId, telegramId))
    .limit(1);
  return rows[0] ?? null;
}

export async function setUserState(
  telegramId: number,
  state: string,
  data?: Record<string, unknown>
) {
  await db
    .insert(userStates)
    .values({ telegramId, state, data: data ?? {}, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: userStates.telegramId,
      set: { state, data: data ?? {}, updatedAt: new Date() },
    });
}

export async function clearUserState(telegramId: number) {
  await db.delete(userStates).where(eq(userStates.telegramId, telegramId));
}

// ─── Настройки бота ───────────────────────────────────────────────────────────
export async function getBotSetting(key: string, defaultValue = "") {
  const rows = await db
    .select()
    .from(botSettings)
    .where(eq(botSettings.key, key))
    .limit(1);
  return rows[0]?.value ?? defaultValue;
}

export async function setBotSetting(key: string, value: string) {
  await db
    .insert(botSettings)
    .values({ key, value })
    .onConflictDoUpdate({
      target: botSettings.key,
      set: { value, updatedAt: new Date() },
    });
}

// ─── Вспомогательные ─────────────────────────────────────────────────────────
export async function ensureEarningsRow(
  telegramId: number,
  username?: string,
  firstName?: string
) {
  await db
    .insert(earnings)
    .values({ telegramId, username, firstName, totalEarned: "0" })
    .onConflictDoUpdate({
      target: earnings.telegramId,
      set: { username, firstName },
    });
}

export async function logAction(
  telegramId: number | null,
  username: string | undefined,
  action: string,
  detail?: string
) {
  await db.insert(botLogs).values({ telegramId, username, action, detail });
}

export function formatMoney(val: string | number | null | undefined): string {
  const n = parseFloat(String(val ?? "0"));
  return (
    n.toLocaleString("ru-RU", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }) + " ₽"
  );
}

export function displayName(
  username?: string | null,
  firstName?: string | null
): string {
  if (username) return `@${username}`;
  if (firstName) return firstName;
  return "Неизвестный";
}

// ─── Курс USD→RUB ─────────────────────────────────────────────────────────────
// "Закупочный" курс — всегда на 1-2₽ меньше официального (курс скупки)
export function getPurchaseRate(officialRate: number): number {
  // Скупочная цена: на 1-2₽ меньше официального курса ЦБ
  // Округляем вниз (в пользу продавца)
  return Math.floor(officialRate) - 2;
}

// Старое округление для отображения покупателям (вверх)
export function roundUsdRate(rawRate: number): number {
  // Закупочный курс: floor - 2, чтобы всегда был меньше официального
  return getPurchaseRate(rawRate);
}

export function rubToUsdt(amountRub: number, usdRubRate: number): number {
  if (usdRubRate <= 0) return 0;
  return +(amountRub / usdRubRate).toFixed(2);
}

// ─── Расчёт Stars ─────────────────────────────────────────────────────────────
// Звёзды по юзернейму: с комиссией Fragment 7%, округление вниз до кратного 50
export function calcStarsByUsername(
  amountRub: number,
  fragmentRateRubPerStar: number
): number {
  const starsRaw = amountRub / fragmentRateRubPerStar;
  const starsWithFee = starsRaw * 1.07;
  return Math.floor(starsWithFee / 50) * 50;
}

// Звёзды подарком: двойная комиссия Fragment 7% + Telegram 30%
export function calcStarsByGift(
  amountRub: number,
  fragmentRateRubPerStar: number
): number {
  const starsRaw = amountRub / fragmentRateRubPerStar;
  const starsWithFees = starsRaw * (1 / (0.93 * 0.7));
  return Math.floor(starsWithFees / 50) * 50;
}

// Плата с 10% комиссией Platega
export function calcAmountWithCommission(baseAmount: number): number {
  return +(baseAmount * 1.1).toFixed(2);
}
