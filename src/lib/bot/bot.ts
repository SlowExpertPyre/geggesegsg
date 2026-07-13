import { Telegraf, Context, Markup } from "telegraf";
import {
  getOrCreateUser,
  getUserByTelegramId,
  getReferralLink,
  getTopEarners,
  getEarningsByTelegramId,
  getAllUsers,
  recordPurchase,
  logAction,
  formatMoney,
  displayName,
  incrementLinkClick,
  getRecentPurchases,
  getActiveProducts,
  getProductById,
  createProduct,
  deleteProduct,
  createOrder,
  getRecentOrders,
  getUserState,
  setUserState,
  clearUserState,
  calcStarsByUsername,
  calcAmountWithCommission,
  validateCoupon,
  useCoupon,
  createCoupon,
  getAllCoupons,
  deactivateCoupon,
  calcDiscount,
  rubToUsdt,
  roundUsdRate,
  getBotSetting,
  setBotSetting,
  markOrderPaid,
  getTotalStats,
  getReferralBalance,
  ensureReferralBalanceRow,
  calcDynamicCommissionPercent,
  createWithdrawalRequest,
  getPendingWithdrawals,
  getAllWithdrawals,
  processWithdrawal,
  getUserWithdrawals,
  getTopByRefPurchases,
  getUserLeaderboardRank,
  getPublicProfile,
  getPurchaseRate,
} from "./helpers";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? "";
const ADMIN_IDS = (process.env.ADMIN_TELEGRAM_IDS ?? "")
  .split(",")
  .map((s) => parseInt(s.trim()))
  .filter((n) => !isNaN(n) && n > 0);

const BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME ?? "myrefbot";
const STARS_RECIPIENT_USERNAME = process.env.STARS_RECIPIENT_USERNAME ?? "";
const FRAGMENT_RATE = parseFloat(process.env.FRAGMENT_RATE_RUB ?? "1.12");
const GIFT_STARS_AMOUNT = parseInt(process.env.GIFT_STARS_AMOUNT ?? "1400");
const CRYPTOBOT_TOKEN = process.env.CRYPTOBOT_TOKEN ?? "";
const WEBHOOK_BASE_URL = process.env.WEBHOOK_BASE_URL ?? "";

const MEDALS = ["🥇", "🥈", "🥉", "4️⃣", "5️⃣"];

function isAdmin(telegramId: number): boolean {
  return ADMIN_IDS.includes(telegramId);
}

// ─── Закупочный курс USD→RUB (всегда меньше ЦБ на 1-2₽) ──────────────────────
async function getLiveUsdRate(): Promise<number> {
  const envRate = parseFloat(process.env.USD_TO_RUB_RATE ?? "0");
  if (envRate > 0) return getPurchaseRate(envRate);
  try {
    const res = await fetch(
      "https://www.cbr-xml-daily.ru/daily_json.js",
      { signal: AbortSignal.timeout(5000) }
    );
    if (res.ok) {
      const data = await res.json();
      const rate = data?.Valute?.USD?.Value;
      if (typeof rate === "number" && rate > 0) {
        return getPurchaseRate(rate);
      }
    }
  } catch {
    // fallback
  }
  return 83; // дефолтный закупочный курс
}

// Официальный курс ЦБ (для отображения)
async function getOfficialUsdRate(): Promise<number> {
  try {
    const res = await fetch(
      "https://www.cbr-xml-daily.ru/daily_json.js",
      { signal: AbortSignal.timeout(5000) }
    );
    if (res.ok) {
      const data = await res.json();
      const rate = data?.Valute?.USD?.Value;
      if (typeof rate === "number" && rate > 0) return Math.round(rate);
    }
  } catch { /* fallback */ }
  return 85;
}

// ─── CryptoBot ────────────────────────────────────────────────────────────────
async function createCryptoBotInvoice(
  amountUsdt: number,
  description: string,
  payload: string
): Promise<{ invoiceUrl: string; invoiceId: string } | null> {
  if (!CRYPTOBOT_TOKEN) return null;
  try {
    const res = await fetch("https://pay.crypt.bot/api/createInvoice", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Crypto-Pay-API-Token": CRYPTOBOT_TOKEN,
      },
      body: JSON.stringify({
        asset: "USDT",
        amount: amountUsdt.toFixed(2),
        description,
        payload,
        paid_btn_name: "callback",
        paid_btn_url: `${WEBHOOK_BASE_URL}/api/payment/cryptobot`,
      }),
    });
    const data = await res.json();
    const inv = data.result;
    return {
      invoiceUrl: inv.pay_url,
      invoiceId: String(inv.invoice_id),
    };
  } catch (e) {
    console.error("CryptoBot error:", e);
    return null;
  }
}

