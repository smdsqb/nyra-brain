/**
 * /api/agent — MEGA-MIND orchestrator (the free lanes).
 *
 * POST { text, origin? } ->
 *   1. Router picks the lane: "agent" (function-calling loop with full server
 *      access + Google Search grounding) or "fast" (direct answer). The Live
 *      lane lives in /api/session — when the router says "live", this route
 *      still answers via the agent lane and flags `livePreferred` so the
 *      harness can escalate to a Live session if one is running.
 *   2. The conductor context (shared conversation memory + facts + time) is
 *      injected, so every lane answers as the same person.
 *   3. The turn is recorded into the shared memory for the other lanes.
 */

import { GoogleGenAI, type Content, type Part } from "@google/genai";
import { NextResponse } from "next/server";
import { addEvent, getStore } from "@/lib/store";
import { AGENT_SYSTEM_INSTRUCTION } from "@/lib/prompts";
import { agentToolDeclarations, executeAgentTool } from "@/lib/agent-tools";
import {
  conductorContext,
  pushTurn as recordTurn,
  routeHeuristic,
  type Lane,
} from "@/lib/megamind";
import { AGENT_TEXT_LADDER, TEXT_LADDER, runWithTextModel } from "@/lib/model-router";

const MAX_AGENT_ROUNDS = 5;

interface AgentRequest {
  text?: string;
  origin?: { lat: number; lng: number } | null;
  /** Force a lane (harness escape hatch). */
  lane?: Lane;
}

function pickLane(text: string): { lane: Lane; reason: string; routedBy: string } {
  const heuristic = routeHeuristic(text);
  if (heuristic) return { ...heuristic, routedBy: "heuristic" };
  // Unsure -> default to the agent lane (it can still answer generically, and
  // it has the tools if the turn turns out to need them).
  return { lane: "agent", reason: "router unsure — defaulting to the capable lane", routedBy: "default" };
}

function extractText(resp: { candidates?: { content?: { parts?: { text?: string }[] } }[] }): string {
  const parts = resp.candidates?.[0]?.content?.parts ?? [];
  return parts
    .map((p) => p.text ?? "")
    .join("")
    .trim();
}

export async function POST(request: Request): Promise<NextResponse> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json({ error: "GEMINI_API_KEY is not set." }, { status: 500 });
  }
  const body = (await request.json().catch(() => ({}))) as AgentRequest;
  const text = body.text?.trim();
  if (!text) {
    return NextResponse.json({ error: "text is required" }, { status: 400 });
  }

  const store = getStore();
  const ai = new GoogleGenAI({ apiKey });
  const forced = body.lane;
  const { lane, reason, routedBy } = forced ? { lane: forced, reason: "forced by caller", routedBy: "forced" } : pickLane(text);
  const activeLane: Exclude<Lane, "live"> = lane === "fast" ? "fast" : "agent";
  const ladder = activeLane === "fast" ? TEXT_LADDER : AGENT_TEXT_LADDER;

  addEvent(store, "system", "megamind_route", `"${text.slice(0, 80)}" -> ${activeLane} (ladder: ${ladder.map((m) => m.model).join(", ")}) via ${routedBy}: ${reason}`);

  const record = (role: "user" | "nyra", msg: string, usedModel: string) =>
    recordTurn(store, { ts: new Date().toISOString(), role, lane: activeLane, model: usedModel, text: msg });

  try {
    const contents: Content[] = [
      {
        role: "user",
        parts: [{ text: `${conductorContext(store, activeLane)}\n\nThe user just said: "${text}"` }],
      },
    ];

    let reply: string;
    const toolsUsed: string[] = [];
    let usedModel = ladder[0]?.model ?? "gemini-3.6-flash";
    const fallbackTrail: string[] = [];

    if (activeLane === "fast") {
      // FAST lane: direct answer. The router walks the text ladder, cooling
      // down any model that throws rate/quota errors and falling to the next.
      const run = await runWithTextModel(ladder, (m) =>
        ai.models.generateContent({
          model: m,
          contents,
          config: { systemInstruction: AGENT_SYSTEM_INSTRUCTION, temperature: 0.8 },
        }),
      );
      usedModel = run.model;
      fallbackTrail.push(...run.fallbacks);
      reply = extractText(run.value);
    } else {
      // AGENT lane: function-calling loop with full server access. Google
      // Search grounding rides along for open-internet questions; if this
      // model+key combination rejects the combination, retry without it.
      // EVERY round goes through the router, so a mid-loop 429 switches
      // models instead of dropping the conversation.
      const tools = [...agentToolDeclarations(), { googleSearch: {} }];
      const loopContents: Content[] = [...contents];
      reply = "";
      for (let round = 0; round < MAX_AGENT_ROUNDS; round += 1) {
        const run = await runWithTextModel(ladder, async (m) => {
          try {
            return await ai.models.generateContent({ model: m, contents: loopContents, config: { systemInstruction: AGENT_SYSTEM_INSTRUCTION, tools, temperature: 0.6 } });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (tools.length > 1 && (msg.includes("Search") || msg.includes("tool"))) {
              return ai.models.generateContent({
                model: m,
                contents: loopContents,
                config: { systemInstruction: AGENT_SYSTEM_INSTRUCTION, tools: agentToolDeclarations(), temperature: 0.6 },
              });
            }
            throw err;
          }
        });
        usedModel = run.model;
        if (run.fallbacks.length) fallbackTrail.push(...run.fallbacks);
        const resp = run.value;
        const calls = resp.functionCalls ?? [];
        if (!calls.length) {
          reply = extractText(resp);
          break;
        }
        loopContents.push({ role: "model", parts: resp.candidates?.[0]?.content?.parts ?? [] });
        const responseParts: Part[] = [];
        for (const call of calls) {
          const name = call.name ?? "";
          const result = await executeAgentTool({ store, origin: body.origin ?? null }, name, call.args ?? {});
          toolsUsed.push(name);
          addEvent(store, "tool", `agent_function_call ${name}`, JSON.stringify(result).slice(0, 240), "info", result as Record<string, unknown>);
          responseParts.push({ functionResponse: { id: call.id, name, response: result } });
        }
        loopContents.push({ role: "user", parts: responseParts });
      }
      if (!reply) reply = "I am still working on that one — give me a moment and ask me again.";
    }

    if (!reply) reply = "Hmm, my mind went blank on that one. Ask me again?";
    record("user", text, usedModel);
    record("nyra", reply, usedModel);
    addEvent(store, "system", "megamind_reply", `${activeLane}/${usedModel}${fallbackTrail.length ? ` (after ${fallbackTrail.join(", ")})` : ""}: ${reply.slice(0, 160)}`);

    return NextResponse.json({
      lane: activeLane,
      livePreferred: lane === "live",
      routerReason: reason,
      model: usedModel,
      fallbacks: fallbackTrail,
      toolsUsed,
      reply,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addEvent(store, "system", "megamind_error", `${activeLane} ladder exhausted: ${message}`, "warning");
    return NextResponse.json({ error: `mega-mind ${activeLane} lane failed: ${message}`, lane: activeLane }, { status: 502 });
  }
}
