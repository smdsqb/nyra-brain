/**
 * lib/twilio.ts — Twilio SMS + voice via the REST API (no SDK dependency).
 * When the three env vars are absent, every call returns a simulated result
 * so the flow can still be demonstrated end to end.
 */

import type { FanoutResult } from "./types";

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  fromNumber: string;
}

export function twilioConfig(): TwilioConfig | null {
  const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  const fromNumber = process.env.TWILIO_FROM_NUMBER?.trim();
  if (!accountSid || !authToken || !fromNumber) return null;
  return { accountSid, authToken, fromNumber };
}

export interface SendResult {
  simulated: boolean;
  ok: boolean;
  detail: string;
}

async function twilioPost(
  config: TwilioConfig,
  resource: "Messages.json" | "Calls.json",
  form: Record<string, string>,
): Promise<SendResult> {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/${resource}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(form).toString(),
    });
    const json = (await res.json()) as { sid?: string; message?: string };
    if (!res.ok) {
      return { simulated: false, ok: false, detail: `Twilio HTTP ${res.status}: ${json.message ?? "unknown error"}` };
    }
    return { simulated: false, ok: true, detail: `Twilio sid=${json.sid ?? "?"}` };
  } catch (err) {
    return { simulated: false, ok: false, detail: `Twilio request failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function sendSMS(config: TwilioConfig, to: string, body: string): Promise<SendResult> {
  return twilioPost(config, "Messages.json", { To: to, From: config.fromNumber, Body: body });
}

export async function placeCall(config: TwilioConfig, to: string, spokenMessage: string): Promise<SendResult> {
  const twiml = `<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="Polly.Aditi" language="en-IN">${escapeXml(spokenMessage)}</Say></Response>`;
  return twilioPost(config, "Calls.json", { To: to, From: config.fromNumber, Twiml: twiml });
}

function escapeXml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * Fan a notification out to the family contacts. Real SMS/voice when Twilio is
 * configured and the contact has a number; simulated otherwise.
 */
export async function fanoutToContacts(
  contacts: { name: string; phone: string | null }[],
  message: string,
  spokenMessage: string,
  opts: { voice?: boolean } = {},
): Promise<FanoutResult[]> {
  const config = twilioConfig();
  const results: FanoutResult[] = [];

  for (const contact of contacts) {
    if (!config || !contact.phone) {
      results.push({
        contact: contact.name,
        channel: opts.voice ? "voice" : "sms",
        simulated: true,
        ok: true,
        detail: !config
          ? "Simulated (TWILIO_* env vars not set)"
          : "Simulated (no phone number on file for this contact)",
      });
      continue;
    }
    const res = opts.voice
      ? await placeCall(config, contact.phone, spokenMessage)
      : await sendSMS(config, contact.phone, message);
    results.push({
      contact: contact.name,
      channel: opts.voice ? "voice" : "sms",
      simulated: false,
      ok: res.ok,
      detail: res.detail,
    });
  }
  return results;
}