// ─── Platega ─────────────────────────────────────────────────────────────────
async function createPlategalInvoice(
  amount: number,
  orderId: string,
  description: string,
  paymentMethod: "sbp" | "card"
): Promise<{ paymentUrl: string; paymentId: string } | null> {
  const PLATEGA_MERCHANT_ID = process.env.PLATEGA_MERCHANT_ID ?? "";
  const PLATEGA_SECRET_KEY = process.env.PLATEGA_SECRET_KEY ?? "";
  if (!PLATEGA_MERCHANT_ID || !PLATEGA_SECRET_KEY) return null;
  try {
    const { v4: uuidv4 } = await import("uuid");
    const txId = uuidv4();
    const methodId = paymentMethod === "sbp" ? 2 : 1;
    const body = {
      id: txId,
      merchant_id: PLATEGA_MERCHANT_ID,
      payment_method: methodId,
      payment_details: { amount, currency: "RUB" },
      description,
      return_url: `https://t.me/${BOT_USERNAME}`,
      failed_url: `https://t.me/${BOT_USERNAME}`,
      webhook_url: `${WEBHOOK_BASE_URL}/api/payment/platega`,
      order_id: orderId,
    };
    const crypto = await import("crypto");
    const sign = crypto
      .createHmac("sha256", PLATEGA_SECRET_KEY)
      .update(JSON.stringify(body))
      .digest("hex");

    const res = await fetch("https://api.platega.io/v1/transaction/create", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Merchant-ID": PLATEGA_MERCHANT_ID,
        "X-Signature": sign,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    return {
      paymentUrl: data.redirect ?? data.payment_url ?? data.url ?? "",
      paymentId: txId,
    };
  } catch (e) {
    console.error("Platega error:", e);
    return null;
  }
}

// ─── Главная функция создания бота ────────────────────────────────────────────
export function createBot() {
  if (!TOKEN) {
    console.warn("TELEGRAM_BOT_TOKEN не задан — бот не запустится");
    return null;
  }

  const bot = new Telegraf(TOKEN);

  // ─── /start ──────────────────────────────────────────────────────────────
  bot.start(async (ctx) => {
    const { id, username, first_name, last_name } = ctx.from;
    const payload = ctx.startPayload;

    if (payload) {
      await incrementLinkClick(payload).catch(() => {});
    }

    const user = await getOrCreateUser(
      id,
      username,
      first_name,
      last_name,
      payload || undefined
    );

    const link = await getReferralLink(id);
    const refUrl = link ? `https://t.me/${BOT_USERNAME}?start=${link.code}` : "—";
    const adminHint = isAdmin(id)
      ? `\n\n🔧 <b>Вы администратор</b>\nИспользуйте /admin для управления ботом.`
      : "";

    const welcomeMsg = await getBotSetting(
      "welcome_message",
      `👋 Привет, {name}!\n\n` +
        `🔗 Ваша реферальная ссылка:\n <code>{ref_url}</code>\n\n` +
        `📢 Делитесь ссылкой и получайте % комиссии с каждой покупки ваших рефералов!\n\n` +
        `📋 Команды:\n` +
        `/shop — 🛒 Магазин товаров\n` +
        `/mylink — 🔗 Ваша реферальная ссылка\n` +
        `/mystats — 📈 Ваша статистика\n` +
        `/balance — 💰 Ваш баланс\n` +
        `/withdraw — 💸 Вывод средств\n` +
        `/statistics — 🏆 Топ-5 рефералов`
    );

    const msg =
      welcomeMsg
        .replace("{name}", first_name)
        .replace("{ref_url}", refUrl) + adminHint;

    await ctx.replyWithHTML(msg);

    if (user.referredBy && payload) {
      const referrer = await getUserByTelegramId(user.referredBy);
      const referrerName = displayName(referrer?.username, referrer?.firstName);
      const newUserName = displayName(username, first_name);
      for (const adminId of ADMIN_IDS) {
        try {
          await ctx.telegram.sendMessage(
            adminId,
            `🆕 Новый реферал!\n\n` +
              `👤 Пользователь: ${newUserName} (${id})\n` +
              `🔗 Пришёл от: ${referrerName} (код: ${payload})\n` +
              `📅 ${new Date().toLocaleString("ru-RU")}`,
            { parse_mode: "HTML" }
          );
        } catch {
          // Администратор недоступен
        }
      }
    }
  });

  // ─── /shop ───────────────────────────────────────────────────────────────
  bot.command("shop", async (ctx) => {
    const { id, username, first_name } = ctx.from;
    await getOrCreateUser(id, username, first_name);
    const prods = await getActiveProducts();
    if (prods.length === 0) {
      await ctx.reply("🛒 Товаров пока нет. Загляните позже!");
      return;
    }
    await ctx.replyWithHTML(
      "🛒 <b>Наш магазин</b>\n\nВыберите товар:",
      Markup.inlineKeyboard(
        prods.map((p) => [
          Markup.button.callback(
            `${p.name} — ${formatMoney(p.price)}`,
            `product_${p.id}`
          ),
        ])
      )
    );
  });

  // ─── Просмотр товара ─────────────────────────────────────────────────────
  bot.action(/^product_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const productId = parseInt((ctx.match as RegExpMatchArray)[1]);
    const product = await getProductById(productId);
    if (!product || !product.isActive) {
      await ctx.reply("❌ Товар не найден или снят с продажи.");
      return;
    }

    const usdRate = await getLiveUsdRate();
    const amountRub = parseFloat(product.price);
    const starsUsername = calcStarsByUsername(amountRub, FRAGMENT_RATE);
    const amountUsdt = rubToUsdt(amountRub, usdRate);

    const text =
      `📦 <b>${product.name}</b>\n\n` +
      (product.description ? `📝 ${product.description}\n\n` : "") +
      `💰 Цена: <b>${formatMoney(product.price)}</b>\n\n` +
      `💵 Курс USD: ${usdRate} ₽ (≈ ${amountUsdt} USDT)\n` +
      `⭐ Stars (по юзернейму): ~ ${starsUsername} ⭐\n` +
      `🎁 Stars (подарком): ${GIFT_STARS_AMOUNT} ⭐\n\n` +
      `Выберите способ оплаты:`;

    await ctx.replyWithHTML(
      text,
      Markup.inlineKeyboard([
        [Markup.button.callback("💳 СБП (+10% комиссия)", `pay_sbp_${productId}`)],
        [Markup.button.callback("🏦 Банковская карта (+10%)", `pay_card_${productId}`)],
        [Markup.button.callback(`🪙 CryptoBot USDT (~${amountUsdt} USDT)`, `pay_crypto_${productId}`)],
        [Markup.button.callback("⭐ Звёзды по юзернейму", `pay_stars_username_${productId}`)],
        [Markup.button.callback(`🎁 Звёзды подарком (${GIFT_STARS_AMOUNT} ⭐)`, `pay_stars_gift_${productId}`)],
        [Markup.button.callback("🏷 Применить купон", `coupon_${productId}`)],
        [Markup.button.callback("◀️ Назад", "back_to_shop")],
      ])
    );
  });

  bot.action("back_to_shop", async (ctx) => {
    await ctx.answerCbQuery();
    const prods = await getActiveProducts();
    if (prods.length === 0) {
      await ctx.reply("🛒 Товаров пока нет.");
      return;
    }
    await ctx.replyWithHTML(
      "🛒 <b>Наш магазин</b>\n\nВыберите товар:",
      Markup.inlineKeyboard(
        prods.map((p) => [
          Markup.button.callback(
            `${p.name} — ${formatMoney(p.price)}`,
            `product_${p.id}`
          ),
        ])
      )
    );
  });

  // ─── Применение купона ───────────────────────────────────────────────────
  bot.action(/^coupon_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const productId = parseInt((ctx.match as RegExpMatchArray)[1]);
    const { id } = ctx.from;
    await setUserState(id, "apply_coupon", { productId });
    await ctx.reply("🏷 Введите код купона:");
  });

  // ─── Оплата СБП/Карта ────────────────────────────────────────────────────
  bot.action(/^pay_(sbp|card)_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const method = (ctx.match as RegExpMatchArray)[1] as "sbp" | "card";
    const productId = parseInt((ctx.match as RegExpMatchArray)[2]);
    await initiatePayment(ctx, productId, method);
  });

  bot.action(/^pay_(sbp|card)_coupon_(\d+)_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const method = (ctx.match as RegExpMatchArray)[1] as "sbp" | "card";
    const productId = parseInt((ctx.match as RegExpMatchArray)[2]);
    const couponCode = (ctx.match as RegExpMatchArray)[3];
    await initiatePayment(ctx, productId, method, couponCode);
  });

  // ─── Оплата CryptoBot ────────────────────────────────────────────────────
  bot.action(/^pay_crypto_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const productId = parseInt((ctx.match as RegExpMatchArray)[1]);
    await initiatePayment(ctx, productId, "cryptobot");
  });

  bot.action(/^pay_crypto_coupon_(\d+)_(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const productId = parseInt((ctx.match as RegExpMatchArray)[1]);
    const couponCode = (ctx.match as RegExpMatchArray)[2];
    await initiatePayment(ctx, productId, "cryptobot", couponCode);
  });

  // ─── Оплата Stars по юзернейму ────────────────────────────────────────────
  bot.action(/^pay_stars_username_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const productId = parseInt((ctx.match as RegExpMatchArray)[1]);
    const product = await getProductById(productId);
    if (!product) return;

    const { id: telegramId, username, first_name } = ctx.from;
    await getOrCreateUser(telegramId, username, first_name);

    const amount = parseFloat(product.price);
    const starsNeeded = calcStarsByUsername(amount, FRAGMENT_RATE);

    const order = await createOrder({
      buyerTelegramId: telegramId,
      productId,
      amount,
      paymentMethod: "stars_username",
    });

    const recipient = STARS_RECIPIENT_USERNAME || "username_not_set";
    await ctx.replyWithHTML(
      `⭐ <b>Оплата звёздами (по юзернейму)</b>\n\n` +
        `📦 Товар: ${product.name}\n` +
        `💰 Сумма: ${formatMoney(amount)}\n` +
        `⭐ Stars: <b>${starsNeeded} ⭐</b>\n\n` +
        `📨 Отправьте ${starsNeeded} ⭐ пользователю:\n` +
        ` @${recipient}\n\n` +
        `❗ В комментарии укажите ID заказа: <code>${order.id}</code>\n\n` +
        `После отправки нажмите кнопку ниже:`,
      Markup.inlineKeyboard([
        [Markup.button.callback("✅ Я отправил звёзды", `stars_sent_${order.id}`)],
        [Markup.button.callback("❌ Отмена", "back_to_shop")],
      ])
    );
  });

  // ─── Оплата Stars подарком ───────────────────────────────────────────────
  bot.action(/^pay_stars_gift_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const productId = parseInt((ctx.match as RegExpMatchArray)[1]);
    const product = await getProductById(productId);
    if (!product) return;

    const { id: telegramId, username, first_name } = ctx.from;
    await getOrCreateUser(telegramId, username, first_name);

    const amount = parseFloat(product.price);
    const starsNeeded = GIFT_STARS_AMOUNT;

    const order = await createOrder({
      buyerTelegramId: telegramId,
      productId,
      amount,
      paymentMethod: "stars_gift",
    });

    const recipient = STARS_RECIPIENT_USERNAME || "username_not_set";
    await ctx.replyWithHTML(
      `🎁 <b>Оплата звёздами (подарком)</b>\n\n` +
        `📦 Товар: ${product.name}\n` +
        `💰 Сумма: ${formatMoney(amount)}\n` +
        `⭐ Подарком: <b>${starsNeeded} ⭐</b>\n\n` +
        `🎁 Отправьте подарок на ${starsNeeded} ⭐ пользователю:\n` +
        ` @${recipient}\n\n` +
        `❗ ID заказа: <code>${order.id}</code>\n` +
        `(сообщите его администратору для подтверждения)\n\n` +
        `После отправки нажмите кнопку ниже:`,
      Markup.inlineKeyboard([
        [Markup.button.callback("✅ Я отправил подарок", `stars_sent_${order.id}`)],
        [Markup.button.callback("❌ Отмена", "back_to_shop")],
      ])
    );
  });

  // ─── Подтверждение отправки Stars ───────────────────────────────────────
  bot.action(/^stars_sent_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const orderId = parseInt((ctx.match as RegExpMatchArray)[1]);
    const { id } = ctx.from;

    for (const adminId of ADMIN_IDS) {
      try {
        await ctx.telegram.sendMessage(
          adminId,
          `⭐ <b>Запрос на подтверждение Stars-оплаты</b>\n\n` +
            `👤 Пользователь: ${id}\n` +
            `🆔 Заказ: #${orderId}\n\n` +
            `Подтвердить: /admin_confirm_order ${orderId}`,
          {
            parse_mode: "HTML",
            ...Markup.inlineKeyboard([
              [Markup.button.callback(`✅ Подтвердить #${orderId}`, `admin_confirm_${orderId}`)],
            ]),
          }
        );
      } catch {
        // Администратор недоступен
      }
    }

    await ctx.reply(
      `✅ Запрос отправлен администратору!\n\n` +
        `🆔 Номер заказа: #${orderId}\n\n` +
        `Ожидайте подтверждения. Обычно это занимает до 24 часов.`
    );
  });

  // ─── Inline подтверждение для администратора ────────────────────────────
  bot.action(/^admin_confirm_(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const orderId = parseInt((ctx.match as RegExpMatchArray)[1]);
    const { id } = ctx.from;
    if (!isAdmin(id)) {
      await ctx.answerCbQuery("⛔ Доступ запрещён");
      return;
    }

    const { db: dbInst } = await import("@/db");
    const { orders: ordersTable } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const orderRows = await dbInst
      .select()
      .from(ordersTable)
      .where(eq(ordersTable.id, orderId))
      .limit(1);

    if (!orderRows[0]) {
      await ctx.reply(`❌ Заказ #${orderId} не найден.`);
      return;
    }
    await deliverOrder(ctx, orderId, orderRows[0].buyerTelegramId);
  });

  // ─── /mylink ─────────────────────────────────────────────────────────────
  bot.command("mylink", async (ctx) => {
    const { id, username, first_name } = ctx.from;
    await getOrCreateUser(id, username, first_name);
    const link = await getReferralLink(id);
    if (!link) {
      await ctx.reply("⚠️ Реферальная ссылка не найдена. Используйте /start");
      return;
    }
    const refUrl = `https://t.me/${BOT_USERNAME}?start=${link.code}`;
    const balance = await getReferralBalance(id);
    const totalRefPurchases = parseFloat(balance?.totalRefPurchases?.toString() ?? "0");
    const currentPercent = calcDynamicCommissionPercent(totalRefPurchases);

    await ctx.replyWithHTML(
      `🔗 <b>Ваша реферальная ссылка</b>\n\n` +
        ` <code>${refUrl}</code>\n\n` +
        `📊 Статистика\n` +
        `👆 Кликов: ${link.clickCount}\n` +
        `👥 Перешло: ${link.referredCount}\n\n` +
        `💹 Текущая комиссия: <b>${currentPercent}%</b>\n` +
        (totalRefPurchases < 5000
          ? `📈 До 50%: осталось ${formatMoney(5000 - totalRefPurchases)}\n`
          : `📈 Комиссия растёт каждые 1 000 ₽ покупок рефералов\n`) +
        `\n💡 Делитесь ссылкой и зарабатывайте!`
    );
  });

  // ─── /mystats ────────────────────────────────────────────────────────────
  bot.command("mystats", async (ctx) => {
    const { id, username, first_name } = ctx.from;
    await getOrCreateUser(id, username, first_name);
    await ensureReferralBalanceRow(id, username, first_name);

    const [link, earned, balance] = await Promise.all([
      getReferralLink(id),
      getEarningsByTelegramId(id),
      getReferralBalance(id),
    ]);

    const refUrl = link ? `https://t.me/${BOT_USERNAME}?start=${link.code}` : "—";
    const totalRefPurchases = parseFloat(balance?.totalRefPurchases?.toString() ?? "0");
    const currentPercent = calcDynamicCommissionPercent(totalRefPurchases);
    const rank = await getUserLeaderboardRank(id);

    let nextInfo = "";
    if (totalRefPurchases < 5000) {
      nextInfo = `📈 До 50%: ещё ${formatMoney(5000 - totalRefPurchases)} покупок рефералов`;
    } else {
      const step = Math.floor((totalRefPurchases - 5000) / 1000);
      const nextThreshold = 5000 + (step + 1) * 1000;
      const nextPct = 51 + step;
      nextInfo = `📈 До ${nextPct}%: ещё ${formatMoney(nextThreshold - totalRefPurchases)}`;
    }

    await ctx.replyWithHTML(
      `📈 <b>Ваша статистика</b>\n\n` +
        `🔗 Реф. ссылка: <code>${refUrl}</code>\n` +
        `👥 Привлечено: ${link?.referredCount ?? 0}\n` +
        `👆 Кликов: ${link?.clickCount ?? 0}\n\n` +
        `💰 Всего заработано: <b>${formatMoney(earned?.totalEarned ?? 0)}</b>\n` +
        `💎 Текущий баланс: <b>${formatMoney(balance?.balanceRub ?? 0)}</b>\n` +
        `📤 Выведено: ${formatMoney(balance?.totalWithdrawn ?? 0)}\n\n` +
        `💹 Комиссия: <b>${currentPercent}%</b>\n` +
        `${nextInfo}\n\n` +
        `🏆 Ваше место в рейтинге: #${rank}\n\n` +
        `/balance — управление балансом\n` +
        `/withdraw — вывод средств`
    );
  });

  // ─── /balance — просмотр баланса ─────────────────────────────────────────
  bot.command("balance", async (ctx) => {
    const { id, username, first_name } = ctx.from;
    await getOrCreateUser(id, username, first_name);
    await ensureReferralBalanceRow(id, username, first_name);

    const balance = await getReferralBalance(id);
    const totalRefPurchases = parseFloat(balance?.totalRefPurchases?.toString() ?? "0");
    const currentPercent = calcDynamicCommissionPercent(totalRefPurchases);
    const currentBalance = parseFloat(balance?.balanceRub?.toString() ?? "0");

    // Получаем закупочный курс для отображения
    const purchaseRate = await getLiveUsdRate();
    const balanceUsdt = currentBalance > 0 ? (currentBalance / purchaseRate).toFixed(2) : "0.00";

    const withdrawals = await getUserWithdrawals(id, 5);
    let wdText = "";
    if (withdrawals.length > 0) {
      wdText = "\n\n📋 <b>Последние заявки на вывод:</b>\n";
      for (const wd of withdrawals) {
        const statusEmoji =
          wd.status === "paid" ? "✅" :
          wd.status === "pending" ? "⏳" :
          wd.status === "processing" ? "🔄" : "❌";
        wdText += `${statusEmoji} ${formatMoney(wd.amountRub)} (${wd.amountUsdt} USDT) — ${wd.status}\n`;
      }
    }

    await ctx.replyWithHTML(
      `💰 <b>Ваш реферальный баланс</b>\n\n` +
        `💎 Баланс: <b>${formatMoney(currentBalance)}</b>\n` +
        `💵 ≈ ${balanceUsdt} USDT (курс ${purchaseRate} ₽/$)\n\n` +
        `📊 Объём покупок рефералов: ${formatMoney(totalRefPurchases)}\n` +
        `💹 Текущая комиссия: <b>${currentPercent}%</b>\n` +
        `📤 Всего выведено: ${formatMoney(balance?.totalWithdrawn ?? 0)}\n` +
        wdText +
        `\n⚠️ Минимум для вывода: 100 ₽\n` +
        `🕐 Вывод обрабатывается в течение 48 часов\n\n` +
        `/withdraw — подать заявку на вывод`
    );
  });

  // ─── /withdraw — запрос на вывод ─────────────────────────────────────────
  bot.command("withdraw", async (ctx) => {
    const { id, username, first_name } = ctx.from;
    await getOrCreateUser(id, username, first_name);
    await ensureReferralBalanceRow(id, username, first_name);

    const balance = await getReferralBalance(id);
    const currentBalance = parseFloat(balance?.balanceRub?.toString() ?? "0");

    if (currentBalance < 100) {
      await ctx.replyWithHTML(
        `💸 <b>Вывод средств</b>\n\n` +
          `💎 Ваш баланс: ${formatMoney(currentBalance)}\n\n` +
          `❌ Минимальная сумма вывода: <b>100 ₽</b>\n\n` +
          `Приглашайте рефералов и зарабатывайте больше! /mylink`
      );
      return;
    }

    const purchaseRate = await getLiveUsdRate();
    const balanceUsdt = (currentBalance / purchaseRate).toFixed(2);

    await setUserState(id, "withdraw_amount", { balance: currentBalance, rate: purchaseRate });
    await ctx.replyWithHTML(
      `💸 <b>Вывод средств</b>\n\n` +
        `💎 Доступно: <b>${formatMoney(currentBalance)}</b>\n` +
        `💵 ≈ ${balanceUsdt} USDT (курс ${purchaseRate} ₽/$)\n\n` +
        `⚠️ Вывод осуществляется через CryptoBot чеками в USDT\n` +
        `🕐 Обработка до 48 часов\n\n` +
        `Введите сумму для вывода (в рублях, минимум 100):\n` +
        `Или напишите <code>всё</code> для вывода всего баланса`
    );
  });

  // ─── /statistics ─────────────────────────────────────────────────────────
  bot.command("statistics", async (ctx) => {
    const { id, username, first_name } = ctx.from;
    await getOrCreateUser(id, username, first_name);

    // Топ-5 по объёму покупок рефералов
    const top = await getTopByRefPurchases(5);
    const myRank = await getUserLeaderboardRank(id);
    const myBalance = await getReferralBalance(id);
    const myRefPurchases = parseFloat(myBalance?.totalRefPurchases?.toString() ?? "0");

    if (top.length === 0) {
      await ctx.replyWithHTML(
        "📊 <b>Топ рефералов</b>\n\nПокупок пока нет. Будьте первым!"
      );
      return;
    }

    let text = "🏆 <b>Топ-5 рефералов по объёму покупок</b>\n\n";
    top.forEach((row, i) => {
      const name = displayName(row.username, row.firstName);
      const pct = calcDynamicCommissionPercent(parseFloat(row.totalRefPurchases.toString()));
      const isMe = row.telegramId === id;
      text += `${MEDALS[i]} ${name}${isMe ? " 👈 (вы)" : ""}\n`;
      text += `   📦 ${formatMoney(row.totalRefPurchases)} | 💹 ${pct}%\n`;
    });

    // Если пользователь не в топ-5, показываем его место
    if (myRank > 5) {
      text += `\n━━━━━━━━━━━━━━━\n`;
      text += `${myRank}. ${displayName(username, first_name)} 👈 (вы)\n`;
      text += `   📦 ${formatMoney(myRefPurchases)} | 💹 ${calcDynamicCommissionPercent(myRefPurchases)}%\n`;
    }

    text += "\n💡 Приглашайте рефералов и поднимайтесь в рейтинге! /mylink";
    await ctx.replyWithHTML(text);
  });

  // ─── /profile ─────────────────────────────────────────────────────────────
  bot.command("profile", async (ctx) => {
    const { id, username, first_name } = ctx.from;
    await getOrCreateUser(id, username, first_name);

    const profile = await getPublicProfile(id);
    if (!profile) {
      await ctx.reply("❌ Профиль не найден");
      return;
    }

    const webhookBase = WEBHOOK_BASE_URL || `https://t.me/${BOT_USERNAME}`;
    const profileUrl = `${webhookBase}/profile/${id}`;

    await ctx.replyWithHTML(
      `👤 <b>Ваш профиль</b>\n\n` +
        `🆔 ID: <code>${profile.telegramId}</code>\n` +
        `👥 Рефералов: ${profile.referredCount}\n` +
        `🛒 Покупок у рефералов: ${profile.refPurchasesCount}\n` +
        `📦 Объём: ${formatMoney(profile.refRevenue)}\n` +
        `💹 Комиссия: ${profile.commissionPercent}%\n` +
        `🏆 Место в рейтинге: #${profile.rank}\n\n` +
        `🔗 Публичная ссылка на профиль:\n<code>${profileUrl}</code>\n\n` +
        `💡 Профиль доступен всем по этой ссылке`
    );
  });

  // ─── /admin ──────────────────────────────────────────────────────────────
  bot.command("admin", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) {
      await ctx.reply("⛔ Доступ запрещён.");
      return;
    }
    await ctx.replyWithHTML(
      "🔧 <b>Панель администратора</b>\n\n" +
        "📦 <b>Товары:</b>\n" +
        "/admin_products — список товаров\n" +
        "/admin_add_product — добавить товар\n\n" +
        "🏷 <b>Купоны:</b>\n" +
        "/admin_coupons — все купоны\n" +
        "/admin_add_coupon — создать купон\n\n" +
        "👥 <b>Пользователи:</b>\n" +
        "/admin_users — все пользователи\n" +
        "/admin_purchases — последние покупки\n" +
        "/admin_orders — последние заказы\n\n" +
        "📊 <b>Статистика:</b>\n" +
        "/admin_stats — общая статистика\n" +
        "/admin_top — топ рефералов\n\n" +
        "💸 <b>Выводы:</b>\n" +
        "/admin_withdrawals — заявки на вывод\n\n" +
        "⚙️ <b>Настройки:</b>\n" +
        "/admin_set_welcome — изменить приветствие бота\n\n" +
        "💳 <b>Ручное управление:</b>\n" +
        "/admin_confirm_order [id] — подтвердить заказ\n" +
        "/admin_add_purchase [userId] [сумма] [описание] — ручная покупка\n" +
        "/admin_pay_withdrawal [id] [чек] — выплатить вывод\n" +
        "/admin_reject_withdrawal [id] — отклонить вывод"
    );
  });

  // ─── /admin_products ──────────────────────────────────────────────────────
  bot.command("admin_products", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    const prods = await getActiveProducts();
    if (prods.length === 0) {
      await ctx.reply(
        "Товаров нет.\n\n/admin_add_product — добавить товар."
      );
      return;
    }
    let text = `📦 <b>Товары (${prods.length})</b>\n\n`;
    prods.forEach((p) => {
      const type = p.productType === "invite_link" ? "🔗 Ссылка" : "📝 Цифровой";
      text +=
        `🆔 #${p.id} | ${p.name}\n` +
        `💰 ${formatMoney(p.price)} | ${type}\n` +
        (p.channelId ? `📡 Канал: ${p.channelId}\n` : "") +
        `/admin_del_product ${p.id} — удалить\n\n`;
    });
    await ctx.replyWithHTML(text);
  });

  // ─── /admin_add_product ───────────────────────────────────────────────────
  bot.command("admin_add_product", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    await setUserState(id, "admin_add_product_name", {});
    await ctx.reply("📦 Создание товара\n\nШаг 1/4: Введите название товара:");
  });

  // ─── /admin_del_product ───────────────────────────────────────────────────
  bot.command("admin_del_product", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    const parts = ctx.message.text.split(" ").slice(1);
    const productId = parseInt(parts[0]);
    if (isNaN(productId)) {
      await ctx.reply("⚠️ Укажите ID товара: /admin_del_product [id]");
      return;
    }
    await deleteProduct(productId);
    await ctx.reply(`✅ Товар #${productId} деактивирован.`);
    await logAction(id, ctx.from.username, "ADMIN_DEL_PRODUCT", String(productId));
  });

  // ─── /admin_orders ────────────────────────────────────────────────────────
  bot.command("admin_orders", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    const recentOrders = await getRecentOrders(15);
    if (recentOrders.length === 0) {
      await ctx.reply("Заказов ещё нет.");
      return;
    }
    let text = `📋 <b>Последние заказы (${recentOrders.length})</b>\n\n`;
    for (const o of recentOrders) {
      const statusEmoji =
        o.status === "paid"
          ? "✅"
          : o.status === "pending"
          ? "⏳"
          : "❌";
      text +=
        `${statusEmoji} #${o.id} | ${formatMoney(o.amount)}\n` +
        `👤 ${o.buyerTelegramId} | ${o.paymentMethod}\n` +
        `📅 ${new Date(o.createdAt).toLocaleString("ru-RU")}\n`;
      if (o.status === "pending" && (o.paymentMethod === "stars_username" || o.paymentMethod === "stars_gift")) {
        text += `/admin_confirm_order ${o.id} — подтвердить\n`;
      }
      text += "\n";
    }
    await ctx.replyWithHTML(text);
  });

  // ─── /admin_purchases ────────────────────────────────────────────────────
  bot.command("admin_purchases", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    const recent = await getRecentPurchases(15);
    if (recent.length === 0) {
      await ctx.reply("Покупок ещё нет.");
      return;
    }
    let text = `🛒 <b>Последние покупки (${recent.length})</b>\n\n`;
    for (const p of recent) {
      text +=
        `💰 ${formatMoney(p.amount)} | 💎 ${formatMoney(p.commission)}\n` +
        `👤 ${p.buyerTelegramId}` +
        (p.referrerTelegramId ? ` → рефер ${p.referrerTelegramId}` : "") +
        `\n📅 ${new Date(p.createdAt).toLocaleString("ru-RU")}\n\n`;
    }
    await ctx.replyWithHTML(text);
  });

  // ─── /admin_users ─────────────────────────────────────────────────────────
  bot.command("admin_users", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    const allUsers = await getAllUsers();
    let text = `👥 <b>Все пользователи (${allUsers.length})</b>\n\n`;
    for (const u of allUsers.slice(0, 20)) {
      const name = displayName(u.username, u.firstName);
      text +=
        `${name} <code>${u.telegramId}</code>\n` +
        (u.referredBy ? `↳ реферал от ${u.referredBy}\n` : "") +
        `📅 ${new Date(u.joinedAt).toLocaleDateString("ru-RU")}\n\n`;
    }
    if (allUsers.length > 20) text += `...и ещё ${allUsers.length - 20}`;
    await ctx.replyWithHTML(text);
    await logAction(id, ctx.from.username, "ADMIN_USERS");
  });

  // ─── /admin_stats ─────────────────────────────────────────────────────────
  bot.command("admin_stats", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    const stats = await getTotalStats();
    const text =
      `📊 <b>Статистика бота</b>\n\n` +
      `👥 Пользователей: ${stats.users}\n` +
      `🔗 Реф. ссылок: ${stats.links}\n\n` +
      `📦 Заказов оплачено: ${stats.paidOrders}\n` +
      `💰 Выручка (заказы): ${formatMoney(stats.ordersRevenue)}\n\n` +
      `🛒 Покупок (ручных): ${stats.purchases}\n` +
      `💎 Комиссий начислено: ${formatMoney(stats.totalCommissions)}\n` +
      `💵 Выплачено рефералам: ${formatMoney(stats.totalPaidOut)}\n\n` +
      `⏳ Заявок на вывод: ${stats.pendingWithdrawals}`;
    await ctx.replyWithHTML(text);
    await logAction(id, ctx.from.username, "ADMIN_STATS");
  });

  // ─── /admin_withdrawals — список заявок на вывод ─────────────────────────
  bot.command("admin_withdrawals", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");

    const pending = await getPendingWithdrawals();
    if (pending.length === 0) {
      await ctx.reply("⏳ Нет ожидающих заявок на вывод.");
      return;
    }

    let text = `💸 <b>Заявки на вывод (${pending.length} ожидают)</b>\n\n`;
    for (const wd of pending) {
      const name = displayName(wd.username, wd.firstName);
      text +=
        `🆔 #${wd.id} | ${name} <code>${wd.telegramId}</code>\n` +
        `💰 ${formatMoney(wd.amountRub)} = ${wd.amountUsdt} USDT\n` +
        `💱 Курс: ${wd.rateUsed} ₽/$\n` +
        `📅 ${new Date(wd.createdAt).toLocaleString("ru-RU")}\n` +
        `/admin_pay_withdrawal ${wd.id} [токен_чека] — выплатить\n` +
        `/admin_reject_withdrawal ${wd.id} — отклонить\n\n`;
    }
    await ctx.replyWithHTML(text);
  });

  // ─── /admin_pay_withdrawal [id] [чек] ─────────────────────────────────────
  bot.command("admin_pay_withdrawal", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");

    const parts = ctx.message.text.split(" ").slice(1);
    const wdId = parseInt(parts[0]);
    const checkToken = parts[1];

    if (isNaN(wdId)) {
      await ctx.reply("⚠️ Синтаксис: /admin_pay_withdrawal [id] [токен_чека_опционально]");
      return;
    }

    const request = await processWithdrawal(wdId, "paid", checkToken);
    if (!request) {
      await ctx.reply(`❌ Заявка #${wdId} не найдена.`);
      return;
    }

    await ctx.replyWithHTML(
      `✅ <b>Выплата #${wdId} подтверждена!</b>\n\n` +
        `👤 Пользователь: ${request.telegramId}\n` +
        `💰 Сумма: ${formatMoney(request.amountRub)} (${request.amountUsdt} USDT)\n` +
        (checkToken ? `🔑 Чек: <code>${checkToken}</code>` : "")
    );

    // Уведомляем пользователя
    try {
      await ctx.telegram.sendMessage(
        request.telegramId,
        `✅ <b>Ваша заявка на вывод выполнена!</b>\n\n` +
          `💰 Сумма: ${formatMoney(request.amountRub)}\n` +
          `💵 В USDT: ${request.amountUsdt} USDT\n` +
          (checkToken
            ? `\n🔑 Чек CryptoBot: <code>${checkToken}</code>\n` +
              `Активируйте в @CryptoBot → Checks → Activate`
            : "") +
          `\n\nСпасибо! /balance — ваш текущий баланс`,
        { parse_mode: "HTML" }
      );
    } catch {
      // пользователь недоступен
    }

    await logAction(id, ctx.from.username, "ADMIN_PAY_WITHDRAWAL", `id=${wdId}`);
  });

  // ─── /admin_reject_withdrawal [id] ────────────────────────────────────────
  bot.command("admin_reject_withdrawal", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");

    const parts = ctx.message.text.split(" ").slice(1);
    const wdId = parseInt(parts[0]);
    const reason = parts.slice(1).join(" ") || "Без причины";

    if (isNaN(wdId)) {
      await ctx.reply("⚠️ Синтаксис: /admin_reject_withdrawal [id] [причина]");
      return;
    }

    const request = await processWithdrawal(wdId, "rejected", undefined, reason);
    if (!request) {
      await ctx.reply(`❌ Заявка #${wdId} не найдена.`);
      return;
    }

    await ctx.replyWithHTML(
      `❌ <b>Заявка #${wdId} отклонена</b>\n\n` +
        `Средства возвращены на баланс пользователя ${request.telegramId}\n` +
        `Причина: ${reason}`
    );

    // Уведомляем пользователя
    try {
      await ctx.telegram.sendMessage(
        request.telegramId,
        `❌ <b>Заявка на вывод отклонена</b>\n\n` +
          `💰 Сумма: ${formatMoney(request.amountRub)}\n` +
          `Причина: ${reason}\n\n` +
          `Средства возвращены на ваш баланс. /balance`,
        { parse_mode: "HTML" }
      );
    } catch {
      // пользователь недоступен
    }

    await logAction(id, ctx.from.username, "ADMIN_REJECT_WITHDRAWAL", `id=${wdId}`);
  });

  // ─── /admin_top ───────────────────────────────────────────────────────────
  bot.command("admin_top", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    const top = await getTopByRefPurchases(10);
    if (top.length === 0) {
      await ctx.reply("Покупок рефералов пока нет.");
      return;
    }
    let text = "🏆 <b>Топ рефералов (Админ)</b>\n\n";
    top.forEach((row, i) => {
      const name = displayName(row.username, row.firstName);
      const pct = calcDynamicCommissionPercent(parseFloat(row.totalRefPurchases.toString()));
      text += `${i + 1}. ${name} <code>${row.telegramId}</code>\n`;
      text += `   📦 ${formatMoney(row.totalRefPurchases)} | 💹 ${pct}% | 💎 ${formatMoney(row.balanceRub)}\n\n`;
    });
    await ctx.replyWithHTML(text);
    await logAction(id, ctx.from.username, "ADMIN_TOP");
  });

  // ─── /admin_confirm_order ─────────────────────────────────────────────────
  bot.command("admin_confirm_order", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) {
      await ctx.reply("⛔ Доступ запрещён.");
      return;
    }
    const parts = ctx.message.text.split(" ").slice(1);
    const orderId = parseInt(parts[0]);
    if (isNaN(orderId)) {
      await ctx.reply("⚠️ Укажите ID заказа: /admin_confirm_order [id]");
      return;
    }
    const { db: dbInst } = await import("@/db");
    const { orders: ordersTable } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const orderRows = await dbInst
      .select()
      .from(ordersTable)
      .where(eq(ordersTable.id, orderId))
      .limit(1);
    if (!orderRows[0]) {
      await ctx.reply(`❌ Заказ #${orderId} не найден.`);
      return;
    }
    await deliverOrder(ctx, orderId, orderRows[0].buyerTelegramId);
  });

  // ─── /admin_add_purchase ──────────────────────────────────────────────────
  bot.command("admin_add_purchase", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    const parts = ctx.message.text.split(" ").slice(1);
    const userId = parseInt(parts[0]);
    const amount = parseFloat(parts[1]);
    const description = parts.slice(2).join(" ") || "Ручное пополнение";
    if (isNaN(userId) || isNaN(amount)) {
      await ctx.reply(
        "⚠️ Синтаксис: /admin_add_purchase [userId] [сумма] [описание]"
      );
      return;
    }
    const result = await recordPurchase(userId, amount, description);
    await ctx.replyWithHTML(
      `✅ Покупка добавлена!\n` +
        `👤 Пользователь: ${userId}\n` +
        `💰 Сумма: ${formatMoney(amount)}\n` +
        `💎 Комиссия рефереру (${result.commissionPercent}%): ${formatMoney(result.commission)}`
    );
    await logAction(id, ctx.from.username, "ADMIN_ADD_PURCHASE", `userId=${userId} amount=${amount}`);
  });

  // ─── /admin_coupons ───────────────────────────────────────────────────────
  bot.command("admin_coupons", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    const allCoupons = await getAllCoupons();
    if (allCoupons.length === 0) {
      await ctx.reply("Купонов нет. /admin_add_coupon — создать.");
      return;
    }
    let text = `🏷 <b>Все купоны (${allCoupons.length})</b>\n\n`;
    allCoupons.forEach((c) => {
      const status = c.isActive ? "✅" : "❌";
      const discountStr =
        c.discountType === "fixed"
          ? `-${formatMoney(c.discountFixed)}`
          : `-${c.discountPercent}%`;

      let limitStr = "";
      if (c.limitType === "activations") {
        const limit = c.usageLimit > 0 ? `${c.usageCount}/${c.usageLimit}` : `${c.usageCount}/∞`;
        limitStr = `Активаций: ${limit}`;
      } else if (c.limitType === "time") {
        limitStr = `До: ${c.expiresAt ? new Date(c.expiresAt).toLocaleDateString("ru-RU") : "—"}`;
      } else if (c.limitType === "amount") {
        limitStr = `Сумма: ${formatMoney(c.totalDiscountUsed)}/${formatMoney(c.maxDiscountAmount)}`;
      }

      const products =
        c.productIds && (c.productIds as number[]).length > 0
          ? `Товары: ${(c.productIds as number[]).join(", ")}`
          : "Все товары";

      text +=
        `${status} <code>${c.code}</code> — ${discountStr}\n` +
        `${limitStr} | ${products}\n` +
        (c.isActive
          ? `/admin_deactivate_coupon_${c.id} — деактивировать\n`
          : "") +
        "\n";
    });
    await ctx.replyWithHTML(text);
  });

  // ─── /admin_add_coupon ────────────────────────────────────────────────────
  bot.command("admin_add_coupon", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    await setUserState(id, "admin_add_coupon_code", {});
    await ctx.reply(
      "🏷 <b>Создание купона</b>\n\nШаг 1/5: Введите код купона (латиницей, например: SUMMER20):",
      { parse_mode: "HTML" }
    );
  });

  // ─── /admin_deactivate_coupon_[id] ────────────────────────────────────────
  bot.hears(/^\/admin_deactivate_coupon_(\d+)$/, async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    const couponId = parseInt((ctx.match as RegExpMatchArray)[1]);
    await deactivateCoupon(couponId);
    await ctx.reply(`✅ Купон #${couponId} деактивирован.`);
  });

  // ─── /admin_set_welcome — изменить приветствие ────────────────────────────
  bot.command("admin_set_welcome", async (ctx) => {
    const { id } = ctx.from;
    if (!isAdmin(id)) return ctx.reply("⛔ Доступ запрещён.");
    await setUserState(id, "admin_set_welcome", {});
    await ctx.replyWithHTML(
      `⚙️ <b>Изменение приветствия бота</b>\n\n` +
        `Доступные переменные:\n` +
        `<code>{name}</code> — имя пользователя\n` +
        `<code>{ref_url}</code> — реферальная ссылка\n\n` +
        `Введите новое приветствие:`
    );
  });

  // ─── FSM — обработка текстовых сообщений ─────────────────────────────────
  bot.on("text", async (ctx) => {
    const { id, username, first_name } = ctx.from;
    if (ctx.message.text.startsWith("/")) {
      if (!isAdmin(id)) {
        await ctx.reply(
          "❓ Неизвестная команда.\n/shop /mylink /mystats /balance /withdraw /profile /statistics"
        );
      } else {
        await ctx.reply(
          "❓ Неизвестная команда.\nИспользуйте /admin для списка команд."
        );
      }
      return;
    }

    const stateRow = await getUserState(id);
    if (!stateRow) return;

    const state = stateRow.state;
    const data = (stateRow.data as Record<string, unknown>) ?? {};
    const text = ctx.message.text.trim();

    // ── Ввод суммы для вывода ────────────────────────────────────────────
    if (state === "withdraw_amount") {
      const balance = data.balance as number;
      const rate = data.rate as number;

      let amountRub: number;
      if (text.toLowerCase() === "всё" || text.toLowerCase() === "все" || text.toLowerCase() === "all") {
        amountRub = balance;
      } else {
        amountRub = parseFloat(text.replace(",", "."));
      }

      if (isNaN(amountRub) || amountRub < 100) {
        await ctx.reply("⚠️ Минимальная сумма вывода: 100 ₽. Введите корректную сумму:");
        return;
      }

      if (amountRub > balance) {
        await ctx.reply(`⚠️ Недостаточно средств. Доступно: ${formatMoney(balance)}`);
        return;
      }

      const amountUsdt = +(amountRub / rate).toFixed(4);

      await clearUserState(id);
      await ctx.replyWithHTML(
        `💸 <b>Подтверждение вывода</b>\n\n` +
          `💰 Сумма: <b>${formatMoney(amountRub)}</b>\n` +
          `💵 В USDT: <b>${amountUsdt} USDT</b>\n` +
          `💱 Курс: ${rate} ₽/$\n\n` +
          `⚠️ Вывод осуществляется через CryptoBot чеками\n` +
          `🕐 Обработка до 48 часов`,
        Markup.inlineKeyboard([
          [Markup.button.callback("✅ Подтвердить вывод", `confirm_withdraw_${amountRub}_${amountUsdt}_${rate}`)],
          [Markup.button.callback("❌ Отмена", "cancel_withdraw")],
        ])
      );
      return;
    }

    // ── Применение купона ────────────────────────────────────────────────
    if (state === "apply_coupon") {
      const productId = data.productId as number;
      const result = await validateCoupon(text, productId);
      if (!result.valid || !result.coupon) {
        await clearUserState(id);
        await ctx.reply(
          `❌ ${result.error ?? "Купон недействителен"}.\n\nПопробуйте снова или вернитесь в /shop`
        );
        return;
      }

      const coupon = result.coupon;
      const product = await getProductById(productId);
      if (!product) {
        await clearUserState(id);
        return;
      }

      const originalPrice = parseFloat(product.price);
      const discountAmt = calcDiscount(coupon, originalPrice);
      const discountedPrice = +(originalPrice - discountAmt).toFixed(2);

      const discountStr =
        coupon.discountType === "fixed"
          ? `-${formatMoney(discountAmt)}`
          : `-${coupon.discountPercent}%`;

      await clearUserState(id);
      await ctx.replyWithHTML(
        `✅ <b>Купон применён!</b>\n\n` +
          `🏷 Код: <code>${coupon.code}</code>\n` +
          `💸 Скидка: ${discountStr}\n` +
          `💰 Было: ${formatMoney(originalPrice)}\n` +
          `💚 Стало: ${formatMoney(discountedPrice)}\n\n` +
          `Выберите способ оплаты:`,
        Markup.inlineKeyboard([
          [Markup.button.callback(`💳 СБП (+10%)`, `pay_sbp_coupon_${productId}_${coupon.code}`)],
          [Markup.button.callback(`🏦 Карта (+10%)`, `pay_card_coupon_${productId}_${coupon.code}`)],
          [Markup.button.callback(`🪙 CryptoBot`, `pay_crypto_coupon_${productId}_${coupon.code}`)],
          [Markup.button.callback("◀️ Назад", "back_to_shop")],
        ])
      );
      return;
    }

    // ── Добавление товара: название ──────────────────────────────────────
    if (state === "admin_add_product_name") {
      if (!isAdmin(id)) { await clearUserState(id); return; }
      data.name = text;
      await setUserState(id, "admin_add_product_desc", data);
      await ctx.reply("Шаг 2/4: Введите описание (или «-» пропустить):");
      return;
    }

    if (state === "admin_add_product_desc") {
      if (!isAdmin(id)) { await clearUserState(id); return; }
      data.description = text === "-" ? null : text;
      await setUserState(id, "admin_add_product_price", data);
      await ctx.reply("Шаг 3/4: Введите цену в рублях (например: 1500):");
      return;
    }

    if (state === "admin_add_product_price") {
      if (!isAdmin(id)) { await clearUserState(id); return; }
      const price = parseFloat(text.replace(",", "."));
      if (isNaN(price) || price <= 0) {
        await ctx.reply("⚠️ Введите корректную сумму (например: 1500)");
        return;
      }
      data.price = price;
      await setUserState(id, "admin_add_product_type", data);
      await ctx.replyWithHTML(
        "Шаг 4/4: Выберите тип товара:",
        Markup.inlineKeyboard([
          [Markup.button.callback("🔗 Одноразовая ссылка в канал", "product_type_invite_link")],
          [Markup.button.callback("📝 Цифровой контент", "product_type_digital")],
        ])
      );
      return;
    }

    if (state === "admin_add_product_channel") {
      if (!isAdmin(id)) { await clearUserState(id); return; }
      const channelId = text;
      const product = await createProduct({
        name: data.name as string,
        description: data.description as string | null,
        price: data.price as number,
        productType: "invite_link",
        channelId,
      });
      await clearUserState(id);
      await ctx.replyWithHTML(
        `✅ <b>Товар добавлен!</b>\n\n` +
          `🆔 ID: ${product.id}\n` +
          `📦 Название: ${product.name}\n` +
          `💵 Цена: ${formatMoney(product.price)}\n` +
          `📡 Канал: ${channelId}\n\n` +
          `⚠️ Убедитесь, что бот является администратором в канале!\n\n` +
          `Список: /admin_products`
      );
      return;
    }

    if (state === "admin_add_product_digital") {
      if (!isAdmin(id)) { await clearUserState(id); return; }
      const product = await createProduct({
        name: data.name as string,
        description: data.description as string | null,
        price: data.price as number,
        productType: "digital",
        digitalContent: text,
      });
      await clearUserState(id);
      await ctx.replyWithHTML(
        `✅ <b>Товар добавлен!</b>\n\n` +
          `🆔 ID: ${product.id}\n` +
          `📦 Название: ${product.name}\n` +
          `💵 Цена: ${formatMoney(product.price)}\n` +
          `📝 Тип: Цифровой контент\n\n` +
          `Список: /admin_products`
      );
      return;
    }

    // ── Создание купона: шаги ────────────────────────────────────────────
    if (state === "admin_add_coupon_code") {
      if (!isAdmin(id)) { await clearUserState(id); return; }
      const code = text.toUpperCase().replace(/\s+/g, "");
      if (!/^[A-Z0-9_-]{2,20}$/.test(code)) {
        await ctx.reply("⚠️ Код должен содержать латинские буквы и цифры, 2-20 символов.");
        return;
      }
      data.couponCode = code;
      await setUserState(id, "admin_add_coupon_discount_type", data);
      await ctx.replyWithHTML(
        "Шаг 2/5: Выберите тип скидки:",
        Markup.inlineKeyboard([
          [Markup.button.callback("📊 Процент (например: 80%)", "coupon_dtype_percent")],
          [Markup.button.callback("💰 Фиксированная сумма (например: 500 ₽)", "coupon_dtype_fixed")],
        ])
      );
      return;
    }

    if (state === "admin_add_coupon_discount_value") {
      if (!isAdmin(id)) { await clearUserState(id); return; }
      const discountType = data.discountType as string;
      if (discountType === "percent") {
        const discount = parseInt(text);
        if (isNaN(discount) || discount < 1 || discount > 100) {
          await ctx.reply("⚠️ Введите число от 1 до 100");
          return;
        }
        data.discountPercent = discount;
        data.discountFixed = 0;
      } else {
        const fixed = parseFloat(text.replace(",", "."));
        if (isNaN(fixed) || fixed <= 0) {
          await ctx.reply("⚠️ Введите корректную сумму (например: 500)");
          return;
        }
        data.discountFixed = fixed;
        data.discountPercent = 0;
      }
      await setUserState(id, "admin_add_coupon_limit_type", data);
      await ctx.replyWithHTML(
        "Шаг 4/5: Выберите тип ограничения:",
        Markup.inlineKeyboard([
          [Markup.button.callback("🔢 По количеству активаций", "coupon_ltype_activations")],
          [Markup.button.callback("💰 По сумме скидки", "coupon_ltype_amount")],
          [Markup.button.callback("⏰ По времени", "coupon_ltype_time")],
        ])
      );
      return;
    }

    if (state === "admin_add_coupon_limit_value") {
      if (!isAdmin(id)) { await clearUserState(id); return; }
      const limitType = data.limitType as string;
      let usageLimit = 0;
      let maxDiscountAmount = 0;
      let expiresAt: Date | undefined;

      if (limitType === "activations") {
        usageLimit = parseInt(text);
        if (isNaN(usageLimit) || usageLimit < 0) {
          await ctx.reply("⚠️ Введите число >= 0 (0 = безлимитный)");
          return;
        }
      } else if (limitType === "amount") {
        maxDiscountAmount = parseFloat(text.replace(",", "."));
        if (isNaN(maxDiscountAmount) || maxDiscountAmount <= 0) {
          await ctx.reply("⚠️ Введите корректную сумму");
          return;
        }
      } else if (limitType === "time") {
        const days = parseInt(text);
        if (isNaN(days) || days <= 0) {
          await ctx.reply("⚠️ Введите количество дней (например: 7)");
          return;
        }
        expiresAt = new Date(Date.now() + days * 24 * 3600 * 1000);
      }

      await setUserState(id, "admin_add_coupon_products", {
        ...data,
        usageLimit,
        maxDiscountAmount,
        expiresAt: expiresAt?.toISOString(),
      });
      await ctx.replyWithHTML(
        "Шаг 5/5: Введите ID товаров через запятую (например: 1,2,3)\n" +
          "или «все» для применения ко всем товарам:"
      );
      return;
    }

    if (state === "admin_add_coupon_products") {
      if (!isAdmin(id)) { await clearUserState(id); return; }
      let productIds: number[] | null = null;
      if (text.toLowerCase() !== "все" && text.toLowerCase() !== "all") {
        productIds = text
          .split(",")
          .map((s) => parseInt(s.trim()))
          .filter((n) => !isNaN(n));
      }

      const coupon = await createCoupon({
        code: data.couponCode as string,
        discountType: data.discountType as string,
        discountPercent: (data.discountPercent as number) ?? 0,
        discountFixed: (data.discountFixed as number) ?? 0,
        limitType: data.limitType as string,
        usageLimit: (data.usageLimit as number) ?? 0,
        maxDiscountAmount: (data.maxDiscountAmount as number) ?? 0,
        productIds: productIds ?? undefined,
        expiresAt: data.expiresAt
          ? new Date(data.expiresAt as string)
          : undefined,
      });

      await clearUserState(id);

      const discountStr =
        coupon.discountType === "fixed"
          ? `-${formatMoney(coupon.discountFixed)}`
          : `-${coupon.discountPercent}%`;

      let limitStr = "";
      if (coupon.limitType === "activations") {
        limitStr = coupon.usageLimit === 0 ? "∞ активаций" : `${coupon.usageLimit} активаций`;
      } else if (coupon.limitType === "amount") {
        limitStr = `до ${formatMoney(coupon.maxDiscountAmount)} скидки`;
      } else if (coupon.limitType === "time") {
        limitStr = `до ${coupon.expiresAt ? new Date(coupon.expiresAt).toLocaleDateString("ru-RU") : "—"}`;
      }

      const prodsStr =
        coupon.productIds && (coupon.productIds as number[]).length > 0
          ? `Товары: ${(coupon.productIds as number[]).join(", ")}`
          : "Все товары";

      await ctx.replyWithHTML(
        `✅ <b>Купон создан!</b>\n\n` +
          `🏷 Код: <code>${coupon.code}</code>\n` +
          `💸 Скидка: ${discountStr}\n` +
          `🔢 Лимит: ${limitStr}\n` +
          `📦 ${prodsStr}\n\n` +
          `Все купоны: /admin_coupons`
      );
      return;
    }

    // ── Изменение приветствия ────────────────────────────────────────────
    if (state === "admin_set_welcome") {
      if (!isAdmin(id)) { await clearUserState(id); return; }
      await setBotSetting("welcome_message", text);
      await clearUserState(id);
      await ctx.replyWithHTML(
        `✅ Приветствие обновлено!\n\n` +
          `Пример: <code>${text.replace("{name}", first_name ?? "Имя").replace("{ref_url}", "https://t.me/bot?start=code")}</code>\n\n` +
          `Переменные: {name} — имя, {ref_url} — реф. ссылка`
      );
      return;
    }
  });

  // ─── Подтверждение вывода (inline кнопка) ────────────────────────────────
  bot.action(/^confirm_withdraw_(\d+\.?\d*)_(\d+\.?\d*)_(\d+\.?\d*)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const { id, username, first_name } = ctx.from;
    const amountRub = parseFloat((ctx.match as RegExpMatchArray)[1]);
    const amountUsdt = parseFloat((ctx.match as RegExpMatchArray)[2]);
    const rate = parseFloat((ctx.match as RegExpMatchArray)[3]);

    const result = await createWithdrawalRequest({
      telegramId: id,
      username,
      firstName: first_name,
      amountRub,
      amountUsdt,
      rateUsed: rate,
    });

    if (!result.success) {
      await ctx.reply(`❌ ${result.error}`);
      return;
    }

    // Уведомляем администраторов
    for (const adminId of ADMIN_IDS) {
      try {
        await ctx.telegram.sendMessage(
          adminId,
          `💸 <b>Новая заявка на вывод #${result.request!.id}</b>\n\n` +
            `👤 ${displayName(username, first_name)} <code>${id}</code>\n` +
            `💰 ${formatMoney(amountRub)} = ${amountUsdt} USDT\n` +
            `💱 Курс: ${rate} ₽/$\n\n` +
            `/admin_pay_withdrawal ${result.request!.id} [чек] — выплатить\n` +
            `/admin_reject_withdrawal ${result.request!.id} — отклонить`,
          { parse_mode: "HTML" }
        );
      } catch { /* игнорируем */ }
    }

    await ctx.replyWithHTML(
      `✅ <b>Заявка на вывод принята!</b>\n\n` +
        `🆔 Номер заявки: #${result.request!.id}\n` +
        `💰 Сумма: ${formatMoney(amountRub)}\n` +
        `💵 USDT: ${amountUsdt} USDT\n\n` +
        `🕐 Обработка до 48 часов\n` +
        `Вы получите уведомление о выплате.\n\n` +
        `/balance — ваш текущий баланс`
    );

    await logAction(id, username, "WITHDRAW_REQUEST", `${amountRub}₽ = ${amountUsdt}USDT`);
  });

  bot.action("cancel_withdraw", async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.reply("❌ Вывод отменён. /balance — ваш баланс");
  });

  // ─── Inline кнопки выбора типа товара ───────────────────────────────────
  bot.action("product_type_invite_link", async (ctx) => {
    await ctx.answerCbQuery();
    const { id } = ctx.from;
    const stateRow = await getUserState(id);
    if (!stateRow || stateRow.state !== "admin_add_product_type") return;
    const data = stateRow.data as Record<string, unknown>;
    await setUserState(id, "admin_add_product_channel", data);
    await ctx.reply(
      "Введите ID канала/группы для выдачи ссылки.\n" +
        "Например: -1001234567890\n\n" +
        "⚠️ Бот должен быть администратором в этом канале!"
    );
  });

  bot.action("product_type_digital", async (ctx) => {
    await ctx.answerCbQuery();
    const { id } = ctx.from;
    const stateRow = await getUserState(id);
    if (!stateRow || stateRow.state !== "admin_add_product_type") return;
    const data = stateRow.data as Record<string, unknown>;
    await setUserState(id, "admin_add_product_digital", data);
    await ctx.reply("Введите цифровой контент (текст, который получит покупатель):");
  });

  // ─── Inline кнопки типа скидки купона ───────────────────────────────────
  bot.action("coupon_dtype_percent", async (ctx) => {
    await ctx.answerCbQuery();
    const { id } = ctx.from;
    const stateRow = await getUserState(id);
    if (!stateRow) return;
    const data = (stateRow.data as Record<string, unknown>) ?? {};
    data.discountType = "percent";
    await setUserState(id, "admin_add_coupon_discount_value", data);
    await ctx.reply("Шаг 3/5: Введите процент скидки (например: 80):");
  });

  bot.action("coupon_dtype_fixed", async (ctx) => {
    await ctx.answerCbQuery();
    const { id } = ctx.from;
    const stateRow = await getUserState(id);
    if (!stateRow) return;
    const data = (stateRow.data as Record<string, unknown>) ?? {};
    data.discountType = "fixed";
    await setUserState(id, "admin_add_coupon_discount_value", data);
    await ctx.reply("Шаг 3/5: Введите сумму скидки в рублях (например: 500):");
  });

  // ─── Inline кнопки типа лимита купона ───────────────────────────────────
  bot.action("coupon_ltype_activations", async (ctx) => {
    await ctx.answerCbQuery();
    const { id } = ctx.from;
    const stateRow = await getUserState(id);
    if (!stateRow) return;
    const data = (stateRow.data as Record<string, unknown>) ?? {};
    data.limitType = "activations";
    await setUserState(id, "admin_add_coupon_limit_value", data);
    await ctx.reply("Введите лимит активаций (0 = безлимитный):");
  });

  bot.action("coupon_ltype_amount", async (ctx) => {
    await ctx.answerCbQuery();
    const { id } = ctx.from;
    const stateRow = await getUserState(id);
    if (!stateRow) return;
    const data = (stateRow.data as Record<string, unknown>) ?? {};
    data.limitType = "amount";
    await setUserState(id, "admin_add_coupon_limit_value", data);
    await ctx.reply("Введите максимальную суммарную скидку в рублях (например: 10000):");
  });

  bot.action("coupon_ltype_time", async (ctx) => {
    await ctx.answerCbQuery();
    const { id } = ctx.from;
    const stateRow = await getUserState(id);
    if (!stateRow) return;
    const data = (stateRow.data as Record<string, unknown>) ?? {};
    data.limitType = "time";
    await setUserState(id, "admin_add_coupon_limit_value", data);
    await ctx.reply("Введите количество дней действия купона (например: 7):");
  });

  return bot;
}

