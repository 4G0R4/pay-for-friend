import { buildVercelEnv } from '../src/vercel/env.js';
import { handleVercelCron } from '../src/vercel/cron.js';

export const config = { runtime: 'edge' };

export default async function handler(request) {
  return handleVercelCron(request, buildVercelEnv(process.env));
}
