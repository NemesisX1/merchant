import { OpenAPIHono, createRoute } from '@hono/zod-openapi';
import { z } from '@hono/zod-openapi';
import { getDb } from '../db';
import { authMiddleware, adminOnly } from '../middleware/auth';
import { ApiError, now, type HonoEnv } from '../types';
import { SetupMonerooBody, OkResponse, ErrorResponse } from '../schemas';

const app = new OpenAPIHono<HonoEnv>();

const InitKeysBody = z.object({
  keys: z.array(z.object({
    id: z.string().uuid(),
    key_hash: z.string(),
    key_prefix: z.string(),
    role: z.enum(['public', 'admin']),
  })),
}).openapi('InitKeysBody');

const initKeys = createRoute({
  method: 'post',
  path: '/init',
  tags: ['Setup'],
  summary: 'Initialize API keys',
  description: 'Create initial API keys (only works if no keys exist)',
  request: {
    body: { content: { 'application/json': { schema: InitKeysBody } } },
  },
  responses: {
    200: { content: { 'application/json': { schema: OkResponse } }, description: 'Keys created' },
    409: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Keys already exist' },
  },
});

app.openapi(initKeys, async (c) => {
  const { keys } = c.req.valid('json');
  const db = getDb(c.var.db);

  const existing = await db.query<{ id: string }>(`SELECT id FROM api_keys LIMIT 1`);
  if (existing.length > 0) {
    throw ApiError.conflict('API keys already exist. Use admin key to manage keys.');
  }

  for (const key of keys) {
    await db.run(
      `INSERT INTO api_keys (id, key_hash, key_prefix, role, created_at) VALUES (?, ?, ?, ?, ?)`,
      [key.id, key.key_hash, key.key_prefix, key.role, now()]
    );
  }

  return c.json({ ok: true as const }, 200);
});

const setupMoneroo = createRoute({
  method: 'post',
  path: '/moneroo',
  tags: ['Setup'],
  summary: 'Connect Moneroo',
  description: 'Configure Moneroo API keys for payment processing',
  security: [{ bearerAuth: [] }],
  middleware: [authMiddleware, adminOnly] as const,
  request: {
    body: { content: { 'application/json': { schema: SetupMonerooBody } } },
  },
  responses: {
    200: { content: { 'application/json': { schema: OkResponse } }, description: 'Moneroo connected' },
    400: { content: { 'application/json': { schema: ErrorResponse } }, description: 'Invalid Moneroo key' },
  },
});

app.openapi(setupMoneroo, async (c) => {
  const { moneroo_secret_key, moneroo_webhook_secret } = c.req.valid('json');

  const res = await fetch('https://api.moneroo.io/v1/balance', {
    headers: { Authorization: `Bearer ${moneroo_secret_key}` },
  });

  if (!res.ok) {
    throw ApiError.invalidRequest('Invalid Moneroo secret key');
  }

  const db = getDb(c.var.db);

  const configValue = JSON.stringify({
    secret_key: moneroo_secret_key,
    webhook_secret: moneroo_webhook_secret || null,
  });

  await db.run(
    `INSERT INTO config (key, value, updated_at) VALUES ('moneroo', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = ?`,
    [configValue, now(), configValue, now()]
  );

  return c.json({ ok: true as const }, 200);
});

export { app as setup };
