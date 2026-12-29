import * as scmu from './scmu.js';
import * as pge from './pge.js';
import * as sunrun from './sunrun.js';
import * as wodify from './wodify.js';
import * as test from './test.js';
import * as gmailForwarding from './gmail-forwarding.js';

/** parser_id -> parser module. Adding a biller is a new file, not a new branch. */
export const PARSERS = {
  [scmu.id]: scmu,
  [pge.id]: pge,
  [sunrun.id]: sunrun,
  [wodify.id]: wodify,
  [test.id]: test,
  [gmailForwarding.id]: gmailForwarding,
};
