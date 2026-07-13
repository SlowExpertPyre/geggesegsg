import { NextRequest, NextResponse } from "next/server";
import { createBot } from "@/lib/bot/bot";
import { getOrderByExternalId, getProductById, markOrderPaid, recordPurchase, getUserByTelegramId, formatMoney } from "@/lib/bot/helpers";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();

    const cryptoBotToken = process.env.CRYPTOBOT_TOKEN ?? "";
    const signature = req.headers.get("crypto-pay-api-signature");

    if (cryptoBotToken && signature) {
      const crypto = await import("crypto");
      const secret = crypto.createHash("sha256").update(cryptoBotToken).digest();
      const checkString = JSON.stringify(body);
      const hmac = crypto.createHmac("sha256", secret).update(checkString).digest("hex");
      if (hmac !== signature) {
        console.warn("CryptoBot: неверная подпись webhook");
        return NextResponse.json(
          { ok: false, error: "Invalid signature" },
          { status: 401 }
        );
      }
    }

    if (body.update_type === "invoice_paid") {
      const invoice = body.payload;
      const invoiceId = String(invoice.invoice_id);
      const payload = invoice.payload; // "order_123"

      let orderId: number | null = null;
      if (payload && payload.startsWith("order_")) {
        orderId = parseInt(payload.replace("order_", ""));
      }

      if (!orderId) {
        const order = await getOrderByExternalId(invoiceId);
        if (order) orderId = order.id;
      }

      if (!orderId) {
        console.error("CryptoBot webhook: заказ не найден для invoice", invoiceId);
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

      await processOrderDelivery(orderId, order.buyerTelegramId, bot);
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("CryptoBot webhook error:", err);
    return NextResponse.json(
      { ok: false, error: String(err) },
      { status: 500 }
    );
  }
}

export async function GET() {
  return NextResponse.json({ ok: true, message: "CryptoBot webhook активен" });
}

async function processOrderDelivery(
  orderId: number,
  buyerTelegramId: number,
  bot: NonNullable<ReturnType<typeof createBot>>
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

  try {
    if (product.productType === "invite_link") {
      await bot.telegram.sendMessage(
        buyerTelegramId,
        `✅ <b>Оплата CryptoBot подтверждена!</b>\n\n` +
          `📦 Товар: ${product.name}\n\n` +
          `🔗 Ваша одноразовая ссылка:\n${deliveredContent}\n\n` +
          `⚠️ Ссылка одноразовая — не передавайте её!`,
        { parse_mode: "HTML" }
      );
    } else {
      await bot.telegram.sendMessage(
        buyerTelegramId,
        `✅ <b>Оплата CryptoBot подтверждена!</b>\n\n` +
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
        `🎉 <b>Реферальная комиссия!</b>\n\n` +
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
