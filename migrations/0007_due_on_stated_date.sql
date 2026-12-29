-- Ask on the stated date, not the day after.
--
-- Advance-notice checks were originally scheduled for `scheduled_date + 1 day`,
-- on the theory that an ACH needs a day to post. That was the wrong trade once
-- the request began repeating daily until marked paid: asking on the day settles
-- a charge that posted in the morning the same day, and a charge that has not
-- posted yet simply is not paid and is asked about again tomorrow. Asking a day
-- late could never be made earlier.
--
-- Moves every check that has not fired yet. A `fired` or `abandoned` row is
-- history and is left alone.
UPDATE scheduled_checks
   SET due_on = scheduled_date
 WHERE status = 'pending'
   AND due_on <> scheduled_date;
