/**
 * scripts/verify-token-path.ts — proves which API-version path the SDK hits
 * for authTokens.create under (a) default options and (b) apiVersion v1alpha.
 * Uses a local mock server as httpOptions.baseUrl, so no real key/network needed.
 */
import * as http from "node:http";
import { GoogleGenAI } from "@google/genai";

const hits: string[] = [];
const server = http.createServer((req, res) => {
  hits.push(`${req.method} ${req.url}`);
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message: "", code: 404, status: "Not Found" } }));
});

server.listen(0, "127.0.0.1", async () => {
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${addr.port}`;

  // (a) default options — what the buggy route did (baseUrl overridden only to
  // capture the path; apiVersion left at the SDK default)
  const aiDefault = new GoogleGenAI({ apiKey: "test-key", httpOptions: { baseUrl: base } });
  try {
    await aiDefault.authTokens.create({ config: { uses: 1 } });
  } catch { /* 404 expected from mock */ }

  // (b) the fix — apiVersion v1alpha
  const aiAlpha = new GoogleGenAI({ apiKey: "test-key", httpOptions: { baseUrl: base, apiVersion: "v1alpha" } });
  try {
    await aiAlpha.authTokens.create({ config: { uses: 1 } });
  } catch { /* 404 expected from mock */ }

  for (const h of hits) console.log(`SDK request: ${h}`);
  const ok = hits.some((h) => h.includes("/v1alpha/auth_tokens"));
  console.log(ok ? "RESULT: PASS — fix routes mint to /v1alpha/auth_tokens (default goes to /v1beta/auth_tokens => Google 404)" : "RESULT: FAIL");
  server.close();
  process.exit(ok ? 0 : 1);
});
