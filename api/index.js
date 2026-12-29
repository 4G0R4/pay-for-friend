import { buildVercelEnv } from '../src/vercel/env.js';
import { handleHttpRequest } from '../src/vercel/http.js';

export const config = { runtime: 'edge' };

export default async function handler(request) {
  return handleHttpRequest(request, buildVercelEnv(process.env));
}
