import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
export const EMAIL_DIR = join(here, '..', 'data', 'emails');

/** Raw fixture bytes, exactly as the Email Worker would see them. */
export function fixtureBytes(name) {
  return new Uint8Array(readFileSync(join(EMAIL_DIR, `${name}.eml`)));
}

/** Fixture as a string, for tests that need to mutate the content. */
export function fixtureText(name) {
  return readFileSync(join(EMAIL_DIR, `${name}.eml`), 'latin1');
}

export const ENVELOPES = {
  scmu: 'bounce+e0d743.8ec8e5-john.smith=gmail.com@mgi4.utilities.santacruzca.gov',
  pge: 'bounces+3581780-ebc2-john.smith=gmail.com@kubra.billpay.pge.com',
  sunrun: 'bounce-GHUP6VCLX5VEREEAORPTM6GNR4.110069@bounce.email.sunrun.com',
  wodify: '010001a216e11b94-a27fca89-7b53-4a2d-939b-49808a762496-000000@emails.wodifymail.com',
};
