/**
 * Vercel HTTP entry point.
 *
 * Reuses the Worker's `fetch` unchanged, so the dashboard, `/paid/<token>`,
 * `/cron/run` and `/healthz` behave exactly as they do on Cloudflare. Vercel
 * supplies the hostname and Deployment Protection in place of Cloudflare
 * Access; `REQUIRE_ACCESS` must therefore stay empty on Vercel (if set, the
 * dashboard refuses every request, which is the safe failure).
 */
import worker from '../worker.js';

export async function handleHttpRequest(request, env) {
  return worker.fetch(request, env);
}
