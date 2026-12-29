import { buildVercelEnv } from '../src/vercel/env.js';
import { handleEmailWebhook } from '../src/vercel/email.js';

export const config = { runtime: 'edge' };

export default async function handler(request) {
  return handleEmailWebhook(request, buildVercelEnv(process.env));
}
