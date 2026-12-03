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
/**
 * `init()` for the server: prepares the Sheet once (requests wait for that, and a
 * failure is tried again by the next request). While part of it could not be done,
 * it is tried again every `retryMs` IN THE BACKGROUND: requests keep being served by
 * the set-up that worked, so a hiccup during a retry never drops a person's tap.
 */
export function keepReady(setup, { retryMs = 10 * 60_000, timer = setTimeout } = {}) {
  let ready = null;
  const again = () => {
    const t = timer(() => {
      setup({ again: true }).then((problems) => { if (problems?.length) again(); }, () => again());
    }, retryMs);
    t?.unref?.();
  };
  return () => {
    ready ||= setup({ again: false }).then((problems) => { if (problems?.length) again(); }).catch((err) => { ready = null; throw err; });
    return ready;
  };
}

export async function greet({ db, library, activity, cfg, brand, aiLabel = '', problems = [], again = false }) {
  const out = { started: false, problem: false };

  // The Sheet could not be fully prepared. The bot still serves and posts: rows are
  // written with the columns that exist, and colours are worked out on the fly.
  const what = (p) => (p.missing.length ? `could not add ${p.missing.length === 1 ? 'the column' : 'the columns'} ${p.missing.join(', ')}` : 'could not be read');
  const text = problems.map((p) => `tab ${p.tab}: ${what(p)} (${activity.clean(p.error, 200)})`).join('; ');
  // Remembered without Google's own wording, which changes from one try to the next.
  const sig = problems.map((p) => `${p.tab}:${p.missing.join(',') || 'unread'}`).join(';');
  const said = await db.kvGet('setup:problem', '').catch(() => '');
  if (text) {
    console.error(`Sheet set-up problem: ${text}`);
    if (said !== sig) {
      await activity.error('setup_problem', `The Sheet could not be fully prepared when the bot started: ${text}. The bot keeps working with the columns that are there; what the missing columns would hold is not saved until this is fixed. It tries again every 10 minutes and every time it starts. Usual fix: in the Sheet, add a few empty columns at the right end of that tab.`);
      await db.kvSet('setup:problem', sig).catch(() => {});
      out.problem = true;
    }
  } else if (said) {
    await db.kvSet('setup:problem', '').catch(() => {}); // emptied, not deleted: the row is reused
    await activity.info('setup_problem', 'The Sheet is fully prepared again: the columns that could not be added before are there now.');
  }

  const filled = await library.ensureColors().catch(() => 0);

  // One "started" row per version. Without a revision name (a run outside Cloud Run) every start is logged.
  const last = cfg.revision ? await db.kvGet('started:revision', '').catch(() => '') : '';
  // `again`: the Sheet is being prepared once more in the same running copy (every 10 minutes while a problem lasts): not a start.
  if (!again && (!cfg.revision || last !== cfg.revision)) {
    await activity.info('startup', `${brand.name} started${cfg.revision ? ` a new version (revision ${cfg.revision})` : ''}. The Sheet opened fine; AI: ${aiLabel}; Drive folder: ${cfg.driveFolderId ? 'set' : 'not set'}; web sign-in: ${cfg.board?.liffId ? 'set' : 'not set'}${cfg.dryRun ? '; DRY RUN is on, so nothing is really posted' : ''}.${filled ? ` Gave a colour to ${filled} channel${filled === 1 ? '' : 's'} that had none.` : ''}`);
    if (cfg.revision) await db.kvSet('started:revision', cfg.revision).catch(() => {});
    out.started = true;
  } else if (filled) {
    await activity.info('settings', `Gave a colour to ${filled} channel${filled === 1 ? '' : 's'} that had none.`);
  }
  return out;
}
