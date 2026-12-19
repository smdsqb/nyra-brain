/**
 * /api/proactive — the mega-mind's own initiative.
 *
 * The client polls this every ~90 s while "Nyra speaks first" is enabled.
 * The route surveys the session state (doses due but not taken, verification
 * pending, family alerts, how long the call has been quiet) and asks the fast
 * model — with the shared conductor memory — whether there is something worth
 * saying right now, and what. Returns { nudge: null } when there is not, so
 * silence is a first-class answer (no nagging).
 */

import { GoogleGenAI } from "@google/genai";
import { NextResponse } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { FAST_MODEL, conductorContext } from "@/lib/megamind";
import { PROACTIVE_INSTRUCTION } from "@/lib/prompts";

export const runtime = "nodejs";

const NUDGE_COOLDOWN_MS = 5 * 60_000;
const QUIET_WARN_MS = 30 * 60_000;

interface Situation {
  summary: string;
  shouldConsider: boolean;
}

/** Survey server state -> a compact situation brief for the composer. */
export function surveySituation(store: ReturnType<typeof getStore>, now = new Date()): Situation {
  const hour = Number(now.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", hour12: false }));
  const window: "morning" | "evening" = hour < 12 ? "morning" : hour < 20 ? "evening" : "evening";
  const today = now.toISOString().slice(0, 10);

  const dueNow = store.schedule.filter((s) => s.times.includes(window) && s.courseEndDate >= today);
  const takenKeys = new Set(store.doseTakenKeys);
  const dueNotTaken = dueNow.filter(
    (s) => !takenKeys.has(`${s.drugGeneric}:${s.strengthMg}:${window}:${today}`),
  );

  const lastNyra = [...store.conversation].reverse().find((t) => t.role === "nyra");
  const quietMs = lastNyra ? now.getTime() - new Date(lastNyra.ts).getTime() : null;

  const lastAlert = store.alerts[store.alerts.length - 1];
  const verificationPending = ["WAIT_FOR_BOTTLE", "CONFIRM", "WRONG_TIME", "NEED_BETTER_PHOTO"].includes(
    store.verification.state,
  );

  const parts: string[] = [];
  if (dueNotTaken.length > 0) {
    parts.push(
      `It is ${window} dose time and these medicines are still not taken: ${dueNotTaken
        .map((s) => `${s.drugGeneric} ${s.strengthMg}mg`)
        .join(", ")}. A gentle heads-up is appropriate (use the medication verification procedure if the user agrees to take them).`,
    );
  }
  if (verificationPending) parts.push(`A medication verification is mid-flow (state ${store.verification.state}).`);
  if (lastAlert && lastAlert.severity === "critical") parts.push(`A critical alert was raised earlier: "${lastAlert.title}".`);
  if (quietMs !== null && quietMs > QUIET_WARN_MS) {
    parts.push(`The call has been quiet for about ${Math.round(quietMs / 60000)} minutes. A warm check-in may be welcome.`);
  }

  return {
    summary: parts.length ? parts.join(" ") : "Nothing pending; no critical alerts; the call is flowing normally.",
    shouldConsider: parts.length > 0,
  };
}

export async function POST(): Promise<NextResponse> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return NextResponse.json({ error: "GEMINI_API_KEY is not set." }, { status: 500 });

  const store = getStore();
  const now = new Date();

  // Cooldown: never nudge twice within 5 minutes.
  const lastProactive = [...store.conversation].reverse().find((t) => t.role === "nyra" && t.text.startsWith("[proactive]"));
  if (lastProactive && now.getTime() - new Date(lastProactive.ts).getTime() < NUDGE_COOLDOWN_MS) {
    return NextResponse.json({ nudge: null, reason: "cooldown" });
  }

  const situation = surveySituation(store, now);
  if (!situation.shouldConsider) {
    return NextResponse.json({ nudge: null, reason: "nothing pending" });
  }

  const ai = new GoogleGenAI({ apiKey });
  try {
    const resp = await ai.models.generateContent({
      model: FAST_MODEL,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `${conductorContext(store, "fast", now)}\n\nSituation you noticed: ${situation.summary}\n\nCompose what you say now (or SKIP if the user should not be disturbed).`,
            },
          ],
        },
      ],
      config: { systemInstruction: PROACTIVE_INSTRUCTION, temperature: 0.9 },
    });
    const raw = (resp.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim();
    if (!raw || /^SKIP$/i.test(raw)) {
      addEvent(store, "system", "proactive_skip", situation.summary);
      return NextResponse.json({ nudge: null, reason: "model chose silence", situation: situation.summary });
    }
    const nudge = raw.replace(/^["']|["']$/g, "");
    store.conversation.push({ ts: now.toISOString(), role: "nyra", lane: "fast", model: FAST_MODEL, text: `[proactive] ${nudge}` });
    addEvent(store, "system", "proactive_nudge", nudge);
    return NextResponse.json({ nudge, situation: situation.summary, model: FAST_MODEL });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addEvent(store, "system", "proactive_error", message, "warning");
    return NextResponse.json({ error: `proactive tick failed: ${message}` }, { status: 502 });
  }
}

export async function GET(): Promise<NextResponse> {
  const store = getStore();
  const situation = surveySituation(store);
  return NextResponse.json({ situation: situation.summary, shouldConsider: situation.shouldConsider, conversation: store.conversation.slice(-10) });
}