// ─── Инициация платежа ────────────────────────────────────────────────────────
async function initiatePayment(
  ctx: Context,
  productId: number,
  method: "sbp" | "card" | "cryptobot",
  couponCode?: string
) {
  const WEBHOOK_BASE_URL = process.env.WEBHOOK_BASE_URL ?? "";
  const BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME ?? "myrefbot";
  const CRYPTOBOT_TOKEN = process.env.CRYPTOBOT_TOKEN ?? "";

  const product = await getProductById(productId);
  if (!product) return;

  const { id: telegramId, username, first_name } = ctx.from!;
  await getOrCreateUser(telegramId, username, first_name);

  let baseAmount = parseFloat(product.price);
  let discountPercent = 0;
  let discountAmt = 0;

  if (couponCode) {
    const result = await validateCoupon(couponCode, productId);
    if (result.valid && result.coupon) {
      discountAmt = calcDiscount(result.coupon, baseAmount);
      discountPercent =
        result.coupon.discountType === "percent"
          ? result.coupon.discountPercent
          : 0;
      baseAmount = +(baseAmount - discountAmt).toFixed(2);
    }
  }

  let finalAmount = baseAmount;
  let amountLabel = formatMoney(baseAmount);

  if (method === "sbp" || method === "card") {
    finalAmount = calcAmountWithCommission(baseAmount);
    amountLabel = `${formatMoney(baseAmount)} + 10% = ${formatMoney(finalAmount)}`;
  }

  const order = await createOrder({
    buyerTelegramId: telegramId,
    productId,
    amount: baseAmount,
    paymentMethod: method,
    couponCode,
    discountPercent,
    discountAmount: discountAmt,
  });

  if (method === "sbp" || method === "card") {
    const PLATEGA_MERCHANT_ID = process.env.PLATEGA_MERCHANT_ID ?? "";
    if (!PLATEGA_MERCHANT_ID) {
      await ctx.replyWithHTML(
        `💳 <b>Оплата через ${method === "sbp" ? "СБП" : "карту"}</b>\n\n` +
          `Товар: ${product.name}\n` +
          `Сумма к оплате: ${formatMoney(finalAmount)}\n` +
          (couponCode ? `🏷 Купон: ${couponCode} (-${discountAmt > 0 ? formatMoney(discountAmt) : discountPercent + "%"})\n` : "") +
          `\n⚠️ Platega не настроена. ID заказа: ${order.id}`
      );
      return;
    }

    const invoice = await createPlategalInvoice(
      finalAmount,
      `order_${order.id}`,
      `Оплата товара: ${product.name}`,
      method
    );

    if (!invoice) {
      await ctx.reply("❌ Ошибка создания платежа. Попробуйте позже.");
      return;
    }

    const { db } = await import("@/db");
    const { orders: ordersTable } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    await db
      .update(ordersTable)
      .set({ externalPaymentId: invoice.paymentId })
      .where(eq(ordersTable.id, order.id));

    if (!invoice.paymentUrl) {
      await ctx.reply("❌ Не удалось получить ссылку на оплату. Попробуйте позже.");
      return;
    }

    const emoji = method === "sbp" ? "💳" : "🏦";
    const label = method === "sbp" ? "СБП" : "банковской картой";
    await ctx.replyWithHTML(
      `${emoji} <b>Оплата ${label}</b>\n\n` +
        `📦 Товар: ${product.name}\n` +
        (couponCode ? `🏷 Купон: ${couponCode} (-${discountAmt > 0 ? formatMoney(discountAmt) : discountPercent + "%"})\n` : "") +
        `💰 Сумма: ${amountLabel}\n\n` +
        `Нажмите кнопку ниже для оплаты:`,
      Markup.inlineKeyboard([
        [Markup.button.url(`${emoji} Оплатить ${label}`, invoice.paymentUrl)],
      ])
    );
  } else if (method === "cryptobot") {
    // Используем закупочный курс
    const usdRate = await getLiveUsdRate();
    const amountUsdt = rubToUsdt(baseAmount, usdRate);

    if (!CRYPTOBOT_TOKEN) {
      await ctx.replyWithHTML(
        `🪙 <b>Оплата CryptoBot</b>\n\n` +
          `Товар: ${product.name}\n` +
          `Сумма: ${formatMoney(baseAmount)} (≈ ${amountUsdt} USDT)\n` +
          (couponCode ? `🏷 Купон: ${couponCode} (-${discountAmt > 0 ? formatMoney(discountAmt) : discountPercent + "%"})\n` : "") +
          `\n⚠️ CryptoBot не настроен. ID заказа: ${order.id}`
      );
      return;
    }

    const invoice = await createCryptoBotInvoice(
      amountUsdt,
      `Оплата товара: ${product.name}`,
      `order_${order.id}`
    );

    if (!invoice) {
      await ctx.reply("❌ Ошибка создания платежа CryptoBot. Попробуйте позже.");
      return;
    }

    const { db } = await import("@/db");
    const { orders: ordersTable } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    await db
      .update(ordersTable)
      .set({ externalPaymentId: invoice.invoiceId })
      .where(eq(ordersTable.id, order.id));

    await ctx.replyWithHTML(
      `🪙 <b>Оплата CryptoBot</b>\n\n` +
        `📦 Товар: ${product.name}\n` +
        (couponCode ? `🏷 Купон: ${couponCode} (-${discountAmt > 0 ? formatMoney(discountAmt) : discountPercent + "%"})\n` : "") +
        `💰 Сумма: ${formatMoney(baseAmount)}\n` +
        `💵 Курс (закупочный): ${usdRate} ₽/$\n` +
        `💎 USDT: <b>${amountUsdt} USDT</b>\n\n` +
        `Нажмите кнопку для оплаты:`,
      Markup.inlineKeyboard([
        [Markup.button.url("🪙 Оплатить через CryptoBot", invoice.invoiceUrl)],
      ])
    );
  }

  if (couponCode && discountAmt > 0) {
    await useCoupon(couponCode, discountAmt);
  }
}

