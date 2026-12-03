// What the bot does once each time a copy of it starts, after the Sheet is open.
//
// Cloud Run starts a fresh copy many times a day (about once an hour when the
// service scales to zero), so nothing here may write a log row per start:
//   - "started" is logged once per new version (revision), not per start;
//   - a problem preparing the Sheet is logged when it appears or changes, not
//     on every start while it lasts.

/**
 * `problems`: what Db.init() could not do ([{ tab, missing, error }]).
 * Returns { started, problem } saying which rows were written.
 */
export async function greet({ db, library, activity, cfg, brand, aiLabel = '', problems = [] }) {
  const out = { started: false, problem: false };

  // The Sheet could not be fully prepared. The bot still serves and posts: rows are
  // written with the columns that exist, and colours are worked out on the fly.
  const text = problems.map((p) => `tab ${p.tab}: could not add ${p.missing.length === 1 ? 'the column' : 'the columns'} ${p.missing.join(', ')} (${activity.clean(p.error, 200)})`).join('; ');
  const said = await db.kvGet('setup:problem', '').catch(() => '');
  if (text) {
    console.error(`Sheet set-up problem: ${text}`);
    if (said !== text) {
      await activity.error('setup_problem', `The Sheet could not be fully prepared when the bot started: ${text}. The bot keeps working with the columns that are there; what the missing columns would hold is not saved until this is fixed. It tries again every time it starts. Usual fix: in the Sheet, add a few empty columns at the right end of that tab.`);
      await db.kvSet('setup:problem', text).catch(() => {});
      out.problem = true;
    }
  } else if (said) {
    await db.kvDel('setup:problem').catch(() => {});
    await activity.info('setup_problem', 'The Sheet is fully prepared again: the columns that could not be added before are there now.');
  }

  const filled = await library.ensureColors().catch(() => 0);

  // One "started" row per version. Without a revision name (a run outside Cloud Run) every start is logged.
  const last = cfg.revision ? await db.kvGet('started:revision', '').catch(() => '') : '';
  if (!cfg.revision || last !== cfg.revision) {
    await activity.info('startup', `${brand.name} started${cfg.revision ? ` a new version (revision ${cfg.revision})` : ''}. The Sheet opened fine; AI: ${aiLabel}; Drive folder: ${cfg.driveFolderId ? 'set' : 'not set'}; web sign-in: ${cfg.board?.liffId ? 'set' : 'not set'}${cfg.dryRun ? '; DRY RUN is on, so nothing is really posted' : ''}.${filled ? ` Gave a colour to ${filled} channel${filled === 1 ? '' : 's'} that had none.` : ''}`);
    if (cfg.revision) await db.kvSet('started:revision', cfg.revision).catch(() => {});
    out.started = true;
  } else if (filled) {
    await activity.info('settings', `Gave a colour to ${filled} channel${filled === 1 ? '' : 's'} that had none.`);
  }
  return out;
}
