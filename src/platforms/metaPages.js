// The Facebook Pages a signed-in person allowed the app to use (Facebook and Instagram).
// `me/accounts` is the normal list, but with Facebook Login for Business it can come
// back empty even though Pages were granted (seen live: the Page could be read
// directly, me/accounts was []). Then we read the granted Page IDs from the token's
// granular scopes (debug_token, with the app token) and load each Page by ID.
// When the person chose "all current and future Pages", the scopes list no IDs at
// all, so META_PAGE_IDS (`extraIds`) names the Pages to try.

import { call } from './http.js';

const PAGE_SCOPES = ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'];

/** Pages as Graph returns them, with the requested `fields` (must include access_token). */
export async function grantedPages({ fetch, G, appId, appSecret, userToken, fields, extraIds = [] }) {
  const { data: mine } = await call(fetch, `${G}/me/accounts?${new URLSearchParams({ fields, limit: '100', access_token: userToken })}`);
  if ((mine.data || []).length) return mine.data;

  let ids = [];
  try {
    const { data: dbg } = await call(fetch, `${G}/debug_token?${new URLSearchParams({ input_token: userToken, access_token: `${appId}|${appSecret}` })}`);
    const scopes = dbg.data?.granular_scopes || [];
    ids = scopes.filter((s) => PAGE_SCOPES.includes(s.scope)).flatMap((s) => s.target_ids || []).map(String);
  } catch { /* fall through to extraIds */ }
  ids = [...new Set([...ids, ...extraIds.map(String)])];

  const pages = [];
  for (const id of ids.slice(0, 50)) {
    try {
      const { data: p } = await call(fetch, `${G}/${encodeURIComponent(id)}?${new URLSearchParams({ fields, access_token: userToken })}`);
      if (p?.id) pages.push(p);
    } catch { /* a Page we cannot read is skipped */ }
  }
  return pages;
}
