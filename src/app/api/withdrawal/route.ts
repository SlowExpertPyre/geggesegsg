import { NextRequest, NextResponse } from "next/server";
import { createWithdrawalRequest, getAllWithdrawals } from "@/lib/bot/helpers";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const withdrawals = await getAllWithdrawals(50);
    return NextResponse.json({ ok: true, withdrawals });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: String(err) },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const { telegramId, username, firstName, amountRub, amountUsdt, rateUsed } =
      await req.json();

    if (!telegramId || !amountRub || !amountUsdt || !rateUsed) {
      return NextResponse.json(
        { ok: false, error: "Не все поля заполнены" },
        { status: 400 }
      );
    }

    const result = await createWithdrawalRequest({
      telegramId: Number(telegramId),
      username,
      firstName,
      amountRub: Number(amountRub),
      amountUsdt: Number(amountUsdt),
      rateUsed: Number(rateUsed),
    });

    if (!result.success) {
      return NextResponse.json(
        { ok: false, error: result.error },
        { status: 400 }
      );
    }

    return NextResponse.json({ ok: true, request: result.request });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: String(err) },
      { status: 500 }
    );
  }
}
