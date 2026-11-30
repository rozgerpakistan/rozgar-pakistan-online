# Rozgar Pakistan — online server

Free Render web service for the Rozgar Pakistan app. One shared server for all
phones: signup/login, OTP (20 min), verified-workers-only listing, inbox,
calls, presence, friends, reviews, jobs and owner approve/block.

- Start: `node server.js` (Node 18+, zero dependencies)
- Deploy: Render Free, plan `free` — see `render.yaml`
- OTP on Render Free goes via an HTTPS email API (`BREVO_API_KEY`), because
  Render Free blocks outbound SMTP (Gmail SMTP will not work there).
- Data lives in `data/db.json` (created automatically, empty at first).
  On Render Free there is no persistent disk — test use only.
