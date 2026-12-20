/**
 * lib/channels.ts — provider-agnostic family notification fan-out.
 *
 * Twilio is the original provider, but its trial/gating requires a verified
 * caller ID or number purchase before ANY outbound send. The user cannot
 * complete that verification right now, so the same pipeline can ride on:
 *
 *   twilio    — TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN + TWILIO_FROM_NUMBER
 *               (SMS ~$0.0079/msg + voice; needs number/verification)
 *   telnyx    — TELNYX_API_KEY + TELNYX_FROM_NUMBER
 *               (SMS ~$0.004/msg — about half Twilio's rate; a purchased
 *               number sends immediately, no destination pre-verification)
 *   telegram  — TELEGRAM_BOT_TOKEN (contact.telegramChatId per contact)
 *               (free, zero verification, instant; text-only)
 *   none      — simulated delivery (harness default)
 *
 * Priority: twilio > telnyx > telegram > simulated. Voice calls remain
 * Twilio-only; on telnyx/telegram a voice request degrades to text + note.
 */

import type { Contact, FanoutResult } from "./types";
import { placeCall, sendSMS, twilioConfig, type TwilioConfig } from "./twilio";

export type NotifyProvider = "twilio" | "telnyx" | "telegram" | "none";

export interface NotifyConfig {
  provider: NotifyProvider;
  twilio?: TwilioConfig;
  telnyxKey?: string;
  telnyxFrom?: string;
  telegramToken?: string;
  detail: string;
}

export function notifyConfig(): NotifyConfig {
  const twilio = twilioConfig();
  if (twilio) {
    return { provider: "twilio", twilio, detail: "Twilio SMS/voice" };
  }
  const telnyxKey = process.env.TELNYX_API_KEY?.trim();
  const telnyxFrom = process.env.TELNYX_FROM_NUMBER?.trim();
  if (telnyxKey && telnyxFrom) {
    return { provider: "telnyx", telnyxKey, telnyxFrom, detail: "Telnyx SMS (no destination pre-verification needed)" };
  }
  const telegramToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (telegramToken) {
    return { provider: "telegram", telegramToken, detail: "Telegram bot messages (free, needs contact.telegramChatId)" };
  }
  return { provider: "none", detail: "Simulated (no notify provider env vars set)" };
}

