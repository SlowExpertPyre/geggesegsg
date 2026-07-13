import { getPublicProfile, getTopByRefPurchases, calcDynamicCommissionPercent } from "@/lib/bot/helpers";
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

function formatMoney(val: string | number | null | undefined): string {
  const n = parseFloat(String(val ?? "0"));
  return n.toLocaleString("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " ₽";
}

function getMedalEmoji(rank: number): string {
  if (rank === 1) return "🥇";
  if (rank === 2) return "🥈";
  if (rank === 3) return "🥉";
  if (rank <= 5) return ["4️⃣", "5️⃣"][rank - 4] ?? "🏅";
  return "🏅";
}

function getRankBadgeColor(rank: number): string {
  if (rank === 1) return "from-yellow-400 to-amber-500";
  if (rank === 2) return "from-slate-300 to-slate-400";
  if (rank === 3) return "from-amber-600 to-amber-700";
  if (rank <= 5) return "from-blue-500 to-blue-600";
  return "from-slate-500 to-slate-600";
}

function getProgressToNextLevel(totalRefPurchases: number): {
  current: number;
  next: number;
  progress: number;
  nextPct: number;
} {
  if (totalRefPurchases < 5000) {
    return {
      current: totalRefPurchases,
      next: 5000,
      progress: (totalRefPurchases / 5000) * 100,
      nextPct: 50,
    };
  }
  const step = Math.floor((totalRefPurchases - 5000) / 1000);
  const levelStart = 5000 + step * 1000;
  const levelEnd = levelStart + 1000;
  return {
    current: totalRefPurchases - levelStart,
    next: 1000,
    progress: ((totalRefPurchases - levelStart) / 1000) * 100,
    nextPct: 51 + step,
  };
}

export default async function ProfilePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const telegramId = parseInt(id);

  if (isNaN(telegramId)) {
    notFound();
  }

  const [profile, top5] = await Promise.all([
    getPublicProfile(telegramId),
    getTopByRefPurchases(5),
  ]);

  if (!profile) {
    notFound();
  }

  const displayName = profile.username
    ? `@${profile.username}`
    : profile.firstName ?? `User #${telegramId}`;

  const topIds = top5.map((t) => t.telegramId);
  const isInTop5 = topIds.includes(telegramId);

  const progress = getProgressToNextLevel(profile.totalRefPurchases);
  const progressPercent = Math.min(progress.progress, 100);

  const commissionColor =
    profile.commissionPercent >= 55
      ? "text-purple-400"
      : profile.commissionPercent >= 50
      ? "text-green-400"
      : "text-blue-400";

  return (
    <main className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-950 to-slate-900 text-white">
      {/* Header */}
      <header className="border-b border-white/10 bg-white/5 backdrop-blur-sm">
        <div className="max-w-2xl mx-auto px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-blue-500 flex items-center justify-center text-lg">🤖</div>
            <span className="font-semibold text-slate-200">Реферальный профиль</span>
          </div>
          <span className="text-xs text-slate-500">ID: {telegramId}</span>
        </div>
      </header>

      <div className="max-w-2xl mx-auto px-4 py-8 space-y-6">
        {/* Карточка профиля */}
        <div className="rounded-3xl bg-gradient-to-br from-blue-600/20 to-purple-600/20 border border-white/10 p-8 text-center relative overflow-hidden">
          {/* Декоративный фон */}
          <div className="absolute inset-0 bg-gradient-to-br from-blue-500/5 to-purple-500/5 pointer-events-none" />

          {/* Аватар */}
          <div className="relative inline-flex mb-4">
            <div className="w-24 h-24 rounded-full bg-gradient-to-br from-blue-500 to-purple-600 flex items-center justify-center text-4xl font-bold shadow-2xl shadow-blue-500/30">
              {(profile.username?.[0] ?? profile.firstName?.[0] ?? "U").toUpperCase()}
            </div>
            {/* Медаль */}
            {profile.rank <= 5 && (
              <div className="absolute -bottom-1 -right-1 w-8 h-8 rounded-full bg-slate-900 flex items-center justify-center text-lg border-2 border-white/20">
                {getMedalEmoji(profile.rank)}
              </div>
            )}
          </div>

          <h1 className="text-2xl font-bold mb-1">{displayName}</h1>
          {profile.username && profile.firstName && (
            <p className="text-slate-400 text-sm mb-3">{profile.firstName}</p>
          )}

          {/* Место в рейтинге */}
          <div className={`inline-flex items-center gap-2 px-4 py-2 rounded-full bg-gradient-to-r ${getRankBadgeColor(profile.rank)} text-white font-semibold text-sm mb-4`}>
            {profile.rank <= 5 ? getMedalEmoji(profile.rank) : "🏅"} #{profile.rank} в рейтинге
          </div>

          {/* Дата регистрации */}
          <p className="text-slate-500 text-xs">
            В системе с {new Date(profile.joinedAt).toLocaleDateString("ru-RU", {
              day: "numeric",
              month: "long",
              year: "numeric",
            })}
          </p>
        </div>

        {/* Основные метрики */}
        <div className="grid grid-cols-2 gap-4">
          {[
            {
              label: "Рефералов привлечено",
              value: profile.referredCount,
              icon: "👥",
              color: "from-blue-500/20 to-blue-600/20",
              border: "border-blue-500/30",
            },
            {
              label: "Сделали покупку",
              value: profile.uniqueBuyers,
              icon: "🛒",
              color: "from-green-500/20 to-green-600/20",
              border: "border-green-500/30",
            },
            {
              label: "Покупок рефералов",
              value: profile.refPurchasesCount,
              icon: "📦",
              color: "from-purple-500/20 to-purple-600/20",
              border: "border-purple-500/30",
            },
            {
              label: "Кликов по ссылке",
              value: profile.clickCount,
              icon: "👆",
              color: "from-amber-500/20 to-amber-600/20",
              border: "border-amber-500/30",
            },
          ].map((item) => (
            <div
              key={item.label}
              className={`rounded-2xl bg-gradient-to-br ${item.color} border ${item.border} p-5 text-center`}
            >
              <div className="text-2xl mb-2">{item.icon}</div>
              <div className="text-3xl font-bold mb-1">{item.value.toLocaleString("ru-RU")}</div>
              <div className="text-xs text-slate-400">{item.label}</div>
            </div>
          ))}
        </div>

        {/* Объём и комиссия */}
        <div className="rounded-2xl bg-white/5 border border-white/10 p-6 space-y-4">
          <h2 className="text-lg font-semibold flex items-center gap-2">
            <span>💰</span> Финансовая статистика
          </h2>

          <div className="space-y-3">
            <div className="flex justify-between items-center py-2 border-b border-white/5">
              <span className="text-slate-400 text-sm">Объём покупок рефералов</span>
              <span className="font-bold text-green-400">{formatMoney(profile.refRevenue)}</span>
            </div>

            <div className="flex justify-between items-center py-2 border-b border-white/5">
              <span className="text-slate-400 text-sm">Текущая комиссия</span>
              <span className={`font-bold text-lg ${commissionColor}`}>
                {profile.commissionPercent}%
              </span>
            </div>
          </div>

          {/* Прогресс до следующего уровня */}
          <div className="space-y-2">
            <div className="flex justify-between text-xs text-slate-400">
              <span>До {profile.nextPercent}% комиссии</span>
              <span>
                {formatMoney(progress.current)} / {formatMoney(progress.next)}
              </span>
            </div>
            <div className="w-full h-2 bg-white/10 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-blue-500 to-purple-500 rounded-full transition-all duration-500"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <p className="text-xs text-slate-500 text-center">
              {progress.nextPct > profile.commissionPercent
                ? `Осталось ${formatMoney(progress.next - progress.current)} до ${profile.nextPercent}% комиссии`
                : `Цель достигнута! Комиссия ${profile.commissionPercent}%`}
            </p>
          </div>
        </div>

        {/* Топ-5 рядом */}
        {top5.length > 0 && (
          <div className="rounded-2xl bg-white/5 border border-white/10 p-6">
            <h2 className="text-lg font-semibold mb-4 flex items-center gap-2">
              <span>🏆</span> Топ-5 рефералов
            </h2>
            <div className="space-y-3">
              {top5.map((t, i) => {
                const isCurrentUser = t.telegramId === telegramId;
                const tName = t.username ? `@${t.username}` : t.firstName ?? `User #${t.telegramId}`;
                const pct = calcDynamicCommissionPercent(parseFloat(t.totalRefPurchases.toString()));
                return (
                  <div
                    key={t.telegramId}
                    className={`flex items-center gap-3 p-3 rounded-xl transition-colors ${
                      isCurrentUser
                        ? "bg-blue-500/20 border border-blue-500/30"
                        : "bg-white/3 hover:bg-white/5"
                    }`}
                  >
                    <span className="text-2xl w-8 text-center">{getMedalEmoji(i + 1)}</span>
                    <div className="flex-1 min-w-0">
                      <p className="font-medium text-sm truncate">
                        {tName} {isCurrentUser && <span className="text-blue-400 text-xs">(вы)</span>}
                      </p>
                      <p className="text-xs text-slate-400">
                        {formatMoney(t.totalRefPurchases)} · {pct}%
                      </p>
                    </div>
                    <span className="text-xs font-bold text-slate-300">#{i + 1}</span>
                  </div>
                );
              })}
            </div>

            {/* Если не в топ-5 — показываем место пользователя */}
            {!isInTop5 && profile.rank > 5 && (
              <>
                <div className="text-center text-slate-600 text-xs my-2">• • •</div>
                <div className="flex items-center gap-3 p-3 rounded-xl bg-blue-500/20 border border-blue-500/30">
                  <span className="text-xl w-8 text-center">🏅</span>
                  <div className="flex-1 min-w-0">
                    <p className="font-medium text-sm truncate">
                      {displayName} <span className="text-blue-400 text-xs">(вы)</span>
                    </p>
                    <p className="text-xs text-slate-400">
                      {formatMoney(profile.totalRefPurchases)} · {profile.commissionPercent}%
                    </p>
                  </div>
                  <span className="text-xs font-bold text-slate-300">#{profile.rank}</span>
                </div>
              </>
            )}
          </div>
        )}

        {/* Как работает система */}
        <div className="rounded-2xl bg-white/5 border border-white/10 p-6">
          <h2 className="text-lg font-semibold mb-4 flex items-center gap-2">
            <span>📊</span> Система комиссий
          </h2>
          <div className="space-y-2 text-sm">
            {[
              { range: "0 – 4 999 ₽", pct: "40%", active: profile.totalRefPurchases < 5000 },
              { range: "5 000 – 5 999 ₽", pct: "50%", active: profile.totalRefPurchases >= 5000 && profile.totalRefPurchases < 6000 },
              { range: "6 000 – 6 999 ₽", pct: "51%", active: profile.totalRefPurchases >= 6000 && profile.totalRefPurchases < 7000 },
              { range: "7 000 – 7 999 ₽", pct: "52%", active: profile.totalRefPurchases >= 7000 && profile.totalRefPurchases < 8000 },
              { range: "8 000+ ₽", pct: "53%+", active: profile.totalRefPurchases >= 8000 },
            ].map((row) => (
              <div
                key={row.range}
                className={`flex justify-between items-center py-2 px-3 rounded-lg ${
                  row.active
                    ? "bg-blue-500/20 border border-blue-500/30"
                    : "bg-white/3"
                }`}
              >
                <span className={row.active ? "text-blue-300" : "text-slate-400"}>
                  {row.range}
                </span>
                <span className={`font-bold ${row.active ? "text-blue-300" : "text-slate-500"}`}>
                  {row.pct}
                  {row.active && " ← текущий"}
                </span>
              </div>
            ))}
          </div>
          <p className="text-xs text-slate-500 mt-3 text-center">
            После 5 000 ₽ покупок рефералов: каждые 1 000 ₽ = +1% к комиссии
          </p>
        </div>

        {/* Футер */}
        <div className="text-center py-4">
          <p className="text-slate-600 text-xs">
            Профиль обновляется в реальном времени · Данные актуальны
          </p>
        </div>
      </div>
    </main>
  );
}
