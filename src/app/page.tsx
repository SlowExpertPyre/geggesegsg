import { db } from "@/db";
import { sql } from "drizzle-orm";
import { getTotalStats, getActiveProducts, getAllCoupons, getRecentOrders, getTopByRefPurchases, getPendingWithdrawals, calcDynamicCommissionPercent } from "@/lib/bot/helpers";

export const dynamic = "force-dynamic";

function formatMoney(val: string | number | null | undefined): string {
  const n = parseFloat(String(val ?? "0"));
  return n.toLocaleString("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " ₽";
}

const MEDALS = ["🥇", "🥈", "🥉", "4️⃣", "5️⃣"];

export default async function HomePage() {
  await db.execute(sql`SELECT 1`);

  const [stats, products, coupons, orders, topReferrals, pendingWithdrawals] = await Promise.all([
    getTotalStats(),
    getActiveProducts(),
    getAllCoupons(),
    getRecentOrders(10),
    getTopByRefPurchases(5),
    getPendingWithdrawals(),
  ]);

  const botUsername = process.env.TELEGRAM_BOT_USERNAME ?? "—";
  const webhookUrl = process.env.WEBHOOK_BASE_URL ?? "—";
  const hasCryptoBot = !!process.env.CRYPTOBOT_TOKEN;
  const hasPlatega = !!process.env.PLATEGA_MERCHANT_ID;
  const hasStars = !!process.env.STARS_RECIPIENT_USERNAME;
  const usdRate = process.env.USD_TO_RUB_RATE ?? "авто (ЦБ РФ)";

  return (
    <main className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-950 to-slate-900 text-white">
      {/* Header */}
      <header className="border-b border-white/10 bg-white/5 backdrop-blur-sm">
        <div className="max-w-7xl mx-auto px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-500 flex items-center justify-center text-xl">🤖</div>
            <div>
              <h1 className="font-bold text-lg">Telegram Shop Bot</h1>
              <p className="text-xs text-slate-400">@{botUsername}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="px-3 py-1 rounded-full bg-green-500/20 text-green-400 text-xs font-medium border border-green-500/30">
              ● Активен
            </span>
          </div>
        </div>
      </header>

      <div className="max-w-7xl mx-auto px-6 py-8 space-y-8">

        {/* Статистика */}
        <section>
          <h2 className="text-xl font-semibold mb-4 text-slate-200">📊 Статистика</h2>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {[
              { label: "Пользователей", value: stats.users, icon: "👥", color: "blue" },
              { label: "Оплаченных заказов", value: stats.paidOrders, icon: "✅", color: "green" },
              { label: "Выручка (заказы)", value: formatMoney(stats.ordersRevenue), icon: "💰", color: "yellow" },
              { label: "Выплачено рефералам", value: formatMoney(stats.totalPaidOut), icon: "💎", color: "purple" },
            ].map((item) => (
              <div
                key={item.label}
                className="rounded-2xl bg-white/5 border border-white/10 p-5 hover:bg-white/10 transition-colors"
              >
                <div className="text-2xl mb-2">{item.icon}</div>
                <div className="text-2xl font-bold">{item.value}</div>
                <div className="text-sm text-slate-400 mt-1">{item.label}</div>
              </div>
            ))}
          </div>
        </section>

        {/* Заявки на вывод (если есть) */}
        {pendingWithdrawals.length > 0 && (
          <section className="rounded-2xl bg-amber-500/10 border border-amber-500/30 p-6">
            <h2 className="text-lg font-semibold mb-4 text-amber-400">⏳ Ожидают вывода ({pendingWithdrawals.length})</h2>
            <div className="space-y-2">
              {pendingWithdrawals.slice(0, 5).map((wd) => (
                <div key={wd.id} className="flex items-center justify-between p-3 rounded-xl bg-white/5 text-sm">
                  <div>
                    <span className="font-medium">#{wd.id}</span>
                    <span className="text-slate-400 ml-2">
                      {wd.username ? `@${wd.username}` : wd.firstName ?? wd.telegramId}
                    </span>
                  </div>
                  <div className="text-right">
                    <div className="font-bold text-amber-400">{formatMoney(wd.amountRub)}</div>
                    <div className="text-xs text-slate-500">{wd.amountUsdt} USDT</div>
                  </div>
                </div>
              ))}
            </div>
            <p className="text-xs text-slate-500 mt-3">
              Используйте /admin_withdrawals в боте для управления
            </p>
          </section>
        )}

        <div className="grid md:grid-cols-2 gap-6">

          {/* Настройка webhook */}
          <section className="rounded-2xl bg-white/5 border border-white/10 p-6">
            <h2 className="text-lg font-semibold mb-4">⚙️ Конфигурация</h2>
            <div className="space-y-3 text-sm">
              {[
                { label: "Bot Username", value: `@${botUsername}` },
                { label: "Webhook URL", value: webhookUrl !== "—" ? webhookUrl : "❌ Не задан" },
                { label: "Курс USD (закуп.)", value: usdRate + " ₽" },
                { label: "CryptoBot", value: hasCryptoBot ? "✅ Настроен" : "❌ Не настроен" },
                { label: "Platega (СБП/Карта)", value: hasPlatega ? "✅ Настроен" : "❌ Не настроен" },
                { label: "Stars", value: hasStars ? "✅ Настроен" : "❌ Не настроен" },
                { label: "Ожид. выводов", value: String(stats.pendingWithdrawals) },
              ].map((item) => (
                <div key={item.label} className="flex justify-between items-center py-2 border-b border-white/5 last:border-0">
                  <span className="text-slate-400">{item.label}</span>
                  <span className="font-mono text-xs max-w-[180px] truncate text-right">{item.value}</span>
                </div>
              ))}
            </div>
            <div className="mt-4 p-3 rounded-xl bg-blue-500/10 border border-blue-500/20 text-xs text-blue-300">
              <p className="font-semibold mb-1">🔗 Настройка Webhook:</p>
              <code className="block break-all text-blue-200">
                POST {webhookUrl}/api/telegram/webhook-setup
              </code>
            </div>
          </section>

          {/* Команды бота */}
          <section className="rounded-2xl bg-white/5 border border-white/10 p-6">
            <h2 className="text-lg font-semibold mb-4">🤖 Команды бота</h2>
            <div className="space-y-1 text-sm">
              <p className="text-slate-400 text-xs uppercase tracking-wider mb-2">Пользователи</p>
              {[
                ["/start", "Запуск + реферальная ссылка"],
                ["/shop", "Каталог товаров"],
                ["/mylink", "Реф. ссылка + % комиссии"],
                ["/mystats", "Статистика и место в рейтинге"],
                ["/balance", "Баланс реферала"],
                ["/withdraw", "Вывод средств (до 48 ч)"],
                ["/profile", "Публичный профиль"],
                ["/statistics", "Топ-5 рефералов"],
              ].map(([cmd, desc]) => (
                <div key={cmd} className="flex justify-between py-1">
                  <code className="text-blue-300 text-xs">{cmd}</code>
                  <span className="text-slate-400 text-xs">{desc}</span>
                </div>
              ))}
              <p className="text-slate-400 text-xs uppercase tracking-wider mb-2 mt-4">Администратор</p>
              {[
                ["/admin", "Главная панель"],
                ["/admin_products", "Список товаров"],
                ["/admin_add_product", "Добавить товар"],
                ["/admin_coupons", "Все купоны"],
                ["/admin_add_coupon", "Создать купон"],
                ["/admin_stats", "Статистика"],
                ["/admin_users", "Все пользователи"],
                ["/admin_orders", "Заказы"],
                ["/admin_top", "Топ рефералов"],
                ["/admin_withdrawals", "Заявки на вывод"],
                ["/admin_pay_withdrawal [id] [чек]", "Выплатить вывод"],
                ["/admin_reject_withdrawal [id]", "Отклонить вывод"],
              ].map(([cmd, desc]) => (
                <div key={cmd} className="flex justify-between py-1">
                  <code className="text-yellow-300 text-xs">{cmd}</code>
                  <span className="text-slate-400 text-xs text-right ml-2">{desc}</span>
                </div>
              ))}
            </div>
          </section>
        </div>

        <div className="grid md:grid-cols-3 gap-6">
          {/* Товары */}
          <section className="rounded-2xl bg-white/5 border border-white/10 p-6">
            <h2 className="text-lg font-semibold mb-4">📦 Товары ({products.length})</h2>
            {products.length === 0 ? (
              <p className="text-slate-400 text-sm">Товаров пока нет. Добавьте через /admin_add_product</p>
            ) : (
              <div className="space-y-3">
                {products.map((p) => (
                  <div key={p.id} className="p-3 rounded-xl bg-white/5 border border-white/5">
                    <div className="flex justify-between items-start">
                      <div>
                        <p className="font-medium text-sm">{p.name}</p>
                        <p className="text-xs text-slate-400 mt-1">
                          {p.productType === "invite_link" ? "🔗 Ссылка" : "📝 Цифровой"}
                        </p>
                      </div>
                      <span className="text-green-400 font-bold text-sm">{formatMoney(p.price)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Купоны */}
          <section className="rounded-2xl bg-white/5 border border-white/10 p-6">
            <h2 className="text-lg font-semibold mb-4">🏷 Купоны ({coupons.filter(c => c.isActive).length} активных)</h2>
            {coupons.length === 0 ? (
              <p className="text-slate-400 text-sm">Купонов нет. /admin_add_coupon</p>
            ) : (
              <div className="space-y-3">
                {coupons.slice(0, 5).map((c) => {
                  const discountStr = c.discountType === "fixed"
                    ? `-${formatMoney(c.discountFixed)}`
                    : `-${c.discountPercent}%`;
                  return (
                    <div key={c.id} className={`p-3 rounded-xl border ${c.isActive ? "bg-green-500/5 border-green-500/20" : "bg-white/3 border-white/5 opacity-60"}`}>
                      <div className="flex justify-between items-center">
                        <code className="text-xs font-bold">{c.code}</code>
                        <span className="text-xs text-green-400 font-bold">{discountStr}</span>
                      </div>
                      <p className="text-xs text-slate-500 mt-1">
                        {c.isActive ? "✅ Активен" : "❌ Отключён"} · {c.usageCount} использований
                      </p>
                    </div>
                  );
                })}
                {coupons.length > 5 && (
                  <p className="text-xs text-slate-500 text-center">...и ещё {coupons.length - 5}</p>
                )}
              </div>
            )}
          </section>

          {/* Топ рефералов */}
          <section className="rounded-2xl bg-white/5 border border-white/10 p-6">
            <h2 className="text-lg font-semibold mb-4">🏆 Топ-5 рефералов</h2>
            {topReferrals.length === 0 ? (
              <p className="text-slate-400 text-sm">Покупок рефералов пока нет</p>
            ) : (
              <div className="space-y-3">
                {topReferrals.map((r, i) => {
                  const name = r.username ? `@${r.username}` : r.firstName ?? `#${r.telegramId}`;
                  const pct = calcDynamicCommissionPercent(parseFloat(r.totalRefPurchases.toString()));
                  return (
                    <div key={r.telegramId} className="flex items-center gap-3">
                      <span className="text-lg">{MEDALS[i]}</span>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium truncate">{name}</p>
                        <p className="text-xs text-slate-400">{formatMoney(r.totalRefPurchases)} · {pct}%</p>
                      </div>
                      <a
                        href={`/profile/${r.telegramId}`}
                        className="text-xs text-blue-400 hover:text-blue-300 transition-colors"
                      >
                        Профиль →
                      </a>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {/* Последние заказы */}
        <section className="rounded-2xl bg-white/5 border border-white/10 p-6">
          <h2 className="text-lg font-semibold mb-4">📋 Последние заказы</h2>
          {orders.length === 0 ? (
            <p className="text-slate-400 text-sm">Заказов пока нет</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-slate-400 text-xs uppercase tracking-wider border-b border-white/10">
                    <th className="text-left py-2 pr-4">ID</th>
                    <th className="text-left py-2 pr-4">Покупатель</th>
                    <th className="text-left py-2 pr-4">Сумма</th>
                    <th className="text-left py-2 pr-4">Способ</th>
                    <th className="text-left py-2 pr-4">Статус</th>
                    <th className="text-left py-2">Дата</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {orders.map((o) => (
                    <tr key={o.id} className="hover:bg-white/3 transition-colors">
                      <td className="py-2 pr-4 font-mono text-xs text-slate-400">#{o.id}</td>
                      <td className="py-2 pr-4 font-mono text-xs">{o.buyerTelegramId}</td>
                      <td className="py-2 pr-4 font-bold text-green-400">{formatMoney(o.amount)}</td>
                      <td className="py-2 pr-4">
                        <span className="px-2 py-0.5 rounded-full bg-white/10 text-xs">{o.paymentMethod}</span>
                      </td>
                      <td className="py-2 pr-4">
                        <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${
                          o.status === "paid"
                            ? "bg-green-500/20 text-green-400"
                            : o.status === "pending"
                            ? "bg-amber-500/20 text-amber-400"
                            : "bg-red-500/20 text-red-400"
                        }`}>
                          {o.status === "paid" ? "✅ Оплачен" : o.status === "pending" ? "⏳ Ожидает" : "❌"}
                        </span>
                      </td>
                      <td className="py-2 text-slate-400 text-xs">
                        {new Date(o.createdAt).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Система комиссий */}
        <section className="rounded-2xl bg-white/5 border border-white/10 p-6">
          <h2 className="text-lg font-semibold mb-4">📊 Система динамических комиссий</h2>
          <div className="grid md:grid-cols-2 gap-4">
            <div>
              <p className="text-sm text-slate-300 mb-3">Базовый принцип начисления:</p>
              <div className="space-y-2 text-sm">
                {[
                  { range: "0 – 4 999 ₽ покупок", pct: "40%", desc: "Базовая комиссия" },
                  { range: "5 000 – 5 999 ₽", pct: "50%", desc: "После первого порога" },
                  { range: "6 000 – 6 999 ₽", pct: "51%", desc: "+1% каждые 1 000 ₽" },
                  { range: "7 000 – 7 999 ₽", pct: "52%", desc: "" },
                  { range: "8 000+ ₽", pct: "53%+", desc: "Неограниченный рост" },
                ].map((row) => (
                  <div key={row.range} className="flex items-center gap-3 p-2 rounded-lg bg-white/3">
                    <span className="text-slate-400 text-xs w-36 shrink-0">{row.range}</span>
                    <span className="font-bold text-blue-400 w-10">{row.pct}</span>
                    <span className="text-slate-500 text-xs">{row.desc}</span>
                  </div>
                ))}
              </div>
            </div>
            <div>
              <p className="text-sm text-slate-300 mb-3">Вывод средств:</p>
              <div className="space-y-2 text-sm">
                {[
                  { icon: "💰", text: "Минимум: 100 ₽" },
                  { icon: "💱", text: "Курс: закупочный (~ЦБ − 2₽)" },
                  { icon: "💵", text: "Выплата в USDT через CryptoBot чеки" },
                  { icon: "🕐", text: "Обработка до 48 часов" },
                  { icon: "📲", text: "Уведомление о выплате в бот" },
                ].map((item) => (
                  <div key={item.text} className="flex items-center gap-3 p-2 rounded-lg bg-white/3">
                    <span className="text-lg">{item.icon}</span>
                    <span className="text-slate-300 text-xs">{item.text}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>

      </div>
    </main>
  );
}