// ─── Выдача товара после оплаты ───────────────────────────────────────────────
export async function deliverOrder(
  ctx: Context,
  orderId: number,
  buyerTelegramId: number
) {
  const { db } = await import("@/db");
  const { orders: ordersTable } = await import("@/db/schema");
  const { eq } = await import("drizzle-orm");

  const orderRows = await db
    .select()
    .from(ordersTable)
    .where(eq(ordersTable.id, orderId))
    .limit(1);
  const order = orderRows[0];

  if (!order) {
    await ctx.reply(`❌ Заказ #${orderId} не найден.`);
    return;
  }
  if (order.status === "paid") {
    await ctx.reply(`ℹ️ Заказ #${orderId} уже выполнен.`);
    return;
  }

  const product = await getProductById(order.productId);
  if (!product) {
    await ctx.reply(`❌ Товар не найден.`);
    return;
  }

  let deliveredContent = "";
  if (product.productType === "invite_link" && product.channelId) {
    try {
      const inviteLink = await ctx.telegram.createChatInviteLink(
        product.channelId,
        { creates_join_request: false, member_limit: 1 }
      );
      deliveredContent = inviteLink.invite_link;
    } catch (e) {
      console.error("Ошибка создания ссылки:", e);
      deliveredContent =
        "❌ Не удалось создать ссылку. Обратитесь к администратору.";
    }
  } else if (product.productType === "digital" && product.digitalContent) {
    deliveredContent = product.digitalContent;
  }

  await markOrderPaid(orderId, deliveredContent);
  const purchaseResult = await recordPurchase(buyerTelegramId, parseFloat(order.amount), product.name);

  try {
    if (product.productType === "invite_link") {
      await ctx.telegram.sendMessage(
        buyerTelegramId,
        `✅ <b>Оплата подтверждена!</b>\n\n` +
          `📦 Товар: ${product.name}\n\n` +
          `🔗 Ваша одноразовая ссылка:\n${deliveredContent}\n\n` +
          `⚠️ Ссылка одноразовая — не передавайте её!`,
        { parse_mode: "HTML" }
      );
    } else {
      await ctx.telegram.sendMessage(
        buyerTelegramId,
        `✅ <b>Оплата подтверждена!</b>\n\n` +
          `📦 Товар: ${product.name}\n\n` +
          `📋 Ваш контент:\n${deliveredContent}`,
        { parse_mode: "HTML" }
      );
    }
  } catch (e) {
    console.error("Ошибка отправки товара:", e);
  }

  await ctx.reply(
    `✅ Заказ #${orderId} выполнен.\n` +
      `Пользователю ${buyerTelegramId} отправлен товар «${product.name}».`,
    { parse_mode: "HTML" }
  );

  const buyer = await getUserByTelegramId(buyerTelegramId);
  if (buyer?.referredBy) {
    const commission = purchaseResult.commission;
    const commPct = purchaseResult.commissionPercent;
    try {
      await ctx.telegram.sendMessage(
        buyer.referredBy,
        `🎉 <b>Реферальная комиссия!</b>\n\n` +
          `Ваш реферал ${displayName(buyer.username, buyer.firstName)} купил «${product.name}».\n` +
          `💰 Ваша комиссия (${commPct}%): ${formatMoney(commission)}\n\n` +
          `/balance — ваш баланс\n` +
          `/mystats — ваша статистика`,
        { parse_mode: "HTML" }
      );
    } catch {
      // реферер недоступен
    }
  }
}
