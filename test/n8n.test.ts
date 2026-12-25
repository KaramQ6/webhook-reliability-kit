import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseLead } from "../src/lead.ts";
import { verify } from "../src/signature.ts";

interface Node {
  name: string;
  parameters: Record<string, any>;
}

/** Evaluate an n8n expression the way n8n does: "=" then text with {{ code }} parts. */
function evaluate(template: string, $json: object): string {
  const scope = { $json, $env: { WEBHOOK_SECRET: "hook" }, $execution: { id: "7" } };
  return template.slice(1).replace(/\{\{(.+?)\}\}(?!\})/g, (_, code: string) =>
    String(new Function(...Object.keys(scope), `return (${code})`)(...Object.values(scope))),
  );
}

test("the n8n workflow produces a request that the API accepts", () => {
  const { nodes } = JSON.parse(readFileSync(new URL("../n8n/lead-intake.json", import.meta.url), "utf8")) as { nodes: Node[] };
  const parameters = (name: string) => nodes.find((n) => n.name === name)?.parameters ?? assert.fail(name);
  const form = { Name: 'Sara "S"', Email: "sara@example.com", Message: "مرحبا {{ x }}\nسطر" };
  const item: Record<string, string> = {};
  for (const { name, value } of parameters("Build body").assignments.assignments) item[name] = evaluate(value, form);
  const crypto = parameters("Sign");
  item.signature = createHmac("sha256", evaluate(crypto.secret, item)).update(evaluate(crypto.value, item)).digest("hex");
  const http = parameters("Send lead");
  const headers = Object.fromEntries(
    http.headerParameters.parameters.map((h: { name: string; value: string }) => [h.name, evaluate(h.value, item)]),
  );
  const body = evaluate(http.body, item);
  assert.equal(verify(headers["x-signature"], body, "hook", Date.now()), true);
  assert.deepEqual(parseLead(body), { email: form.Email, name: form.Name, message: form.Message });
  assert.equal(headers["idempotency-key"], "n8n-7");
});
