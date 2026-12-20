/** /api/contacts — DEVICE CONTRACT endpoint. Family contact list. */

import { NextResponse, type NextRequest } from "next/server";
import { addEvent, getStore, nextId , markDirty } from "@/lib/store";
import type { Contact } from "@/lib/types";

interface ContactInput {
  name?: unknown;
  relation?: unknown;
  phone?: unknown;
  telegramChatId?: unknown;
}

function validateContact(input: ContactInput): { contact: Contact } | { error: string } {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const relation = typeof input.relation === "string" && input.relation.trim() ? input.relation.trim() : "family";
  const phone = typeof input.phone === "string" && input.phone.trim() ? input.phone.trim() : null;
  const telegramChatId = typeof input.telegramChatId === "string" && input.telegramChatId.trim() ? input.telegramChatId.trim() : null;
  if (!name) return { error: "name is required" };
  if (phone && !/^\+?[0-9\s-]{7,16}$/.test(phone)) return { error: `phone "${phone}" does not look like a valid number` };
  return { contact: { id: nextId("ct"), name, relation, phone, telegramChatId } };
}

export async function GET(): Promise<NextResponse> {
  const store = getStore();
  return NextResponse.json({ contacts: store.contacts });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const store = getStore();
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }

  // Support: [contact, ...] | single contact | { replace: true, contacts: [...] }
  const replaceFlag = !Array.isArray(body) && (body as { replace?: unknown }).replace === true;
  const rawList = replaceFlag ? (body as { contacts?: unknown }).contacts : body;
  if (!Array.isArray(rawList)) {
    return NextResponse.json({ error: "contacts: pass an array or {replace:true, contacts:[...]}" }, { status: 400 });
  }

  const inputs: ContactInput[] = rawList as ContactInput[];
  const added: Contact[] = [];
  const errors: string[] = [];
  for (const raw of inputs) {
    const parsed = validateContact(raw);
    if ("error" in parsed) errors.push(parsed.error);
    else added.push(parsed.contact);
  }
  if (errors.length > 0 && added.length === 0) {
    return NextResponse.json({ errors, contacts: store.contacts }, { status: 400 });
  }
  if (replaceFlag) store.contacts = added;
  else store.contacts.push(...added);
  markDirty();

  addEvent(store, "api", "contacts_updated", `Contacts updated: ${store.contacts.map((c) => c.name).join(", ")}`);
  return NextResponse.json({ ok: true, contacts: store.contacts, added, ...(errors.length ? { errors } : {}) });
}
