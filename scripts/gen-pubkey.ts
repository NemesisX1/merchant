#!/usr/bin/env npx tsx
import { generateApiKey, hashKey } from "../src/middleware/auth";

async function main() {
  const key = generateApiKey("pk");
  const hash = await hashKey(key);
  const prefix = key.slice(0, 7);

  const res = await fetch("http://localhost:8788/v1/setup/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      keys: [{
        id: crypto.randomUUID(),
        key_hash: hash,
        key_prefix: prefix,
        role: "public",
      }],
    }),
  });

  const data = await res.json();
  console.log("Status:", res.status, JSON.stringify(data));

  console.log("\n=== PUBLIC KEY ===");
  console.log(key);
}

main().catch(console.error);
