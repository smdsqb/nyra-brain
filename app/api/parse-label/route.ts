/**
 * /api/parse-label — structured label extraction (PARSING step of dose
 * verification). Takes a burst of JPEG frames and returns strict JSON via the
 * Gemini API's structured output (server-held key). Runs server-side so the
 * ESP32 glasses can call it exactly like the browser does.
 */

import { GoogleGenAI, Type } from "@google/genai";
import { NextResponse, type NextRequest } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { VISION_MODEL } from "@/lib/prompts";
import { matchLabelToSchedule } from "@/lib/label-match";
import type { LabelParse } from "@/lib/types";

export const runtime = "nodejs";

interface ParseBody {
  frames?: unknown;
}

const LABEL_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    drug_name: { type: Type.STRING, description: "Medicine name exactly as printed on the label (brand and/or generic)." },
    strength_text: { type: Type.STRING, description: "Strength as printed, e.g. '500 mg', '0.5 g', '1 mg'." },
    expiry_date: { type: Type.STRING, description: "Expiry date as YYYY-MM-DD; null when not visible or unreadable." },
    multiple_bottles: { type: Type.BOOLEAN, description: "True when MORE THAN ONE medicine bottle/strip is visible in the frame." },
    bottle_visible: { type: Type.BOOLEAN, description: "False when no medicine bottle is visible at all." },
    image_quality: { type: Type.STRING, description: "'good' when the label text is readable; 'blurry' when out of focus; 'dark' when too dark to read." },
    generic_name: { type: Type.STRING, description: "Generic/chemical name when printed separately (e.g. 'Metformin HCl'); null otherwise." },
    form: { type: Type.STRING, description: "tablet / capsule / syrup / injection / strip / box / bottle; null if unclear." },
    manufacturer: { type: Type.STRING, description: "Manufacturer as printed; null if not visible." },
    purpose_text: { type: Type.STRING, description: "What the label says the medicine is FOR, only if printed on it; never inferred." },
    label_language: { type: Type.STRING, description: "Main language(s) of the label text, e.g. 'English', 'Hindi + English'." },
    printed_warnings: { type: Type.STRING, description: "Safety text printed on the label (warnings, 'Schedule H', 'Keep out of reach of children'); null if none visible." },
  },
  required: ["drug_name", "strength_text", "expiry_date", "multiple_bottles", "bottle_visible", "image_quality"],
} as const;

const PROMPT = `These frames show what the user's camera is pointing at — usually a medicine held up to be identified or checked before a dose.
ANY packaging counts: white or coloured bottles, blister strips, foil-backed tablets, cardboard boxes, sachets, tubes, strip caps, syrups. Any colour scheme, any printing style.
LABELS IN ANY LANGUAGE: English, Hindi, Telugu, Tamil, Bengali, Urdu, Malayalam, or mixed. Read the script as-is; report the printed names in their original form (transliterate the brand name only if it is printed in a non-Latin script). Drug names often use a mix of upper/lower case, tiny fonts, curved text around a cap, or vertical text on a strip edge — read them carefully.
Read the label. Return exactly one JSON object describing it.
Rules:
- drug_name: the most prominent medicine name printed (brand or generic). If several names appear, choose the one printed largest / on the front panel.
- strength_text: the numeric strength with its unit, exactly as printed ('500 mg', '0.5 g', '1 mg', '5 ml/5mg').
- expiry_date: the expiry/manufacturing date converted to YYYY-MM-DD (for MM/YYYY use the last day of that month). null if unreadable.
- generic_name: the generic/chemical name when it is printed separately from the brand name; null otherwise.
- form: what the packaging suggests (tablet strip, bottle, box, tube...).
- manufacturer / purpose_text: ONLY what is actually printed. Never infer a purpose from the name.
- multiple_bottles: true if more than one medicine pack is visible — in that case read the one closest to the camera centre and say multiple_bottles=true.
- bottle_visible: false if no medicine packaging is visible at all.
- image_quality: judge honestly — 'blurry' or 'dark' when the label text is not clearly readable.
NEVER GUESS. An unreadable name is reported as best-effort with image_quality 'blurry'; a missing value is null. Partial text is better than an invented full name — if only part of the name is legible, print exactly the legible part.`;

export async function POST(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json({ error: "GEMINI_API_KEY is not set" }, { status: 500 });
  }

  let body: ParseBody;
  try {
    body = (await req.json()) as ParseBody;
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const frames = Array.isArray(body.frames) ? body.frames.filter((f): f is string => typeof f === "string").slice(0, 3) : [];
  if (frames.length === 0) {
    return NextResponse.json({ error: "frames: provide 1-3 base64 JPEG strings" }, { status: 400 });
  }

  const ai = new GoogleGenAI({ apiKey });
  try {
    const response = await ai.models.generateContent({
      model: VISION_MODEL,
      contents: [
        {
          role: "user",
          parts: [
            ...frames.map((f) => ({ inlineData: { mimeType: "image/jpeg", data: f } })),
            { text: PROMPT },
          ],
        },
      ],
      config: {
        responseMimeType: "application/json",
        responseSchema: LABEL_SCHEMA,
        temperature: 0,
      },
    });

    const text = response.text ?? "";
    const parsed = JSON.parse(text) as LabelParse;
    // WHICH medicine is it? Matched against the user's schedule server-side so
    // every caller (browser, ESP32 glasses, live harness) gets the same safe
    // verdict, including the exact sentence Nyra may speak.
    const match = matchLabelToSchedule(parsed, store.schedule);
    addEvent(store, "api", "label_parsed", `Vision parse: ${parsed.drug_name} ${parsed.strength_text} (quality: ${parsed.image_quality}; matched: ${match.matched ? `${match.item?.drugGeneric} via ${match.via}` : "no"})`, "info", { parse: parsed as unknown as Record<string, unknown>, match });
    return NextResponse.json({ ok: true, parse: parsed, match, model: VISION_MODEL });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addEvent(store, "api", "label_parse_error", `Vision parse failed: ${message}`, "warning");
    return NextResponse.json({ ok: false, error: `Label parse failed: ${message}` }, { status: 502 });
  }
}
