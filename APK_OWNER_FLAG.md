# APK vs owner link — how Owner is hidden in the APK (LINK code only)

**Rule (Mister Ibrahim, 1 Dec 2026):** Owner PIN and Owner detail must NEVER show to
ordinary people. The link is his private owner link — he keeps it, he does NOT give
it to people, he updates everything from it. People get ONLY the APK.

**Connected, NOT split:** the APK and the link are the SAME app — same Suga
URL/server, same sign-up/login, same accounts, same messages/calls/workers.
An ID made on the link logs in on the APK and vice versa. The `?app=apk` flag
hides ONLY the Owner/Admin button + panel UI in the APK. Nothing else changes.

## APK v6 build requirement

The APK WebView MUST load this exact URL:

    https://l7kbeb87crzb-production-6xegkmvw.us-central1.suga.run/?app=apk

Fallback signal (also required in the APK build): add `RozgarPakistanAPK` to the
WebView user-agent string. Either signal hides Owner/Admin. A plain browser
(no flag, normal UA) shows Owner/Admin as before. `?app=link` clears the flag
again for that tab.

## How it works in `public/index.html`

- `IS_APK` is computed at load from `?app=apk` (primary), the
  `RozgarPakistanAPK` user-agent token (fallback), and remembered in
  `sessionStorage` (`rp_app`) for the tab only. It is NOT a generic Android
  check — an Android phone browser without the flag still shows Owner.
- Profile bottom: the `👑 Owner / Admin` button is rendered only when
  `!IS_APK`. There is no other Owner entry point (no Settings view; Profile
  is the settings area).
- `render()` and `renderOwner()` both refuse the owner view in APK mode and
  send the user back to Profile, so the PIN prompt / setup form can never
  appear in the APK, even if `view='owner'` is forced.
- Server unchanged and still the real gate: `/api/adminpanel`,
  `/api/adminreviewverification`, `/api/adminsetblocked` all require the
  correct Owner PIN (`ownerPinOk()` in `server.js`); `/api/ownerstatus`
  returns only `{pinSet: true/false}`, no owner data. Hiding the button is
  UI only — the PIN gate stays.

## What still needs the user's own phone check

After the next push: open the plain link → Owner/Admin shows in Profile and
opens with his PIN; open the APK (v6, `?app=apk`) → no Owner/Admin button
anywhere in Profile, and everything else (Home, trades, login, messages)
works the same. Do not claim it works until he confirms both.
