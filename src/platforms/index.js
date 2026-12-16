// The four platforms behind one shape:
//   configured()                     the app's id/secret are set
//   authUrl({ redirectUri, state })  where to send the person to connect an account
//   exchange({ code, redirectUri })  -> { token, account } or { choices: [...] }
//   upload({ token, video, file, onToken }) -> { url, remoteId, privacy, note }
//   check({ token, onToken })        one light request that fails when the saved sign-in no longer works
//   stats({ token, items, onToken, more, timeoutMs }) read-only numbers of posted videos (src/views.js):
//                                    items [{ key, id, url, publishId }] -> { got: { [key]: { views, likes,
//                                    comments, shares, id, note } }, problem: null | { kind, text } }.
//                                    kind: permission | signin | later | error. Never throws; a number the
//                                    platform did not give is null (never 0); an item not in `got` was not tried.

import { makeYoutube } from './youtube.js';
import { makeTiktok } from './tiktok.js';
import { makeInstagram } from './instagram.js';
import { makeFacebook } from './facebook.js';

export function makePlatforms(opts) {
  return {
    youtube: makeYoutube(opts),
    tiktok: makeTiktok(opts),
    instagram: makeInstagram(opts),
    facebook: makeFacebook(opts),
  };
}
