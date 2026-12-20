/**
 * lib/agent-tools.ts — server-side tool belt for the AGENT lane of the
 * mega-mind (see lib/megamind.ts). These run where the server state lives,
 * so the free-tier models get FULL ACCESS to the same capabilities the Live
 * persona has: directions, transit, family notifications, memory — plus
 * Google Search grounding for the open internet.
 *
 * The client-only tools (read_aloud / start_medication_verification /
 * sos_fall — they drive the camera harness) stay declared in lib/prompts.ts
 * and remain exclusive to the Live lane.
 */

import { Type, type Tool } from "@google/genai";
import { getDirections, getTransit } from "./maps";
import { addEvent, type NyraStore , markDirty } from "./store";
import { pushNotification } from "./notify";
import type { NotificationType, Severity } from "./types";

export interface AgentToolDeps {
  store: NyraStore;
  /** Browser geolocation forwarded with the request (may be null). */
  origin: { lat: number; lng: number } | null;
}

export function agentToolDeclarations(): Tool[] {
  return [
    {
      functionDeclarations: [
        {
          name: "get_directions",
          description:
            "Fetch step-by-step directions from the user's current location to a destination, with live traffic where available. Use for 'how do I get to…'.",
          parameters: {
            type: Type.OBJECT,
            properties: { destination: { type: Type.STRING, description: "Destination place name or address" } },
            required: ["destination"],
          },
        },
        {
          name: "get_transit",
          description:
            "Fetch the next bus/train departures for a route or stop. Live timing when a feed or Google transit data is available; says so honestly otherwise. NEVER invent timings yourself.",
          parameters: {
            type: Type.OBJECT,
            properties: { query: { type: Type.STRING, description: "Bus or train the user asks about, and stop/station if mentioned" } },
            required: ["query"],
          },
        },
        {
          name: "notify_family",
          description:
            "Send a notification to the family contacts (dose taken/skipped, warning, low battery, general message). Confirm with the user first for non-urgent messages.",
          parameters: {
            type: Type.OBJECT,
            properties: {
              notification_type: {
                type: Type.STRING,
                description: "dose_taken | dose_skipped | medication_warning | low_battery | leave_area | info",
              },
              message: { type: Type.STRING, description: "Short human-readable message for the family" },
              severity: { type: Type.STRING, description: "info | warning | critical" },
            },
            required: ["notification_type", "message"],
          },
        },
        {
          name: "remember",
          description: "Store a lasting fact about the user (name, habit, preference, a person they mentioned).",
          parameters: {
            type: Type.OBJECT,
            properties: {
              key: { type: Type.STRING, description: "Short key, e.g. user_name, tea_preference" },
              value: { type: Type.STRING, description: "The fact itself" },
            },
            required: ["key", "value"],
          },
        },
        {
          name: "recall_memory",
          description: "Recall everything stored about the user. Call before answering questions like 'what do you know about me'.",
          parameters: { type: Type.OBJECT, properties: {} },
        },
      ],
    },
  ];
}

/** Execute one agent-lane tool call against server state. */
export async function executeAgentTool(
  deps: AgentToolDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { store, origin } = deps;
  switch (name) {
    case "get_directions": {
      const destination = String(args.destination ?? "").trim();
      const res = await getDirections(destination, origin);
      addEvent(store, "maps", "agent_directions", `"${destination}" via ${res.source}: ${res.ok ? res.summary : res.error}`);
      return res.ok
        ? { ok: true, summary: res.summary, steps: res.steps, traffic: res.traffic }
        : { ok: false, error: res.error ?? "no route found" };
    }
    case "get_transit": {
      const query = String(args.query ?? "").trim();
      const res = await getTransit(query);
      addEvent(store, "transit", "agent_transit", `"${query}" live=${res.live} source=${res.source}`);
      return res.live
        ? { ok: true, live: true, source: res.source, data: res.answer }
        : { ok: true, live: false, instruction: "Live timing is unavailable. Say so clearly; never invent times." };
    }
    case "notify_family": {
      const notificationType = String(args.notification_type ?? "info") as NotificationType;
      const message = String(args.message ?? "Notification from Nyra");
      const severity = String(args.severity ?? "info") as Severity;
      const card = await pushNotification(store, { type: notificationType, title: notificationType.replaceAll("_", " "), message, severity });
      addEvent(store, "api", "agent_notify", `${notificationType}: ${message}`);
      return { ok: true, delivered: { id: card.id, simulated: card.simulated } };
    }
    case "remember": {
      const key = String(args.key ?? "");
      const value = String(args.value ?? "");
      store.memory[key] = value;
      markDirty();
      addEvent(store, "api", "agent_memory_set", `${key} = ${value}`);
      return { ok: true, remembered: { key, value } };
    }
    case "recall_memory":
      addEvent(store, "api", "agent_memory_recall", `${Object.keys(store.memory).length} item(s)`);
      return { ok: true, memory: store.memory };
    default:
      return { ok: false, error: `Unknown tool: ${name}` };
  }
}