async function telnyxSend(key: string, from: string, to: string, text: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ to, from, text }),
    });
    const json = (await res.json().catch(() => ({}))) as { data?: { id?: string }; errors?: { detail?: string }[] };
    if (!res.ok) {
      return { ok: false, detail: `Telnyx HTTP ${res.status}: ${json.errors?.[0]?.detail ?? "unknown error"}` };
    }
    return { ok: true, detail: `Telnyx id=${json.data?.id ?? "?"}` };
  } catch (err) {
    return { ok: false, detail: `Telnyx request failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function telegramSend(token: string, chatId: string, text: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!res.ok || !json.ok) {
      return { ok: false, detail: `Telegram HTTP ${res.status}: ${json.description ?? "unknown error"}` };
    }
    return { ok: true, detail: "Telegram message delivered" };
  } catch (err) {
    return { ok: false, detail: `Telegram request failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Fan a notification out to the family contacts over the best configured
 * channel. Simulated when no provider is configured or the contact has no
 * reachable address.
 */
export async function fanoutToContacts(
  contacts: Contact[],
  message: string,
  spokenMessage: string,
  opts: { voice?: boolean } = {},
): Promise<FanoutResult[]> {
  const cfg = notifyConfig();
  const results: FanoutResult[] = [];

  for (const contact of contacts) {
    const channel = opts.voice ? "voice" : "sms";

    // Per-contact Telegram address works regardless of provider priority if
    // no phone-capable provider is configured.
    if (cfg.provider === "twilio" && contact.phone) {
      const res = opts.voice
        ? await placeCall(cfg.twilio!, contact.phone, spokenMessage)
        : await sendSMS(cfg.twilio!, contact.phone, message);
      results.push({ contact: contact.name, channel, simulated: false, ok: res.ok, detail: res.detail });
      continue;
    }
    if (cfg.provider === "telnyx" && contact.phone) {
      const res = await telnyxSend(cfg.telnyxKey!, cfg.telnyxFrom!, contact.phone, opts.voice ? `${spokenMessage} (voice calls run on Twilio only)` : message);
      results.push({ contact: contact.name, channel, simulated: false, ok: res.ok, detail: res.detail });
      continue;
    }
    if (cfg.provider === "telegram" && contact.telegramChatId) {
      const res = await telegramSend(cfg.telegramToken!, contact.telegramChatId, opts.voice ? `${spokenMessage} (voice calls run on Twilio only)` : message);
      results.push({ contact: contact.name, channel, simulated: false, ok: res.ok, detail: res.detail });
      continue;
    }

    const why = !cfg.provider || cfg.provider === "none"
      ? "Simulated (no notify provider configured)"
      : cfg.provider === "telegram"
        ? "Simulated (no telegramChatId on this contact)"
        : "Simulated (no phone number on file for this contact)";
    results.push({ contact: contact.name, channel, simulated: true, ok: true, detail: why });
  }
  return results;
}

/** Human-readable provider banner for logs / the UI. */
export function providerBanner(): string {
  const cfg = notifyConfig();
  return `${cfg.provider.toUpperCase()} — ${cfg.detail}`;
}

// ---------------------------------------------------------------------------
// Companion-app push: the PRIMARY notification channel once an app is paired
// (see lib/pairing.ts). SMS/Telegram remain fallbacks for family without the
// app. Delivery chain:
//   1. FCM HTTP v1 when FIREBASE_SERVICE_ACCOUNT is set (data-only message;
//      the app deep-links off {type, severity}; critical rides the
//      nyra-critical channel at high priority). Legacy keys are deprecated
//      by Google — see nyra_app/backend-notes.md for the patch this follows.
//   2. Legacy FCM API when only FIREBASE_SERVER_KEY is set (still works today).
//   3. Simulated when neither is configured, so the flow stays testable.
// ---------------------------------------------------------------------------

import { getAccessToken, readServiceAccount } from "./fcmAuth";

export interface PushDelivery {
  app: string;
  ok: boolean;
  simulated: boolean;
  detail: string;
}

export async function sendPushToPairedApps(
  pairedApps: { id: string; name: string; pushToken: string | null }[],
  title: string,
  bodyText: string,
  data?: Record<string, unknown>,
): Promise<PushDelivery[]> {
  const serverKey = process.env.FIREBASE_SERVER_KEY?.trim();
  const deliveries: PushDelivery[] = [];

  // Resolve the HTTP v1 token ONCE (shared across recipients, cached 1 h).
  let v1Token: string | null = null;
  let v1ProjectId: string | null = null;
  if (process.env.FIREBASE_SERVICE_ACCOUNT?.trim()) {
    try {
      v1Token = await getAccessToken();
      v1ProjectId = readServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT)?.parts.projectId ?? null;
    } catch (err) {
      // Broken v1 config must NOT silently downgrade to simulated when the
      // legacy key is available — record the failure and try legacy below.
      const msg = err instanceof Error ? err.message : String(err);
      if (!serverKey) {
        return pairedApps.map((app) => ({
          app: app.name,
          ok: false,
          simulated: false,
          detail: `FCM v1 auth failed and no legacy key: ${msg}`,
        }));
      }
      v1Token = null;
      deliveries.push({ app: "(config)", ok: false, simulated: false, detail: `FCM v1 auth failed, falling back to legacy: ${msg}` });
    }
  }

  for (const app of pairedApps) {
    if (!app.pushToken) {
      deliveries.push({ app: app.name, ok: true, simulated: true, detail: "paired but no push token registered yet" });
      continue;
    }

    if (v1Token && v1ProjectId) {
      const severity = String(data?.severity ?? "info");
      try {
        // Data-only per backend-notes.md: the app maps {type, severity} to the
        // right screen; critical goes to the bypass-DND nyra-critical channel.
        const res = await fetch(`https://fcm.googleapis.com/v1/projects/${v1ProjectId}/messages:send`, {
          method: "POST",
          headers: { Authorization: `Bearer ${v1Token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            message: {
              token: app.pushToken,
              data: {
                type: String(data?.type ?? "info"),
                severity,
                title,
                body: bodyText,
                eventId: String(data?.eventId ?? data?.id ?? "unknown"),
              },
              android: {
                priority: severity === "critical" ? "high" : "normal",
                notification: {
                  channel_id: severity === "critical" ? "nyra-critical" : "nyra-info",
                },
              },
            },
          }),
        });
        const json = (await res.json().catch(() => ({}))) as { name?: string; error?: { message?: string } };
        deliveries.push({
          app: app.name,
          ok: res.ok,
          simulated: false,
          detail: res.ok ? `FCM v1 delivered (${json.name?.slice(0, 40) ?? "ok"})` : `FCM v1 HTTP ${res.status}: ${json.error?.message ?? "unknown error"}`,
        });
        continue;
      } catch (err) {
        deliveries.push({ app: app.name, ok: false, simulated: false, detail: `FCM v1 request failed: ${err instanceof Error ? err.message : String(err)}` });
        continue;
      }
    }

    if (!serverKey) {
      deliveries.push({ app: app.name, ok: true, simulated: true, detail: `push simulated (FIREBASE_SERVICE_ACCOUNT / FIREBASE_SERVER_KEY not set; token ${app.pushToken.slice(0, 12)}… present)` });
      continue;
    }
    try {
      const res = await fetch("https://fcm.googleapis.com/fcm/send", {
        method: "POST",
        headers: { Authorization: `key=${serverKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          to: app.pushToken,
          priority: "high",
          notification: { title, body: bodyText, sound: "default" },
          ...(data ? { data } : {}),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { success?: number; failure?: number; results?: { error?: string }[] };
      deliveries.push({
        app: app.name,
        ok: res.ok && json.failure !== 1,
        simulated: false,
        detail: res.ok ? `FCM delivered (success=${json.success ?? "?"})` : `FCM HTTP ${res.status}: ${json.results?.[0]?.error ?? "unknown error"}`,
      });
    } catch (err) {
      deliveries.push({ app: app.name, ok: false, simulated: false, detail: `FCM request failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return deliveries;
}
