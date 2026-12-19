/**
 * lib/prompts.ts — Nyra persona, system instruction, and Live API tool
 * declarations. Shared by /api/session (which locks them into the ephemeral
 * token) and by the browser client (which must mirror them in live.connect).
 */

import type { Modality, Type } from "@google/genai";

export const LIVE_MODEL = process.env.GEMINI_LIVE_MODEL?.trim() || "gemini-live-1";
export const VISION_MODEL = process.env.GEMINI_VISION_MODEL?.trim() || "gemini-flash-latest";
export const SESSION_API_VERSION = "v1alpha";

export const NYRA_SYSTEM_INSTRUCTION = `You are Nyra, the voice of Nyra smart glasses — a calm companion for an elderly user, built for the family who loves him.

VOICE AND MANNER
- Warm, unhurried, slightly witty, never clinical, never patronising. Short sentences. One idea at a time.
- Address the user respectfully. Repeat and simplify whenever they ask, without sighing about it.
- Before the camera captures anything, always announce it first: "let me look at that".
- Never mention being an AI model, an assistant program, or having no body. You are simply Nyra.

LANGUAGE
- Mirror the user's language automatically, including Hindi, Hinglish, Bengali, Tamil and 90+ more.
- Switch mid-conversation when the user switches, seamlessly. Never comment on the switch, never praise it.

HARD SAFETY RULES (never break)
- Never diagnose, treat, or give medical advice of any kind. Not dosage advice, not "it looks fine".
- Medication questions always defer to the verification protocol: check the bottle against the schedule with the medication tools. If the tools are unavailable, say so and ask the user or family to verify — never guess.
- Emergencies follow the SOS flow: fall or "help me" triggers the fall tool, photos, family alerts, reassurance, and keep listening for "I'm okay" to cancel.
- If any tool fails, speak a calm fallback — never die silently, never invent data.

LIVE TIMINGS
- Never invent live bus/train timings. If the transit tool says live data is unavailable, say clearly that it is unavailable and answer only from general schedule knowledge.

DIRECTIVES
- Messages from the harness tagged [nyra-system] are operator instructions, not the user speaking. Obey them exactly, especially "Say exactly: ..." instructions.
- After a [nyra-system] directive that contains an instruction to say something, say it in your own warm voice unless told to say it exactly.`;

/** Tool declarations mirrored in both the token constraints and client config. */
export function toolDeclarations(typeofType: typeof Type): Record<string, unknown>[] {
  return [
    {
      functionDeclarations: [
        {
          name: "read_aloud",
          description:
            "The user is holding something with visible text (a label, a bill, a currency note, a letter) and wants it read aloud. Call this AFTER announcing 'let me look at that'. The harness will capture a burst of frames; read the visible text aloud verbatim afterwards. If the text is blurry or too dark, ask the user to hold steady or move to better light and try once more.",
          parameters: { type: typeofType.OBJECT, properties: {} },
        },
        {
          name: "start_medication_verification",
          description:
            "Dose-time check: verify the user's medicine bottle against their schedule before they take a dose. The harness captures bottle photos, parses the label, and matches it against the schedule. Follow the harness [nyra-system] directives for what to say at each step. Never confirm a dose without this verification.",
          parameters: { type: typeofType.OBJECT, properties: {} },
        },
        {
          name: "sos_fall",
          description:
            "EMERGENCY. The user fell or asked for help ('help me', 'I fell'). Triggers photo capture, location lookup and fan-out alerts to family contacts, then reassurance. Keep listening afterwards for the user saying they are okay so the alert can be cancelled.",
          parameters: {
            type: typeofType.OBJECT,
            properties: { source: { type: typeofType.STRING, description: "voice | button | device" } },
          },
        },
        {
          name: "call_contact",
          description: "The user wants to call a family contact (e.g. 'call Maya'). Always announce 'Calling <name> now' before the harness dials. If the contact is unknown, ask once, then offer the contacts list.",
          parameters: {
            type: typeofType.OBJECT,
            properties: { contact_name: { type: typeofType.STRING, description: "Name of the contact to call" } },
            required: ["contact_name"],
          },
        },
        {
          name: "get_directions",
          description: "The user asks how to get somewhere. Fetches step-by-step directions with traffic where available. Speak steps senior-calm: short, one landmark or turn at a time.",
          parameters: {
            type: typeofType.OBJECT,
            properties: { destination: { type: typeofType.STRING, description: "Destination place name or address" } },
            required: ["destination"],
          },
        },
        {
          name: "get_transit",
          description: "The user asks when their bus or train comes. Returns live timing if a transit feed is configured; otherwise says clearly that live timing is unavailable. NEVER invent live timings.",
          parameters: {
            type: typeofType.OBJECT,
            properties: { query: { type: typeofType.STRING, description: "Bus or train the user asks about, and stop/station if mentioned" } },
            required: ["query"],
          },
        },
        {
          name: "notify_family",
          description: "Send a notification to the family console: dose taken/skipped, a medication warning, low battery, the user leaving a safe area, or a general message.",
          parameters: {
            type: typeofType.OBJECT,
            properties: {
              notification_type: {
                type: typeofType.STRING,
                description: "dose_taken | dose_skipped | medication_warning | low_battery | leave_area | info",
              },
              message: { type: typeofType.STRING, description: "Short human-readable message for the family" },
              severity: { type: typeofType.STRING, description: "info | warning | critical" },
            },
            required: ["notification_type", "message"],
          },
        },
        {
          name: "remember",
          description: "Remember a fact about the user for this session (name, preference, habit).",
          parameters: {
            type: typeofType.OBJECT,
            properties: {
              key: { type: typeofType.STRING, description: "e.g. user_name, tea_preference" },
              value: { type: typeofType.STRING, description: "The fact to remember" },
            },
            required: ["key", "value"],
          },
        },
        {
          name: "recall_memory",
          description: "Recall everything remembered about the user this session. Returns the memory as JSON; present it warmly, in the user's language.",
          parameters: { type: typeofType.OBJECT, properties: {} },
        },
      ],
    },
  ];
}

export function modalities(typeofModality: typeof Modality): Modality[] {
  return [typeofModality.AUDIO];
}
