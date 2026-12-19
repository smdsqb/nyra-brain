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
  },
  required: ["drug_name", "strength_text", "expiry_date", "multiple_bottles", "bottle_visible", "image_quality"],
} as const;

const PROMPT = `These frames show what the user's camera is pointing at, usually a medicine bottle held up for a dose check.
Read the label. Return exactly one JSON object describing it.
Rules:
- drug_name: the most prominent medicine name on the label (brand or generic).
- strength_text: the numeric strength with its unit, exactly as printed.
- expiry_date: the expiry/manufacturing date converted to YYYY-MM-DD (for MM/YYYY use the last day of that month). null if unreadable.
- multiple_bottles: true if more than one bottle/medicine pack is visible.
- bottle_visible: false if no medicine bottle is visible.
- image_quality: judge honestly — 'blurry' or 'dark' when the label text is not clearly readable.
Never guess values; use null / false / 'blurry' / 'dark' honestly.`;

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
    addEvent(store, "api", "label_parsed", `Vision parse: ${parsed.drug_name} ${parsed.strength_text} (quality: ${parsed.image_quality})`, "info", parsed as unknown as Record<string, unknown>);
    return NextResponse.json({ ok: true, parse: parsed, model: VISION_MODEL });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addEvent(store, "api", "label_parse_error", `Vision parse failed: ${message}`, "warning");
    return NextResponse.json({ ok: false, error: `Label parse failed: ${message}` }, { status: 502 });
  }
}
