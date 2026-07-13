import { NextRequest, NextResponse } from "next/server";
import { createBot } from "@/lib/bot/bot";
import { getOrderByExternalId, getProductById, markOrderPaid, recordPurchase, getUserByTelegramId, formatMoney } from "@/lib/bot/helpers";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();

    const secretKey = process.env.PLATEGA_SECRET_KEY ?? "";
    if (secretKey) {
      const signature =
        req.headers.get("x-signature") ??
        req.headers.get("x-api-sign") ??
        req.headers.get("x-platega-signature") ??
        "";
      if (signature) {
        const crypto = await import("crypto");
        const expected = crypto
          .createHmac("sha256", secretKey)
          .update(JSON.stringify(body))
          .digest("hex");
        if (expected !== signature) {
          console.warn("Platega: неверная подпись webhook");
          return NextResponse.json(
            { ok: false, error: "Invalid signature" },
            { status: 401 }
          );
        }
      }
    }

    console.log("Platega webhook body:", JSON.stringify(body));

    const status =
      body.status ??
      body.payment_status ??
      body.state;
    const orderId_raw = body.order_id ?? body.orderId ?? body.payload;
    const paymentId = body.transaction_id ?? body.id ?? body.payment_id;

    const isPaid =
      status === "confirmed" ||
      status === "paid" ||
      status === "success" ||
      status === "completed" ||
      status === "CONFIRMED";

    if (!isPaid) {
      console.log("Platega: игнорируем событие статуса:", status);
      return NextResponse.json({ ok: true, message: "Событие проигнорировано" });
    }

    let orderId: number | null = null;
    if (orderId_raw && String(orderId_raw).startsWith("order_")) {
      orderId = parseInt(String(orderId_raw).replace("order_", ""));
    }

    if (!orderId && paymentId) {
      const order = await getOrderByExternalId(String(paymentId));
      if (order) orderId = order.id;
    }

    if (!orderId) {
      console.error("Platega webhook: заказ не найден", body);
      return NextResponse.json({ ok: true });
    }

    const { db } = await import("@/db");
    const { orders } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");

    const orderRows = await db
      .select()
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1);
    const order = orderRows[0];

    if (!order || order.status === "paid") {
      return NextResponse.json({ ok: true });
    }

    const bot = createBot();
    if (!bot) return NextResponse.json({ ok: true });

    await processOrderDelivery(orderId, order.buyerTelegramId, bot, order.paymentMethod);

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("Platega webhook error:", err);
    return NextResponse.json(
      { ok: false, error: String(err) },
      { status: 500 }
    );
  }
}

export async function GET() {
  return NextResponse.json({ ok: true, message: "Platega webhook активен" });
}

async function processOrderDelivery(
  orderId: number,
  buyerTelegramId: number,
  bot: NonNullable<ReturnType<typeof createBot>>,
  paymentMethod: string
) {
  const { db } = await import("@/db");
  const { orders } = await import("@/db/schema");
  const { eq } = await import("drizzle-orm");

  const orderRows = await db
    .select()
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  const order = orderRows[0];
  if (!order || order.status === "paid") return;

  const product = await getProductById(order.productId);
  if (!product) return;

  let deliveredContent = "";
  if (product.productType === "invite_link" && product.channelId) {
    try {
      const inviteLink = await bot.telegram.createChatInviteLink(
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

  const methodLabel: Record<string, string> = {
    sbp: "СБП",
    card: "банковской картой",
  };
  const label = methodLabel[paymentMethod] ?? paymentMethod;

  try {
    if (product.productType === "invite_link") {
      await bot.telegram.sendMessage(
        buyerTelegramId,
        `✅ <b>Оплата ${label} подтверждена!</b>\n\n` +
          `📦 Товар: ${product.name}\n\n` +
          `🔗 Ваша одноразовая ссылка:\n${deliveredContent}\n\n` +
          `⚠️ Ссылка одноразовая — не передавайте её другим!`,
        { parse_mode: "HTML" }
      );
    } else {
      await bot.telegram.sendMessage(
        buyerTelegramId,
        `✅ <b>Оплата ${label} подтверждена!</b>\n\n` +
          `📦 Товар: ${product.name}\n\n` +
          `📋 Ваш контент:\n${deliveredContent}`,
        { parse_mode: "HTML" }
      );
    }
  } catch (e) {
    console.error("Ошибка отправки товара:", e);
  }

  const buyer = await getUserByTelegramId(buyerTelegramId);
  if (buyer?.referredBy) {
    const commission = purchaseResult.commission;
    const commPct = purchaseResult.commissionPercent;
    try {
      await bot.telegram.sendMessage(
        buyer.referredBy,
        `🎉 <b>Вы получили реферальную комиссию!</b>\n\n` +
          `Ваш реферал купил «${product.name}».\n` +
          `💰 Ваша комиссия (${commPct}%): ${formatMoney(commission)}\n\n` +
          `/balance — ваш баланс`,
        { parse_mode: "HTML" }
      );
    } catch {
      // реферер недоступен
    }
  }
}
