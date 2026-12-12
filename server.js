// Rozgar Pakistan — ONLINE server (deploy-ready, zero dependencies, Node >= 18)
// Rebuilt from the live fullstack artifact "rozgar-pakistan" (live v77) actions:
// signup, login, sendinboxmessage, listinbox, startcall, pollcall, answerCall,
// getincomingcall, endcallsignal, logcall, sendotpcode, verifyotpcode,
// touchpresence, getpresence, listprofiles, verifyprofile, adminreviewverification,
// adminsetblocked, listfriends, sendfriendrequest, respondfriendrequest,
// addreview, listreviews, adminlistbadreviews, admindeletereview, createjob, listjobs, gethomestats.
// Data: one shared JSON file (data/db.json). On Render FREE there is NO persistent
// disk, so data is lost on restart/redeploy — fine for the 2-4 person test, NOT
// for production. Free Postgres on Render expires after ~30 days (see README).
// OTP: Gmail SMTP (smtp.gmail.com:465) is BLOCKED on Render Free (and on Railway
// Free/Trial/Hobby) and on Suga Free. So OTP email here goes via an HTTPS email API when
// BREVO_API_KEY (or RESEND_API_KEY) is set; otherwise the code is only written
// to the server log (local test mode, ALLOW_TEST_OTP=1) and NEVER returned to
// the client. The owner's Gmail App Password is NOT used on free hosts.
// Mailjet ticket 4359095 is still under review — no Mailjet sender is wired yet;
// when Mailjet approves, add a MAILJET_API_KEY branch here the same way.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const ALLOW_TEST_OTP = process.env.ALLOW_TEST_OTP === '1';
const OTP_MINUTES = 20;

function loadDb() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch (e) {
    // BACKUP SAFETY (3 Dec 2026): agar db.json kharab ho to .bak copy se wapas lao.
    try { return JSON.parse(fs.readFileSync(DB_FILE + '.bak', 'utf8')); } catch (e2) {}
    return { profiles: [], messages: [], calls: [], otps: [], resetOtps: [], friends: [],
             reviews: [], jobs: [], reports: [], sessions: {}, pushSubs: [], fcmTokens: [], typing: {}, posts: [], settings: { appEmail: 'rozgerpakistan@gmail.com' } };
  }
}
let db = loadDb();
if (!Array.isArray(db.pushSubs)) db.pushSubs = [];
if (!Array.isArray(db.fcmTokens)) db.fcmTokens = [];
if (!Array.isArray(db.posts)) db.posts = [];
if (!Array.isArray(db.resetOtps)) db.resetOtps = [];
if (!Array.isArray(db.deleteOtps)) db.deleteOtps = [];
// ONE-TIME LOCATION MIGRATION (9 Dec 2026 — Islamabad Plumber fix): server start par
// purani list se save hue province/city ko canonical karo — sirf ye 4 fields, sirf known
// mappings, kuch aur nahi. Idempotent: save tab hi hota hai jab koi field badli ho.
(function migrateLocations() { let n = 0; (db.profiles || []).forEach(function (p) { [['province', normProvince], ['city', normCity], ['custProvince', normProvince], ['custCity', normCity]].forEach(function (kv) { const k = kv[0], f = kv[1]; if (p[k] !== undefined && p[k] !== '' && f(p[k]) !== String(p[k]).trim()) { p[k] = f(p[k]); n++; } }); }); if (n > 0) { saveDb(); console.log('[migrate] locations normalised: ' + n + ' field(s)'); } })();
// Delete = 30 din ki mohlat (restore), phir hamesha ke liye khatam.
const DELETE_KEEP_MS = 30 * 24 * 3600 * 1000;
function isDeleted(p) { return !!(p && p.deletedAt); }
function isDeletedId(id) { const p = db.profiles.find(x => x.id === id); return !!(p && p.deletedAt); }
// 30 din se zyada pehle delete hue accounts hamesha ke liye khatam — posts/chats samet.
// Chalti hai: server start par, aur jab bhi Owner panel khulta hai (adminpanel load).
function purgeDeleted() {
  const cut = now() - DELETE_KEEP_MS;
  const gone = db.profiles.filter(p => p.deletedAt && p.deletedAt <= cut);
  if (!gone.length) return 0;
  const ids = new Set(gone.map(p => p.id));
  const emails = new Set(gone.map(p => (p.email || '').toLowerCase()));
  db.profiles = db.profiles.filter(p => !ids.has(p.id));
  for (const tk of Object.keys(db.sessions)) if (ids.has(db.sessions[tk].profileId)) delete db.sessions[tk];
  db.posts = (db.posts || []).filter(x => !ids.has(x.userId));
  db.reviews = (db.reviews || []).filter(x => !ids.has(x.by) && !ids.has(x.workerId));
  db.reports = (db.reports || []).filter(x => !ids.has(x.by) && !ids.has(x.targetId));
  db.friends = (db.friends || []).filter(x => !ids.has(x.a) && !ids.has(x.b));
  db.jobs = (db.jobs || []).filter(x => !ids.has(x.by));
  db.messages = (db.messages || []).filter(x => !ids.has(x.fromId) && !ids.has(x.toId));
  db.calls = (db.calls || []).filter(x => !ids.has(x.callerId) && !ids.has(x.calleeId));
  db.otps = (db.otps || []).filter(x => !emails.has((x.email || '').toLowerCase()));
  db.resetOtps = (db.resetOtps || []).filter(x => !emails.has((x.email || '').toLowerCase()));
  db.deleteOtps = (db.deleteOtps || []).filter(x => !emails.has((x.email || '').toLowerCase()));
  db.pushSubs = (db.pushSubs || []).filter(x => !ids.has(x.profileId));
  db.fcmTokens = (db.fcmTokens || []).filter(x => !ids.has(x.profileId));
  saveDb(); return gone.length;
}
// CALLS RESTORED 10 Dec 2026 (user order: call wala option wapas add kar do) —
// call ka code LOCKED rakha tha, sirf is flag se band tha (3 Dec 2026 off).
// Restore: CALLS_ENABLED=true + client (index.html) mein CALLS_ENABLED=true.
// Koi time limit nahi — connected call par koi auto-end nahi; 60 sec sirf
// RING timeout hai (unanswered call), call ki duration par cap nahi.
const CALLS_ENABLED = true;
function saveDb() {
  // BACKUP SAFETY (3 Dec 2026): atomic save — pehle temp file, phir rename;
  // kabhi aadhi likhi file nahi banti. Har save par purani file ki .bak copy
  // + rozana ek dated snapshot (zyada se zyada 3, purani khud delete).
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  const data = JSON.stringify(db, null, 2);
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, data);
  try { if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, DB_FILE + '.bak'); } catch (e) {}
  fs.renameSync(tmp, DB_FILE);
  try {
    const dir = path.join(DATA_DIR, 'backups'); fs.mkdirSync(dir, { recursive: true });
    const snap = path.join(dir, 'db-' + new Date().toISOString().slice(0, 10) + '.json');
    if (!fs.existsSync(snap)) fs.writeFileSync(snap, data);
    const files = fs.readdirSync(dir).filter(f => /^db-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    while (files.length > 3) fs.unlinkSync(path.join(dir, files.shift()));
  } catch (e) {}
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const uid = () => crypto.randomBytes(8).toString('hex');
// Owner PIN: env OWNER_PIN (set by the owner in Suga Variables) wins; otherwise the
// PIN the owner sets inside the app (PIN + Confirm PIN) is stored HASHED in
// db.settings (ownerPinHash + ownerPinSalt) — never plain text, never hardcoded.
// There is NO default PIN: if neither is set, the panel stays closed and the
// client shows "PIN set nahi hai" instead of accepting any PIN.
const OWNER_ENV_PIN = process.env.OWNER_PIN || '';
function ownerPinSet() { return !!OWNER_ENV_PIN || !!(db.settings && db.settings.ownerPinHash); }
function ownerPinOk(pin) {
  const p = String(pin || '');
  if (!p) return false;
  if (OWNER_ENV_PIN && p === OWNER_ENV_PIN) return true;
  const s = db.settings || {};
  if (s.ownerPinHash && s.ownerPinSalt) return sha(s.ownerPinSalt + p) === s.ownerPinHash;
  return false;
}
// Owner ka apna account (rozgerpakistan@gmail.com) contact pabandiyon se bahar hai —
// woh kisi se bhi rabta kar sakta hai, chahe uska account worker ho.
// (4 Dec 2026) trim + lowercase dono taraf — live DB mein email mein space/typo ho
// sakti hai; aur /api/bindowner se set ki gayi ownerProfileId bhi match karti hai.
// OWNER UNBIND (12 Dec 2026, user order — bar bar): Muhammad Ibrahim ki ID Owner se
// HATA di gayi hai. Owner ab ek khaas SYSTEM identity hai — koi profile/login/list
// entry nahi, kisi user list/search mein nahi aati. Saara control sirf Owner app
// (PIN) mein hai. Ibrahim aam verified worker hai: normal chat/posts/tick waisay hi.
// Legacy pehchan (ownerProfileId / appEmail) SIRF one-time migration ke liye hai —
// us ke baad koi account email ya bind se Owner nahi banta.
const OWNER_SYSTEM_ID = 'rozgar-owner-system';
function legacyIsOwnerAccount(p){ if(!p) return false; if(db.settings && db.settings.ownerProfileId && p.id===db.settings.ownerProfileId) return true; return !!(p.email && db.settings && db.settings.appEmail && String(p.email).trim().toLowerCase()===String(db.settings.appEmail).trim().toLowerCase()); }
function legacyFindOwner(){ if(db.settings && db.settings.ownerProfileId){ const o=(db.profiles||[]).find(p=>p.id===db.settings.ownerProfileId); if(o) return o; } return (db.profiles||[]).find(p=>legacyIsOwnerAccount(p)); }
function ownerIdentity(){ return { id: OWNER_SYSTEM_ID, fullName: 'Rozgar Pakistan Owner', role: 'worker', mode: 'worker', verified: 1, isOwner: 1, isOwnerSystem: 1, email: '', mobile: '', facePhoto: '', trade: '', isPrivate: 0, blocked: 0, deletedAt: 0, lastSeen: 0 }; }
function isOwnerAccount(p){ return !!(p && p.id === OWNER_SYSTEM_ID); }
function profileById(id){ if(id === OWNER_SYSTEM_ID) return ownerIdentity(); return (db.profiles||[]).find(p=>p.id===id) || null; }
// HELP CENTRE PEHCHAN (12 Dec 2026): banda Help Centre mein hai agar us ki help
// report row ho (person:'', no target) ya us ne help-flagged message bheja ho —
// bilkul adminhelpthreads wali pehchan. Chats duplicate filter aur Workers/
// Customers lists se hide, dono yehi helper use karte hain taaki pehchan kabhi
// alag na ho.
function helpCentreIds(){ const ids = new Set(); (db.reports||[]).forEach(r=>{ if(!r.targetId && !(r.person||'').trim() && r.by && r.by !== OWNER_SYSTEM_ID) ids.add(r.by); }); (db.messages||[]).forEach(m=>{ if(m.help && m.toId === OWNER_SYSTEM_ID && m.fromId && m.fromId !== OWNER_SYSTEM_ID) ids.add(m.fromId); }); return ids; }
// ONE-TIME MIGRATION: purani help + owner-chat messages purani Owner ID se system
// identity par. Ibrahim ki NORMAL chats usi ke paas — sirf help/owner wali move
// hoti hain (owner-chat peer ke saath ki poori panel thread samet, jo pehle se hi
// normal Inbox se bahar thi). Messages delete kabhi nahi. Migration se pehle
// alag backup snapshot; guard flag; dobara run par kuch nahi hota.
function migrateOwnerUnbind(){
  if(!db.settings) db.settings = {};
  if(db.settings.ownerUnbindV1) return 0;
  const old = legacyFindOwner();
  let moved = 0;
  try {
    if(fs.existsSync(DB_FILE)){
      const dir = path.join(DATA_DIR, 'backups'); fs.mkdirSync(dir, { recursive: true });
      const snap = path.join(dir, 'db-before-owner-unbind-' + new Date().toISOString().replace(/[:.]/g,'-') + '.json');
      if(!fs.existsSync(snap)) fs.copyFileSync(DB_FILE, snap);
    }
  } catch(e){ console.log('[migrate] owner-unbind backup fail: ' + e.message); }
  if(old && old.id !== OWNER_SYSTEM_ID){
    const ownerPeers = new Set();
    (db.messages||[]).forEach(m=>{ if(m.owner && (m.fromId===old.id || m.toId===old.id)) ownerPeers.add(m.fromId===old.id ? m.toId : m.fromId); });
    (db.messages||[]).forEach(m=>{
      const pair = (m.fromId===old.id || m.toId===old.id);
      if(!pair) return;
      const other = m.fromId===old.id ? m.toId : m.fromId;
      if(m.help || m.owner || ownerPeers.has(other)){
        if(m.fromId===old.id) m.fromId = OWNER_SYSTEM_ID;
        if(m.toId===old.id) m.toId = OWNER_SYSTEM_ID;
        moved++;
      }
    });
    // Purane sessions khatam: PIN se bane panel sessions Ibrahim ki ID par thay —
    // wo zinda rahe to PIN wala banda Ibrahim ban kar normal app chala sakta tha.
    // Ibrahim ko ek dafa dobara login karna hoga; us ka data bilkul waisa hi hai.
    for(const tk of Object.keys(db.sessions||{})) if(db.sessions[tk].profileId===old.id) delete db.sessions[tk];
    db.settings.ownerUnbindFrom = old.id;
  }
  delete db.settings.ownerProfileId;
  db.settings.ownerSystemId = OWNER_SYSTEM_ID;
  db.settings.ownerUnbindV1 = 1;
  saveDb();
  console.log('[migrate] owner-unbind: ' + moved + ' help/owner messages system identity par');
  return moved;
}
// OWNER LOOKUP (4 Dec 2026): ownerProfileId bind authoritative hai — Fawad jaisi email
// collision (kisi aur profile ki email bhi trim karke appEmail se match karti hai) se
// bachne ke liye bind set hone par PEHLE us id ko dhoondhte hain; email match sirf bind
// se pehle fallback hai. (profiles.find pehle email match ko pakadta — bind ke baghair
// galat banda Owner ban jata hai.)
// HELP CENTRE ALAG BOX (12 Dec 2026, user order): Help Centre bilkul alag chat hai —
// sirf help-flagged messages, real-ID chat/calls kabhi nahi. Purana markHelpMessages
// (pehli help message par TAMAM purani real chat par help=1) KHATAM kar diya gaya hai.
// Purane galat-flagged data ke liye one-time mehfooz migration neeche hai
// (migrateHelpSeparate) — messages delete/move kabhi nahi hote, sirf galat help flag
// utarta hai taaki wo chat wapas normal Inbox/chat mein aa jaye.
function migrateHelpSeparate() {
  if (!db.settings) db.settings = {};
  if (db.settings.helpSeparateV1) return 0;
  const owner = findOwner();
  let n = 0;
  if (owner) {
    // Har help sender ke liye anchor = sab se pehli help report row (person:'', no target).
    const anchor = {};
    (db.reports || []).forEach(function (r) {
      if (!r.targetId && !(r.person || '').trim() && r.by && r.by !== owner.id) {
        if (!anchor[r.by] || (r.createdAt || 0) < anchor[r.by].at) anchor[r.by] = { at: r.createdAt || 0, text: String(r.text || '') };
      }
    });
    (db.messages || []).forEach(function (m) {
      if (!m.help) return;
      const pair = (m.fromId === owner.id) || (m.toId === owner.id);
      if (!pair) return;
      const other = m.fromId === owner.id ? m.toId : m.fromId;
      // (a) Pakki pehchan: owner-flag wali message panel chat hai; voice/video/location
      // help composer se ja hi nahi sakte (user: text+photo, Owner: text) — ye hamesha
      // galat flag hui hain, waqt jo bhi ho.
      if (m.owner || ['voice', 'video', 'location', 'livelocation'].includes(m.kind)) { delete m.help; n++; return; }
      // (b) Anchor se pehle ki text/photo: pehli asal help message se pehle ki chat
      // real-ID chat thi. Anchor message = report se pehle ki sab se qareebi sender
      // message jiska text report text se mile (2 min window) — us se pehle wali unflag.
      const a = anchor[other];
      if (!a) return; // report row nahi — pehchan mehfooz nahi, flag rehne do
      let anchorAt = a.at;
      if (a.text) {
        const cand = (db.messages || []).filter(function (x) {
          return x.fromId === other && x.toId === owner.id && String(x.text || '') === a.text &&
            (x.createdAt || 0) <= a.at && (x.createdAt || 0) >= a.at - 120000;
        }).sort(function (x, y) { return (y.createdAt || 0) - (x.createdAt || 0); })[0];
        if (cand) anchorAt = cand.createdAt || a.at;
      }
      if ((m.createdAt || 0) < anchorAt) { delete m.help; n++; }
      // Anchor ke BAAD ki flagged text/photo rehne di jati hai — asal help jawaab aur
      // baad mein re-flag hui normal chat mein farq mehfooz tareeqe se mumkin nahi.
    });
  }
  db.settings.helpSeparateV1 = 1;
  if (n > 0) { saveDb(); console.log('[migrate] help-separate: ' + n + ' galat help flag utare'); }
  else saveDb();
  return n;
}
// OWNER CHAT REGISTER (4 Dec 2026): purani (unflagged) Owner<->peer thread ko panel
// chat banao — saari non-help messages par owner:1 lagao, taaki thread Owner ke
// normal Inbox / unread se nikal kar panel Chats list mein aa jaye. Help messages
// ko haath nahi — wo Help Centre ki hain. Messages kabhi delete/move nahi hote;
// sirf flag lagta hai. Returns: kitni messages flag hui.
function markOwnerMessages(aId, bId) {
  let n = 0;
  (db.messages || []).forEach(function (x) {
    if (((x.fromId === aId && x.toId === bId) || (x.fromId === bId && x.toId === aId)) && !x.help && !x.owner) { x.owner = 1; n++; }
  });
  return n;
}
function findOwner(){ return ownerIdentity(); }
try { migrateOwnerUnbind(); } catch (e) { console.log('[migrate] owner-unbind fail: ' + e.message); }
try { migrateHelpSeparate(); } catch (e) { console.log('[migrate] help-separate fail: ' + e.message); }
const now = () => Date.now();
// ONLINE WINDOW (getpresence jaisa hi): lastSeen 45 second ke andar = Online.
// Double tick isi par mabni hai — offline bande ko notification ka FCM 200 bhi
// 'delivered' nahi banata (Google offline device ke liye queue kar leta hai, aur
// band app ka /api/unread poll bhi header ke Offline se nahi milta). Is liye
// 'delivered' sirf tab banta hai jab banda is window mein Online ho.
function isOnlineProfile(p) { return !!p && p.lastSeen > 0 && now() - p.lastSeen < 45000; }
// ---------- DUAL ROLE (3 Dec 2026): ek account, do mode — Worker / Customer ----------
// mode '' = default: worker account -> 'worker', customer account -> 'customer'.
// mode kabhi role nahi badalta — role wahi rehta hai jo sign-up / verification se bana.
function curMode(p) { if (!p) return 'customer'; if (p.mode === 'worker') return 'worker'; if (p.mode === 'customer') return 'customer'; return p.role === 'worker' ? 'worker' : 'customer'; }
// INBOX SEPARATION BY ROLE (3 Dec 2026; banner/push rule 7 Dec 2026 se badla): har message/call par dono taraf ka mode save hota hai —
// sender ka mode (fromRole) aur recipient ka mode (toMode) bhejte waqt ka. Inbox list aur unread
// badge isi tag + recipient ke CURRENT mode se gate hote hain (inbox SAKHTI se mode-separated —
// doosre mode ki thread kabhi nahi dikhti). Notification (in-app banner + push) doosre mode ke
// message par BHI aata hai — sirf notification mode badalta hai (tap par switch), inbox nahi.
// toRole (10 Dec 2026 se pehle ka tag) ab SIRF send gates ke liye hai — thread/push ka role
// toMode hai (neeche send handler dekhein). Tag se pehle ke purane messages ke liye doosri taraf ke base role se andaza lagaya jata hai
// (customer sirf worker ko, worker sirf customer ko message kar sakta tha).
function msgRoleFor(m, uid) {
  if (!m) return 'customer';
  if (m.fromId === uid && m.fromRole) return m.fromRole;
  if (m.toId === uid && m.toMode) return m.toMode; // NOTIF-MODESWITCH (10 Dec 2026): recipient ka LIVE mode — toRole nahi (wo base-role gate value hai)
  if (m.toId === uid && m.toRole) return m.toRole;
  const otherId = m.fromId === uid ? m.toId : m.fromId;
  const op = db.profiles.find(p => p.id === otherId);
  const orole = op ? op.role : 'customer';
  return orole === 'worker' ? 'customer' : 'worker';
}
function callRoleFor(c, uid) {
  if (!c) return 'customer';
  if (c.callerId === uid && c.fromRole) return c.fromRole;
  if (c.calleeId === uid && c.toRole) return c.toRole;
  const otherId = c.callerId === uid ? c.calleeId : c.callerId;
  const op = db.profiles.find(p => p.id === otherId);
  const orole = op ? op.role : 'customer';
  return orole === 'worker' ? 'customer' : 'worker';
}
// Customer mode ka pata: pehle cust* fields (worker ne Customer ban kar bhara ho),
// warna worker wale main address fields (wahi ghar, wahi banda).
function custAddrOf(p) { if (!p) return { province: '', city: '', mohalla: '', mohallaStreet: '' }; return { province: p.custProvince || p.province || '', city: p.custCity || p.city || '', mohalla: p.custMohalla || p.mohalla || '', mohallaStreet: p.custMohallaStreet || p.mohallaStreet || '' }; }
function custAddrComplete(p) { const a = custAddrOf(p); return !!(a.province && a.city && a.mohalla && a.mohallaStreet); }
// Server start par 30 din se zyada pehle delete hue accounts hamesha ke liye khatam.
// (Yahan hai — `now` ke BAAD — warna `now` TDZ mein hota aur server start hi na hota.)
purgeDeleted();
// Client IP: Suga/proxy ke peeche x-forwarded-for mein asli IP hota hai, warna socket IP.
function clientIp(req){const f=String((req&&req.headers&&req.headers['x-forwarded-for'])||'').split(',')[0].trim();if(f)return f;return (req&&req.socket&&req.socket.remoteAddress)||'';}
function send(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
function body(req) { return new Promise((res, rej) => { let d = ''; req.on('data', c => { d += c; if (d.length > 128 * 1024 * 1024) req.destroy(); }); req.on('end', () => { try { res(d ? JSON.parse(d) : {}); } catch (e) { res({}); } }); req.on('error', rej); }); }
// Body cap 128 MB: 80 MB video base64 mein ~112 MB banta hai + JSON overhead — 50 MB photo (~67 MB base64) aur 80 MB video dono ke liye zaroori hai. Is se chhota cap in limits ko tod deta.
function auth(req, b) { const t = (b && b.token) || (req && req.headers && req.headers['x-token']); if (!t) return null; const s = db.sessions[t]; if (!s) return null; return profileById(s.profileId); }
function pubProfile(p) { if (!p) return null; const { passwordHash, salt, cnicNumber, cnicFront, cnicBack, ...rest } = p; return { ...rest, isOwner: isOwnerAccount(p) ? 1 : 0 }; } // isOwner: inbox peer objects also carry it (chat header, v2)
function pubOwnProfile(p) { if (!p) return null; const { passwordHash, salt, cnicFront, cnicBack, ...rest } = p; return { ...rest, isOwner: isOwnerAccount(p) ? 1 : 0, isOwnerSystem: isOwnerAccount(p) ? 1 : 0 }; } // apni profile: CNIC number sirf khud ko dikhta hai, kisi aur ko nahi
// Worker list/profile seen by others: NEVER show email or contact number — only location.
function pubListProfile(p) { if (!p) return null; const { passwordHash, salt, cnicNumber, cnicFront, cnicBack, email, mobile, ...rest } = p; return { ...rest, isOwner: isOwnerAccount(p) ? 1 : 0 }; } // isOwner: chat header shows 'Rozgar Pakistan Owner' (v2, 4 Dec 2026)
// Work post as seen by the client: counts only, never the raw likes/comments arrays.
function pubPost(p, me) { if (!p) return null; return { id: p.id, userId: p.userId, authorName: p.authorName, authorPhoto: p.authorPhoto, photo: p.photo, caption: p.caption, privacy: p.privacy || 'public', isMine: !!(me && p.userId === me.id), likeCount: (p.likes || []).length, likedByMe: !!(me && (p.likes || []).indexOf(me.id) >= 0), commentCount: (p.comments || []).length, createdAt: p.createdAt }; }
function normPhone(p) { return String(p || '').replace(/\D/g, '').replace(/^92/, '0'); }
// LOCATION NORMALISATION (9 Dec 2026 — Islamabad Plumber fix): purani ghalat province list
// se "Islamabad" province aur "Islamabad Capital Territory" city save ho gaye the; nayi
// dataset (data.js) mein Islamabad Punjab ke neeche city hai. Purane values ko canonical
// karo — case/space-insensitive; jo value mapping mein nahi, woh jaisi ki waisi.
function normProvince(v) { const s = String(v || '').trim().toLowerCase().replace(/\s+/g, ' '); if (s === 'islamabad' || s === 'islamabad capital territory' || s === 'islamabad capital territory (ict)' || s === 'ict') return 'Punjab'; return String(v || '').trim(); }
function normCity(v) { const s = String(v || '').trim().toLowerCase().replace(/\s+/g, ' '); if (s === 'islamabad capital territory' || s === 'islamabad capital territory (ict)' || s === 'ict') return 'Islamabad'; return String(v || '').trim(); }
function isSuspended(p) { return !!(p && p.suspendedUntil && p.suspendedUntil > now()); }
function suspendText(p) { return 'Ye account ' + new Date(p.suspendedUntil).toLocaleString() + ' tak suspend hai. Tab tak message, request ya call nahi kar sakte.'; }
function blockSuspended(p) { if (!p) return null; if (p.deletedAt) return 'Ye account delete hai — 30 din ke andar restore ho sakta hai.'; if (p.blocked) return 'Ye account block hai. Owner se rabta karein.'; if (isSuspended(p)) return suspendText(p); return null; }

let nodemailer = null; try { nodemailer = require('nodemailer'); } catch (e) { /* Suga par npm install se aata hai; na ho to baqi provider chalte hain */ }

// --- HTTPS email API (Brevo, Resend, SendGrid). Gmail SMTP (Suga par test nahi hua) aakhir mein. ---
async function sendEmailSmtp(to, subject, text, html) {
  if (!process.env.SMTP_PASS || !nodemailer) return false;
  try {
    const tr = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: db.settings.appEmail, pass: process.env.SMTP_PASS } });
    const mail = { from: 'Rozgar Pakistan <' + db.settings.appEmail + '>', to, subject, text };
    if (html) mail.html = html;
    await tr.sendMail(mail);
    return true;
  } catch (e) { console.log('[SMTP fail]', e && e.message); return false; }
}
// OTP email ka HTML hissa — sirf inline CSS, koi bahar ki tasveer/link nahi.
// Plain-text hissa HTML jaisa hi hai (multipart: text + html dono jate hain) —
// kuch spam filter HTML-only mail ko zyada shak se dekhte hain, is liye text part poora hai.
function otpEmailText(code) {
  return 'Rozgar Pakistan\nAap ka verification code\n\n' + code + '\n\nYe code 20 minute tak valid hai.\nAgar aap ne ye code nahi manga to is email ko ignore karein.';
}
function otpEmailHtml(code) {
  return '<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,sans-serif;">'
    + '<div style="max-width:480px;margin:0 auto;padding:24px 16px;">'
    + '<div style="background:#ffffff;border-radius:12px;padding:32px 24px;text-align:center;">'
    + '<div style="font-size:24px;font-weight:bold;color:#1b5e20;">Rozgar Pakistan</div>'
    + '<div style="margin:8px 0 20px;font-size:15px;color:#555555;">Aap ka verification code</div>'
    + '<div style="font-size:40px;font-weight:bold;letter-spacing:8px;color:#111111;background:#f0f7f0;border:1px dashed #1b5e20;border-radius:10px;padding:14px 8px;">' + code + '</div>'
    + '<div style="margin:20px 0 8px;font-size:15px;color:#333333;">Ye code 20 minute tak valid hai.</div>'
    + '<div style="font-size:13px;color:#888888;">Agar aap ne ye code nahi manga to is email ko ignore karein.</div>'
    + '</div></div></body></html>';
}
async function sendEmailHttps(to, subject, text, html) {
  const payload = JSON.stringify({ to, subject, text });
  const key = process.env.BREVO_API_KEY;
  if (key) {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', { method: 'POST', headers: { 'api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ sender: { name: 'Rozgar Pakistan', email: db.settings.appEmail }, to: [{ email: to }], subject, textContent: text }, html ? { htmlContent: html } : {})) });
    return r.ok;
  }
  if (process.env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ from: 'Rozgar Pakistan <' + db.settings.appEmail + '>', to: [to], subject, text }, html ? { html } : {})) });
    return r.ok;
  }
  // SendGrid (free 100/day): Gmail ko Single Sender ke tor par verify karein — domain nahi chahiye.
  if (process.env.SENDGRID_API_KEY) {
    const r = await fetch('https://api.sendgrid.com/v3/mail/send', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.SENDGRID_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ personalizations: [{ to: [{ email: to }] }], from: { email: db.settings.appEmail, name: 'Rozgar Pakistan' }, subject, content: html ? [{ type: 'text/plain', value: text }, { type: 'text/html', value: html }] : [{ type: 'text/plain', value: text }] }) });
    return r.ok;
  }
  if (process.env.SMTP_PASS) return await sendEmailSmtp(to, subject, text, html);
  return false;
}


// ---------- Web Push (RFC 8291 aes128gcm + VAPID, pure Node crypto, no new deps) ----------
// VAPID PUBLIC key (public — client mein embed karna safe hai):
const VAPID_PUBLIC = 'BMz-T71CwyQ0OuhmVjMqMNaY_ber3dtpFYPYougFN6gZX4ud29HeCCgmHDfKJgNvsPZfrb_sKt7jMnouBCFIeZw';
const VAPID_SUBJECT = 'mailto:rozgerpakistan@gmail.com';
function b64urlDecode(s) { s = String(s || '').replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Buffer.from(s, 'base64'); }
function b64urlEncode(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
// Private key sirf env se: Suga Variables mein VAPID_PRIVATE_KEY set karein.
// Kabhi bhi is file ya GitHub mein private key NA likhein.
function vapidPrivateKey() {
  const d = process.env.VAPID_PRIVATE_KEY || '';
  if (!d) return null;
  try {
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(b64urlDecode(d));
    const pub = ecdh.getPublicKey();
    return crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: b64urlEncode(pub.slice(1, 33)), y: b64urlEncode(pub.slice(33)), d }, format: 'jwk' });
  } catch (e) { console.log('[vapid] private key ghalat hai:', e && e.message); return null; }
}
function derToRaw(der) {
  let o = 0;
  if (der[o++] !== 0x30) return null;
  let len = der[o++]; if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = (len << 8) | der[o++]; }
  if (der[o++] !== 0x02) return null;
  const lenR = der[o++]; let r = der.slice(o, o + lenR); o += lenR;
  if (der[o++] !== 0x02) return null;
  const lenS = der[o++]; let s = der.slice(o, o + lenS);
  const pad = (b) => { if (b.length > 32) b = b.slice(b.length - 32); const out = Buffer.alloc(32); b.copy(out, 32 - b.length); return out; };
  return Buffer.concat([pad(r), pad(s)]);
}
function vapidJwt(priv, aud) {
  const header = b64urlEncode(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64urlEncode(Buffer.from(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT })));
  const input = header + '.' + payload;
  const der = crypto.sign('sha256', Buffer.from(input), priv);
  const raw = derToRaw(der);
  if (!raw) throw new Error('VAPID sign fail');
  return input + '.' + b64urlEncode(raw);
}
function encryptPushPayload(sub, payloadStr) {
  const salt = crypto.randomBytes(16);
  const userPub = b64urlDecode(sub.keys.p256dh);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const localPub = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(userPub);
  const info = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), userPub, localPub]);
  const prk = crypto.hkdfSync('sha256', shared, salt, info, 32);
  const cek = crypto.hkdfSync('sha256', prk, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = crypto.hkdfSync('sha256', prk, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);
  const payload = Buffer.from(payloadStr, 'utf8');
  const plain = Buffer.alloc(4096 - 16);
  payload.copy(plain, 0);
  plain[payload.length] = 2; // 0x02 delimiter, baaki zero padding
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096, 0);
  return { body: Buffer.concat([salt, rs, Buffer.from([65]), localPub, ct]), salt, localPub };
}
async function sendWebPush(sub, payload) {
  const priv = vapidPrivateKey();
  if (!priv) { console.log('[push] VAPID_PRIVATE_KEY nahi set — push nahi bheja'); return { ok: false, reason: 'no-vapid' }; }
  try {
    const origin = new URL(sub.endpoint).origin;
    const jwt = vapidJwt(priv, origin);
    const enc = encryptPushPayload(sub, JSON.stringify(payload));
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        'TTL': '86400',
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'aes128gcm',
        'Encryption': 'salt=' + b64urlEncode(enc.salt),
        'Crypto-Key': 'dh=' + b64urlEncode(enc.localPub) + '; p256ecdsa=' + VAPID_PUBLIC,
        'Authorization': 'vapid t=' + jwt + ', k=' + VAPID_PUBLIC
      },
      body: enc.body
    });
    if (res.status === 404 || res.status === 410) {
      db.pushSubs = db.pushSubs.filter(x => x.endpoint !== sub.endpoint); saveDb();
      console.log('[push] dead subscription hatayi:', String(sub.endpoint).slice(0, 60));
      return { ok: false, reason: 'gone', status: res.status };
    }
    return { ok: res.ok, status: res.status };
  } catch (e) { console.log('[push] send fail:', e && e.message); return { ok: false, reason: String(e && e.message || e) }; }
}
async function sendPushToProfile(profileId, payload) {
  const subs = (db.pushSubs || []).filter(x => x.profileId === profileId);
  let sent = 0, failed = 0;
  for (const sub of subs) {
    const r = await sendWebPush(sub, payload);
    if (r.ok) sent++; else failed++;
  }
  // FCM (APK closed-app): har push ke saath FCM bhi — web push se alag, usko chhede baghair.
  // payload mein type/peerId/peerName/callId/fcmBody ho to wahi, warna tag se nikalo (chat-<id> / call-<id>).
  // FCM ka fail hona message/call ko kabhi nahi rokta (callers pehle se .catch(()=>{}) karte hain).
  // DOUBLE-TICK FIX (3 Dec 2026): FCM ka result pehle yahin phenk diya jata tha, is liye
  // notification phone par pahunchne par bhi sender ko single tick dikhta tha. Ab result
  // wapas karte hain — kisi bhi channel (web push ya FCM) se notification deliver hua to 'delivered'.
  let fcmSent = 0, fcmTotal = 0;
  try {
    const tag = String(payload.tag || '');
    const fr = await sendFcmToProfile(profileId, {
      type: payload.type || (tag.indexOf('call-') === 0 ? 'call' : 'message'),
      title: payload.title || 'Rozgar Pakistan',
      body: payload.fcmBody || payload.body || '',
      peerId: payload.peerId || (tag.indexOf('chat-') === 0 ? tag.slice(5) : ''),
      peerName: payload.peerName || '',
      role: payload.role || '',
      callId: payload.callId || (tag.indexOf('call-') === 0 ? tag.slice(5) : ''),
      msgId: payload.msgId || ''
    });
    fcmSent = (fr && fr.sent) || 0; fcmTotal = (fr && fr.total) || 0;
  } catch (e) { console.log('[fcm] push fail:', e && e.message); }
  return { sent, failed, total: subs.length, fcmSent, fcmTotal, delivered: sent > 0 || fcmSent > 0 };
}
function pushBodyForMessage(me, m) {
  const who = me.fullName || '';
  if (m.kind === 'voice') return '🎤 Voice message — ' + who;
  if (m.kind === 'photo') return '📷 Photo — ' + who;
  if (m.kind === 'video') return '🎬 Video — ' + who;
  if (m.kind === 'location') return '📍 Location — ' + who;
  if (m.kind === 'livelocation') return '📍 Live Location — ' + who;
  return 'Naya message — ' + who + ': ' + String(m.text || '').slice(0, 80);
}


// ---------- FCM (APK closed-app push, FCM v1 REST, pure Node crypto — zero new deps) ----------
// Kaise kaam karta hai: APK (v7/v8) apna FCM token POST /api/push-fcm-token par bhejta hai.
// Server yahan se FCM v1 API ko DATA-ONLY message bhejta hai (notification field NAHI —
// APK ki MyFirebaseMessagingService khud notification banati hai: call par ringtone +
// vibration, message par normal sound; app BAND ho to bhi onMessageReceived chalta hai).
// Credentials sirf env se: Suga Variables mein FCM_SERVICE_ACCOUNT_JSON set karein
// (Firebase Console → Project settings → Service accounts → Generate new private key).
// Kabhi bhi is file ya GitHub mein service-account key NA likhein.
// Agar env nahi set to server bilkul pehle jaisa chalta hai — send skip, 'fcm-not-configured' log.
let _fcmSa = undefined; // undefined = abhi check nahi hua; null = set nahi / ghalat
let _fcmLogged = false;
function fcmServiceAccount() {
  if (_fcmSa !== undefined) return _fcmSa;
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON || '';
  if (!raw) { _fcmSa = null; return null; }
  try {
    const j = JSON.parse(raw);
    if (!j.project_id || !j.client_email || !j.private_key) throw new Error('service account mein project_id/client_email/private_key nahi');
    _fcmSa = j; return j;
  } catch (e) { console.log('[fcm] FCM_SERVICE_ACCOUNT_JSON ghalat hai:', e && e.message); _fcmSa = null; return null; }
}
let _googleTokenCache = {}; // scope -> { token, expMs }
// Google OAuth access token — FCM aur Drive DONO isi ek raaste se lete hain:
// wahi service account (FCM_SERVICE_ACCOUNT_JSON), wahi RS256 JWT sign, wahi
// token exchange. Sirf scope alag hota hai. Token/key ki VALUE kabhi log nahi hoti.
async function googleAccessToken(scope) {
  const sa = fcmServiceAccount(); if (!sa) return null;
  const c = _googleTokenCache[scope];
  if (c && c.expMs > Date.now() + 60000) return c.token;
  const nowS = Math.floor(Date.now() / 1000);
  const header = b64urlEncode(Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const payload = b64urlEncode(Buffer.from(JSON.stringify({ iss: sa.client_email, scope, aud: 'https://oauth2.googleapis.com/token', exp: nowS + 3600, iat: nowS })));
  const input = header + '.' + payload;
  let sig;
  try {
    const key = crypto.createPrivateKey(sa.private_key);
    sig = crypto.sign('sha256', Buffer.from(input), key);
  } catch (e) { console.log('[google] private_key se sign nahi hua:', e && e.message); return null; }
  const jwt = input + '.' + b64urlEncode(sig);
  try {
    const res = await fetch(process.env.GOOGLE_OAUTH_TOKEN_URL || 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + encodeURIComponent(jwt),
      signal: AbortSignal.timeout(10000)
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) { console.log('[google] access token nahi mila:', res.status, String(j.error || j.error_description || '').slice(0, 120)); return null; }
    _googleTokenCache[scope] = { token: j.access_token, expMs: Date.now() + (Math.max(60, (+j.expires_in || 3600) - 60) * 1000) };
    return _googleTokenCache[scope].token;
  } catch (e) { console.log('[google] oauth token fetch fail:', e && e.message); return null; }
}
// FCM v1 token — wahi JWT raasta, scope sirf FCM wala; purana behaviour same.
async function fcmAccessToken() { return googleAccessToken('https://www.googleapis.com/auth/firebase.messaging'); }
async function sendFcmToProfile(profileId, data) {
  const toks = (db.fcmTokens || []).filter(x => x.profileId === profileId);
  if (!toks.length) return { sent: 0, failed: 0, total: 0, reason: 'no-tokens' };
  const sa = fcmServiceAccount();
  if (!sa) {
    if (!_fcmLogged) { _fcmLogged = true; console.log('[fcm] fcm-not-configured — FCM_SERVICE_ACCOUNT_JSON nahi set, FCM push skip (message/call phir bhi deliver hota hai)'); }
    return { sent: 0, failed: 0, total: toks.length, reason: 'fcm-not-configured' };
  }
  const at = await fcmAccessToken();
  if (!at) return { sent: 0, failed: toks.length, total: toks.length, reason: 'no-access-token' };
  let sent = 0, failed = 0;
  for (const t of toks) {
    try {
      const res = await fetch('https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(sa.project_id) + '/messages:send', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + at, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: { token: t.token, data: { type: String(data.type || 'message'), title: String(data.title || 'Rozgar Pakistan'), body: String(data.body || ''), peerId: String(data.peerId || ''), peerName: String(data.peerName || ''), role: String(data.role || ''), callId: String(data.callId || ''), msgId: String(data.msgId || '') }, android: { priority: 'high' } } }),
        signal: AbortSignal.timeout(10000)
      });
      const j = await res.json().catch(() => ({}));
      if (res.ok) { sent++; continue; }
      const errMsg = String((j.error && (j.error.message || j.error.status)) || '');
      if (res.status === 404 || /UNREGISTERED/i.test(errMsg)) {
        db.fcmTokens = (db.fcmTokens || []).filter(x => x.token !== t.token); saveDb();
        console.log('[fcm] dead token hataya:', String(t.token).slice(0, 20) + '...');
      } else console.log('[fcm] send fail:', res.status, errMsg.slice(0, 120));
      failed++;
    } catch (e) { console.log('[fcm] send fail:', e && e.message); failed++; }
  }
  return { sent, failed, total: toks.length };
}
// Morning-test text (user ki spec): title "Rozgar Pakistan", body = sender ka naam + message preview,
// taaki pata chale kis ne message bheja. Tap par chat khulni chahiye — data mein peerId/peerName
// is liye hai (v9 APK deep-link karega; v7/v8 app kholta hai, specific chat abhi nahi).
function fcmBodyForMessage(me, m) {
  const who = me.fullName || '';
  if (m.kind === 'voice') return who + ': 🎤 Voice message';
  if (m.kind === 'photo') return who + ': 📷 Photo';
  if (m.kind === 'video') return who + ': 🎬 Video';
  if (m.kind === 'location') return who + ': 📍 Location';
  if (m.kind === 'livelocation') return who + ': 📍 Live Location';
  return who + ': ' + String(m.text || '').slice(0, 100);
}

// ---------- GOOGLE DRIVE DAILY BACKUP (3 Dec 2026 — user order: rozana Drive mein backup jaye) ----------
// Kaise kaam karta hai: wahi Firebase service account (FCM_SERVICE_ACCOUNT_JSON,
// Suga Variables mein pehle se set) dobara use hota hai — koi nayi key nahi chahiye.
// Server rozana ek dafa poora db.json user ke Google Drive ke "Backup" folder mein
// rozgar-pakistan-backup-YYYY-MM-DD.json ke naam se upload karta hai (har din NAYI
// file; purani Drive files kabhi overwrite/delete nahi hoti).
// Pehli auto-upload se pehle user ko 2 kaam karne hain (warna upload fail hoga aur
// wajah Owner panel ki status line mein likhi aayegi):
// (1) Drive mein "Rozgar Pakistan" folder ke andar "Backup" folder ko service-account
//     email ke saath Editor share karein — email Owner panel mein dikhta hai.
// (2) Google Cloud Console (Firebase project) mein Google Drive API enable karein:
//     console.cloud.google.com → APIs & Services → Library → "Google Drive API" → Enable.
// Upload fail ho to local backup (.bak + data/backups/ snapshots) pehle jaise chalta
// hai; server crash nahi hota; sirf ek dafa 5 minute baad dobara try, phir agle din.
const DRIVE_BACKUP_FOLDER_ID = '1cdsSIIx1rF-49vbJq5GwO6kMm-AaUL3c'; // user ke Drive mein "Rozgar Pakistan" folder ke andar "Backup" folder
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_UPLOAD_INTERVAL_MS = 24 * 3600 * 1000;
const DRIVE_FIRST_RUN_DELAY_MS = 30 * 60 * 1000; // server start ke 30 min baad pehli dafa (agar us din ka backup baqi ho)
const DRIVE_RETRY_DELAY_MS = 5 * 60 * 1000;
// Test/debug override (default = asli Google endpoint): harness mock server ke liye.
const DRIVE_UPLOAD_URL = process.env.DRIVE_UPLOAD_URL || 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';
let _driveUploadRunning = false;
let _driveRetryTimer = null;
function driveBackupState() { if (!db.settings) db.settings = {}; if (!db.settings.driveBackup) db.settings.driveBackup = {}; return db.settings.driveBackup; }
function driveBackupStatus() {
  const sa = fcmServiceAccount();
  const st = driveBackupState();
  return { ok: true, configured: !!sa, serviceAccountEmail: sa ? sa.client_email : '', folderId: DRIVE_BACKUP_FOLDER_ID, lastOkAt: st.lastOkAt || null, lastFileName: st.lastFileName || '', lastError: st.lastError || '', lastErrorAt: st.lastErrorAt || null, nextRunAt: st.nextRunAt || null };
}
function driveBackupMarkError(code, text) {
  const st = driveBackupState();
  st.lastError = text; st.lastErrorAt = now(); st.nextRunAt = now() + DRIVE_UPLOAD_INTERVAL_MS;
  try { saveDb(); } catch (e) {}
  console.log('[drive] backup fail (' + code + '):', text);
}
function driveUploadErrorText(res, j) {
  const msg = String((j && j.error && (j.error.message || j.error.details || '')) || '');
  if (res.status === 403 && /has not been used in project|is disabled/i.test(msg)) return { code: 'drive-api-not-enabled', text: 'Google Drive API enable nahi hai — Google Cloud Console → APIs & Services → Library → "Google Drive API" → Enable karein.' };
  if (res.status === 404 || /notFound|file not found/i.test(msg)) return { code: 'folder-not-found', text: 'Backup folder nahi mila — Owner panel mein dikh rahe email ko Drive ke Backup folder mein Editor banayein, ya folder ID check karein.' };
  if (res.status === 403) return { code: 'folder-not-shared', text: 'Backup folder share nahi hua — Owner panel mein dikh rahe email ko Drive ke Backup folder mein Editor banayein.' };
  if (res.status === 401) return { code: 'auth-failed', text: 'Google login fail — service account check karein.' };
  return { code: 'upload-failed', text: 'Upload fail (HTTP ' + res.status + '): ' + msg.slice(0, 140) };
}
function driveUploadMultipart(buf, name) {
  const boundary = '----rozgar' + uid();
  const meta = JSON.stringify({ name, mimeType: 'application/json', parents: [DRIVE_BACKUP_FOLDER_ID] });
  const body = Buffer.concat([
    Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta + '\r\n'),
    Buffer.from('--' + boundary + '\r\nContent-Type: application/json\r\n\r\n'),
    buf,
    Buffer.from('\r\n--' + boundary + '--\r\n')
  ]);
  return { boundary, body };
}
async function uploadBackupToDrive(reason, allowRetry) {
  if (_driveUploadRunning) return { ok: false, error: 'Pehle se upload chal raha hai.' };
  _driveUploadRunning = true;
  try {
    const sa = fcmServiceAccount();
    if (!sa) { const t = 'Service account set nahi — Suga Variables mein FCM_SERVICE_ACCOUNT_JSON set karein.'; driveBackupMarkError('not-configured', t); return { ok: false, error: t }; }
    const at = await googleAccessToken(DRIVE_SCOPE);
    if (!at) { const t = 'Google se token nahi mila — net check karke dobara try karein.'; driveBackupMarkError('no-access-token', t); if (allowRetry !== false) scheduleDriveRetry(); return { ok: false, error: t }; }
    let buf;
    try { buf = fs.readFileSync(DB_FILE); } catch (e) { const t = 'Server par backup file nahi mili.'; driveBackupMarkError('no-local-backup', t); return { ok: false, error: t }; }
    const name = 'rozgar-pakistan-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    const mp = driveUploadMultipart(buf, name);
    let res, j;
    try {
      res = await fetch(DRIVE_UPLOAD_URL, { method: 'POST', headers: { 'Authorization': 'Bearer ' + at, 'Content-Type': 'multipart/related; boundary=' + mp.boundary }, body: mp.body, signal: AbortSignal.timeout(120000) });
      j = await res.json().catch(() => ({}));
    } catch (e) { const t = 'Google Drive se rabta nahi hua — net/server masla, agle din dobara try hoga.'; driveBackupMarkError('network', t); if (allowRetry !== false) scheduleDriveRetry(); return { ok: false, error: t }; }
    if (!res.ok) { const e2 = driveUploadErrorText(res, j); driveBackupMarkError(e2.code, e2.text); if (allowRetry !== false) scheduleDriveRetry(); return { ok: false, error: e2.text }; }
    const st = driveBackupState();
    st.lastOkAt = now(); st.lastFileName = name; st.lastError = ''; st.lastErrorAt = null; st.nextRunAt = now() + DRIVE_UPLOAD_INTERVAL_MS;
    try { saveDb(); } catch (e) {}
    console.log('[drive] backup upload ho gaya:', name, 'fileId', (j && j.id) || '');
    return { ok: true, fileName: name, fileId: (j && j.id) || '', reason: reason || 'daily' };
  } finally { _driveUploadRunning = false; }
}
function scheduleDriveRetry() {
  if (_driveRetryTimer) return; // sirf EK retry, 5 minute baad; phir agle din tak intezar
  _driveRetryTimer = setTimeout(async () => { _driveRetryTimer = null; await uploadBackupToDrive('retry', false); }, DRIVE_RETRY_DELAY_MS);
}
function startDriveBackupTimer() {
  const st = driveBackupState();
  let firstDelay;
  if (!st.nextRunAt || st.nextRunAt <= now()) firstDelay = DRIVE_FIRST_RUN_DELAY_MS;
  else firstDelay = Math.min(st.nextRunAt - now(), DRIVE_UPLOAD_INTERVAL_MS);
  setTimeout(async () => {
    await uploadBackupToDrive('daily');
    setInterval(() => { uploadBackupToDrive('daily'); }, DRIVE_UPLOAD_INTERVAL_MS);
  }, firstDelay);
}
// ---------- Metered TURN (call relay) — GET /api/turnservers ----------
// Suga Variables: METERED_TURN_APP (app name, e.g. rozgar-pakistan) aur
// METERED_TURN_API_KEY (credential ki API key, ya username:password).
// Key/credential ki VALUE kabhi log nahi hoti, kabhi repo mein nahi aati,
// aur raw API key kabhi response mein wapas nahi bheji jati.
// Order: (1) Metered REST API se iceServers, (2) static credential parse,
// (3) Google STUN-only fallback — call pehle jaisi chalti rahe.
// NOTE: iceServers array mein TURN username+credential hota hai — browser ko
// TURN use karne ke liye yehi chahiye hota hai (Metered ki apni docs ke
// mutabiq Get Credential API yehi array front-end ko deti hai). Account wali
// secretKey yahan kabhi use/store/return nahi hoti.
const TURN_STUN_ONLY = [{ urls: 'stun:stun.l.google.com:19302' }];
const TURN_CACHE_MS = 12 * 60 * 60 * 1000;
let turnCache = { at: 0, iceServers: null, source: '' };
// Metered docs (metered.ca/docs/llms-turn-server.txt): free plan par
// standard.relay.metered.ca; global.relay.metered.ca recommended endpoint hai.
function turnStaticServers(u, p) {
  const c = { username: u, credential: p };
  return [
    { urls: 'stun:stun.relay.metered.ca:80' },
    { urls: 'turn:standard.relay.metered.ca:80', ...c },
    { urls: 'turn:standard.relay.metered.ca:80?transport=tcp', ...c },
    { urls: 'turn:standard.relay.metered.ca:443', ...c },
    { urls: 'turns:standard.relay.metered.ca:443?transport=tcp', ...c },
    { urls: 'turn:global.relay.metered.ca:80', ...c },
    { urls: 'turn:global.relay.metered.ca:80?transport=tcp', ...c },
    { urls: 'turn:global.relay.metered.ca:443', ...c },
    { urls: 'turns:global.relay.metered.ca:443?transport=tcp', ...c },
    { urls: 'stun:stun.l.google.com:19302' },
  ];
}
function turnCleanIceArray(arr) {
  if (!Array.isArray(arr)) return null;
  const out = [];
  for (const x of arr) {
    if (!x || typeof x !== 'object') continue;
    const urls = x.urls;
    if (typeof urls !== 'string' && !Array.isArray(urls)) continue;
    if (typeof urls === 'string' && !/^(stun|turn|turns):/.test(urls)) continue;
    const o = { urls };
    if (x.username) o.username = String(x.username);
    if (x.credential) o.credential = String(x.credential);
    out.push(o);
  }
  return out.length ? out : null;
}
// METERED_TURN_API_KEY ko static credential samajh kar parse karein:
// JSON {"username":"..","password":".."} / {"username":"..","credential":".."},
// ya pasted ICE array, ya 'user:pass' / 'user|pass' / 'user pass'.
function turnParseStatic(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s[0] === '{' || s[0] === '[') {
    try {
      const o = JSON.parse(s);
      if (Array.isArray(o)) return turnCleanIceArray(o);
      const u = o.username || o.user || '';
      const p = o.password || o.credential || o.cred || '';
      if (u && p) return turnStaticServers(String(u), String(p));
    } catch (e) { /* neeche separator try karein */ }
  }
  const m = s.match(/^([^:\s|]+)[:|\s]+(.+)$/);
  if (m && m[1] && m[2]) return turnStaticServers(m[1].trim(), m[2].trim());
  return null;
}
async function turnFetchRest(app, key) {
  const url = 'https://' + encodeURIComponent(app) + '.metered.live/api/v1/turn/credentials?apiKey=' + encodeURIComponent(key);
  const ctl = new AbortController();
  const to = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, 8000);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) return null;
    const d = await r.json();
    return turnCleanIceArray(d);
  } catch (e) { return null; }
  finally { clearTimeout(to); }
}
const routes = {
  // ---------- auth ----------
  'POST /api/signup': (b, q, req) => {
    const name = String(b.fullName || '').trim();
    const contact = String(b.email || b.mobile || '').trim();
    if (!name || !contact || !b.password) return { ok: false, error: 'Name, email/mobile aur password zaroori hain.' };
    const isEmail = contact.includes('@');
    const dup = db.profiles.find(p => isEmail ? p.email.toLowerCase() === contact.toLowerCase() : (p.mobile && normPhone(p.mobile) === normPhone(contact)));
    if (dup) return { ok: false, error: isEmail ? 'Already Used' : 'Already Account', field: 'contact' };
    const salt = uid(); const id = uid();
    const p = { id, fullName: name, email: contact.includes('@') ? contact : '', mobile: contact.includes('@') ? '' : contact, passwordHash: sha(salt + b.password), salt, role: b.role || 'customer', trade: b.trade || '', province: '', city: '', mohalla: '', address: '', experience: '', bio: '', verified: 0, otpVerified: 0, cnicFront: '', cnicBack: '', cnicNumber: '', cnicName: '', facePhoto: '', blocked: 0, suspendedUntil: 0, createdAt: now(), lastSeen: 0, deviceId: b.deviceId || '', deviceName: b.deviceName || '', lastGps: b.gps || null, lastIp: clientIp(req), pendingName: '', mode: '', custProvince: '', custCity: '', custMohalla: '', custMohallaStreet: '' };
    db.profiles.push(p); saveDb();
    const token = uid(); db.sessions[token] = { profileId: id, createdAt: now() }; saveDb();
    return { ok: true, token, profile: pubOwnProfile(p) };
  },
  'POST /api/login': (b, q, req) => {
    const c = String(b.email || '').trim();
    const p = db.profiles.find(x => c.includes('@') ? x.email.toLowerCase() === c.toLowerCase() : (x.mobile && normPhone(x.mobile) === normPhone(c)));
    if (!p || p.passwordHash !== sha(p.salt + (b.password || ''))) return { ok: false, error: 'Email/number ya password ghalat hai.' };
    // SELF-RESTORE ON LOGIN (user ka apna faisla, 2 Dec 2026): agar account delete hue 30 din
    // se kam hue hain to login par account khud-bakhud wapis restore ho jata hai — Owner ki
    // zaroorat nahi, data waisa ka waisa. 30 din guzar gaye to account hamesha ke liye khatam.
    let _restored = false;
    if (p.deletedAt) {
      if (now() - p.deletedAt > DELETE_KEEP_MS) { purgeDeleted(); return { ok: false, error: '30 din guzar gaye — account hamesha ke liye delete ho gaya.' }; }
      p.deletedAt = 0; _restored = true;
    }
    // Block/suspend par bhi login hota hai — ID khulti hai, naam ke saath status dikhta hai; message/call server par band rehte hain. (Pehle login hi rok diya jata tha — yehi gap tha.)
    // One ID, one mobile: a login from a different device moves the session there —
    // the old device's sessions are removed, so the same ID cannot stay live on two mobiles.
    if (b.deviceId) {
      if (p.deviceId && p.deviceId !== b.deviceId) {
        for (const tk of Object.keys(db.sessions)) if (db.sessions[tk].profileId === p.id) delete db.sessions[tk];
      }
      p.deviceId = b.deviceId;
    }
    if (b.deviceName) p.deviceName = b.deviceName;
    if (b.gps) p.lastGps = b.gps;
    p.lastLoginAt = now(); p.lastIp = clientIp(req); saveDb();
    const token = uid(); db.sessions[token] = { profileId: p.id, createdAt: now() }; saveDb();
    return { ok: true, token, profile: pubOwnProfile(p), restored: _restored };
  },
  // ---------- OTP (20 min, auto-verify on client after 6 digits) ----------
  'POST /api/sendotpcode': async (b) => {
    const email = String(b.email || '').trim();
    if (!email.includes('@')) return { ok: false, error: 'Sahi email likhein.' };
    // SIGN-UP DUP EMAIL (9 Dec 2026): sirf sign-up form se purpose 'signup' aata hai — agar ye email pehle se registered hai to code BILKUL NA bhejo, seedha 'Already Used'. OTP store bhi NA karo, email bhi NA bhejo. Bina purpose ke (verify/edit dobara-verify) waisa ka waisa — logged-in user apni khud ki email dobara verify kar sakta hai.
    if (b.purpose === 'signup' && db.profiles.some(x => String(x.email || '').trim().toLowerCase() === email.toLowerCase())) return { ok: false, error: 'Already Used' };
    const code = String(Math.floor(100000 + Math.random() * 900000));
    db.otps = db.otps.filter(o => o.email !== email);
    db.otps.push({ email, code: sha(code), expiresAt: now() + OTP_MINUTES * 60 * 1000 }); saveDb();
    const sent = await sendEmailHttps(email, 'Rozgar Pakistan code: ' + code, otpEmailText(code), otpEmailHtml(code));
    if (!sent) {
      if (ALLOW_TEST_OTP) { console.log('[TEST OTP] ' + email + ' -> ' + code + ' (sirf local test mode mein log mein; production mein kabhi client ko nahi bheja jata)'); return { ok: true, sent: false, note: 'Email provider set nahi — code server log mein hai (test mode).' }; }
      return { ok: false, error: 'Email bhejne wala provider set nahi hai (Brevo/Resend/SendGrid API key ya Gmail App Password). Owner se kahein ke wo key lagayein.' };
    }
    return { ok: true, sent: true };
  },
  'POST /api/verifyotpcode': (b) => {
    const o = db.otps.find(x => x.email === String(b.email || '').trim());
    if (!o || o.expiresAt < now()) return { ok: false, error: 'Code expire ho gaya — dobara bhejein.' };
    if (o.code !== sha(String(b.code || '').trim())) return { ok: false, error: 'Ghalat code — dobara likhein.' };
    // Mark this OTP as verified so a verified worker's email change can prove the new email belongs to him.
    o.verifiedAt = now();
    const p = db.profiles.find(x => x.email === String(b.email || '').trim());
    if (p) { p.otpVerified = 1; }
    saveDb();
    return { ok: true };
  },
  // ---------- Forgot Password (sirf verified account: worker = Owner-approved, customer = Email OTP verified) ----------
  'POST /api/forgotpassword': async (b) => {
    const email = String(b.email || '').trim().toLowerCase();
    if (!email.includes('@')) return { ok: false, error: 'Sahi email likhein.' };
    const p = db.profiles.find(x => String(x.email || '').trim().toLowerCase() === email);
    if (!p) return { ok: false, error: 'Is email se koi account nahi mila.' };
    const isVerified = p.role === 'worker' ? p.verified === 1 : p.otpVerified === 1;
    if (!isVerified) return { ok: false, error: 'Ye account verify nahi hai — pehle apni verification mukammal karein, phir password reset ho sakega.' };
    const code = String(Math.floor(100000 + Math.random() * 900000));
    if (!Array.isArray(db.resetOtps)) db.resetOtps = [];
    db.resetOtps = db.resetOtps.filter(o => o.email !== email);
    db.resetOtps.push({ email, code: sha(code), expiresAt: now() + OTP_MINUTES * 60 * 1000 }); saveDb();
    const sent = await sendEmailHttps(email, 'Rozgar Pakistan password reset code', 'Aap ka Rozgar Pakistan password reset code: ' + code + '\nYe code 20 minute tak valid hai. Agar aap ne ye request nahi ki to is email ko ignore karein.');
    if (!sent) {
      if (ALLOW_TEST_OTP) { console.log('[TEST RESET] ' + email + ' -> ' + code + ' (sirf local test mode mein log mein; production mein kabhi client ko nahi bheja jata)'); return { ok: true, sent: false, note: 'Email provider set nahi — code server log mein hai (test mode).' }; }
      return { ok: false, error: 'Email bhejne wala provider set nahi hai (Brevo/Resend/SendGrid API key ya Gmail App Password). Owner se kahein ke wo key lagayein.' };
    }
    return { ok: true, sent: true };
  },
  'POST /api/resetpassword': (b) => {
    const email = String(b.email || '').trim().toLowerCase();
    if (!email.includes('@')) return { ok: false, error: 'Sahi email likhein.' };
    if (!b.newPassword || String(b.newPassword).length < 6) return { ok: false, error: 'Naya password kam az kam 6 harf ka ho.' };
    if (!Array.isArray(db.resetOtps)) db.resetOtps = [];
    const o = db.resetOtps.find(x => x.email === email);
    if (!o || o.expiresAt < now()) return { ok: false, error: 'Code expire ho gaya — dobara bhejein.' };
    if (o.code !== sha(String(b.code || '').trim())) return { ok: false, error: 'Ghalat code — dobara likhein.' };
    const p = db.profiles.find(x => String(x.email || '').trim().toLowerCase() === email);
    if (!p) return { ok: false, error: 'Is email se koi account nahi mila.' };
    const salt = uid(); p.salt = salt; p.passwordHash = sha(salt + String(b.newPassword));
    db.resetOtps = db.resetOtps.filter(x => x !== o); saveDb();
    return { ok: true };
  },
  // ---------- profiles / workers ----------
  'GET /api/listprofiles': (b, q) => {
    const me = auth(null, b);
    let list = db.profiles.filter(p => !p.blocked && !isSuspended(p) && !p.deletedAt);
    if (q.trade) list = list.filter(p => p.trade === q.trade);
    // LOCATION NORMALISATION (9 Dec 2026 — Islamabad Plumber fix): stored city purani
    // list ki ho sakti hai ("Islamabad Capital Territory") — normalised compare karo.
    if (q.city) list = list.filter(p => normCity(p.city) === normCity(q.city));
    // Kisi ko bhi unverified worker nahi dikhta — na customer ko, na worker ko (search + list).
    // Sirf apni khud ki profile aur Owner ko chhoot hai. Blocked/suspended/deleted pehle se filtered hain.
    // WORKER VISIBILITY (7 Dec 2026): Private worker public side par kisi ko nahi dikhta — na list, na search. Sirf khud ko aur Owner ko chhoot hai.
    if (!me || !isOwnerAccount(me)) list = list.filter(p => (me && p.id === me.id) || (p.role === 'worker' && p.verified === 1 && curMode(p) !== 'customer' && !p.isPrivate));
    // LOCATION NORMALISATION (9 Dec 2026): wapas bhejte waqt bhi canonical values — client
    // ka exact filter (w.city===tradeCity) purani stored value par na gire.
    return { ok: true, profiles: list.map(p => { const o = (me && me.id === p.id) ? pubProfile(p) : pubListProfile(p); o.province = normProvince(o.province); o.city = normCity(o.city); return o; }) };
  },
  'GET /api/getprofile': (b, q) => { const me = auth(null, b); const p = profileById(q.id); if (!p || p.deletedAt) return { ok: true, profile: null }; return { ok: true, profile: (me && me.id === p.id) ? pubOwnProfile(p) : pubListProfile(p) }; },
  'POST /api/updateprofile': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    // NO EDIT WHILE PENDING: verification pending hai to koi edit-save nahi — na detail, na email, na photo. Owner ke Approve/Reject ke baad hi edit khulta hai (tab verifyPending=0 ho jata hai).
    if (me.role === 'worker' && me.verifyPending === 1 && me.verified !== 1) return { ok: false, error: 'Verification pending hai — Owner ke faisle ka intezar karein, tab tak edit nahi kar sakte.' };
    // Verified worker ka naam/CNIC kabhi change nahi — client se aaye to bhi reject (unverified worker ki verification flow ko ye guard nahi rokta).
    if (me.verified === 1) {
      const _norm = s2 => String(s2 || '').trim();
      const _dig = s2 => String(s2 || '').replace(/\D/g, '');
      if ((b.fullName !== undefined && _norm(b.fullName) && _norm(b.fullName) !== _norm(me.fullName)) || (b.cnicName !== undefined && _norm(b.cnicName) && _norm(b.cnicName) !== _norm(me.cnicName)) || (b.cnicNumber !== undefined && _dig(b.cnicNumber) && _dig(b.cnicNumber) !== _dig(me.cnicNumber))) return { ok: false, error: 'Naam aur CNIC change nahi ho sakte — CNIC wala naam fixed hai.' };
    }
    if (b.email !== undefined) { const e = String(b.email || '').trim().toLowerCase(); if (e && db.profiles.some(x => x.id !== me.id && String(x.email || '').trim().toLowerCase() === e)) return { ok: false, error: 'Already Used' }; }
    // Email tabdeeli (Verification tab Edit / verify form): naya email sirf tab jab uska OTP verify ho chuka ho — bina OTP ke purana email kabhi nahi badalta. Sirf tab jab caller requireEmailOtp bhejta hai (Security Edit — current password se — is gate se bahar hai). Record consume nahi karte — merged signup ko re-verify ke liye chahiye hota hai.
    if (b.requireEmailOtp && b.email !== undefined) { const ne = String(b.email || '').trim().toLowerCase(); const oe = String(me.email || '').trim().toLowerCase(); if (ne && oe && ne !== oe) { const o = db.otps.find(x => x.email === ne && x.verifiedAt && (now() - x.verifiedAt) < OTP_MINUTES * 60 * 1000); if (!o) return { ok: false, error: 'Pehle naye email ka OTP verify karein.' }; } }
    if (b.mobile !== undefined) { const m = normPhone(b.mobile); if (m && db.profiles.some(x => x.id !== me.id && x.mobile && normPhone(x.mobile) === m)) return { ok: false, error: 'Already Account', field: 'mobile' }; }
    // ONE CNIC = ONE verification: kisi doosre account ka verified/pending CNIC dobara save nahi ho sakta (dashes hon ya na hon — digits compare hote hain). Apna CNIC dobara save karna allowed hai.
    if (b.cnicNumber !== undefined) { const cn = String(b.cnicNumber || '').replace(/\D/g, ''); if (cn && db.profiles.some(x => x.id !== me.id && String(x.cnicNumber || '').replace(/\D/g, '') === cn && (x.verified === 1 || x.verifyPending === 1))) return { ok: false, error: 'Already Used', field: 'cnicNumber' }; }
    if (b.bio !== undefined) b.bio = String(b.bio || '').slice(0, 100); // bio max 100 haroof — server side clamp
    // LOCATION NORMALISATION (9 Dec 2026 — Islamabad Plumber fix): province/city canonical
    // save karo — purani list ki stale values ("Islamabad" province / "Islamabad Capital
    // Territory" city) dobara save na hon.
    if (b.province !== undefined) b.province = normProvince(b.province);
    if (b.city !== undefined) b.city = normCity(b.city);
    // MODE-SEPARATION (6 Dec 2026): khaali trade kabhi maujooda trade ko overwrite nahi karta.
    ['mobile', 'email', 'province', 'city', 'mohalla', 'mohallaStreet', 'address', 'trade', 'experience', 'bio', 'facePhoto', 'cnicFront', 'cnicBack', 'cnicNumber', 'cnicName'].forEach(k => { if (b[k] !== undefined) { if (k === 'trade' && String(b.trade || '').trim() === '' && me.trade) return; me[k] = b[k]; } });
    // MODE-SEPARATION (6 Dec 2026): role identity hai — worker ki role is endpoint se kabhi
    // 'customer' mein nahi badal sakti (sirf explicit Owner action se, baad mein). Customer->worker
    // (verification flow) pehle jaisa allowed hai.
    if (b.role && !(me.role === 'worker' && b.role === 'customer')) me.role = b.role; saveDb(); return { ok: true, profile: pubOwnProfile(me) };
  },
  // ---------- DUAL ROLE: mode switch (Worker <-> Customer) ----------
  // Sirf mode badalta hai — role, verification, blue tick, sab waisa ka waisa.
  // Worker mode: sirf worker account (verified ya pending) — plain customer yahan se
  // worker nahi ban sakta, use verification dashboard par jana hota hai (client karta hai).
  // Customer mode: pehli dafa cust address ke saath aaye to save kar lein; us ke baad instant.
  'POST /api/setmode': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const m = String(b.mode || '');
    if (m !== 'worker' && m !== 'customer') return { ok: false, error: 'Ghalat mode.' };
    if (m === 'worker' && me.role !== 'worker') return { ok: false, error: 'worker-verify-needed' };
    if (m === 'customer') {
      // LOCATION NORMALISATION (9 Dec 2026): customer address bhi canonical save karo.
      if (b.custProvince !== undefined) b.custProvince = normProvince(b.custProvince);
      if (b.custCity !== undefined) b.custCity = normCity(b.custCity);
      ['custProvince', 'custCity', 'custMohalla', 'custMohallaStreet'].forEach(k => { if (b[k] !== undefined) me[k] = String(b[k] || '').trim(); });
      // FULL ADDRESS MANDATORY: pata mukammal na ho to Customer mode nahi — client pehle form kholta hai.
      if (!custAddrComplete(me)) return { ok: false, error: 'customer-address-needed' };
    }
    me.mode = m; saveDb(); return { ok: true, profile: pubOwnProfile(me) };
  },
  // ---------- WORKER VISIBILITY: Public / Private (7 Dec 2026) ----------
  // Sirf verified worker apni ID Public/Private kar sakta hai. Private = uski ID
  // public side par kisi ko nahi dikhti (list/search/new chat band); Owner panel
  // mein phir bhi dikhta hai (Private label ke saath). Kuch delete nahi hota.
  'POST /api/setvisibility': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    if (me.role !== 'worker' || me.verified !== 1) return { ok: false, error: 'Sirf verified worker apni ID Public/Private kar sakta hai.' };
    me.isPrivate = b.isPrivate ? 1 : 0; saveDb(); return { ok: true, profile: pubOwnProfile(me) };
  },
  // Verified worker ki detail edit — naam/CNIC hamesha locked, baaki (trade/address/email/mobile) badal sakte hain; blue tick rehta hai.
  'POST /api/updateverifieddetails': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    if (me.verifyPending === 1 && me.verified !== 1) return { ok: false, error: 'Verification pending hai — Owner ke faisle ka intezar karein, tab tak edit nahi kar sakte.' };
    if (me.role !== 'worker' || me.verified !== 1) return { ok: false, error: 'Sirf verified worker apni detail badal sakta hai.' };
    // Naam / CNIC kabhi change nahi — client se aaye to bhi reject.
    const _norm = s2 => String(s2 || '').trim();
    const _dig = s2 => String(s2 || '').replace(/\D/g, '');
    if ((b.fullName !== undefined && _norm(b.fullName) && _norm(b.fullName) !== _norm(me.fullName)) || (b.cnicName !== undefined && _norm(b.cnicName) && _norm(b.cnicName) !== _norm(me.cnicName)) || (b.cnicNumber !== undefined && _dig(b.cnicNumber) && _dig(b.cnicNumber) !== _dig(me.cnicNumber))) return { ok: false, error: 'Naam aur CNIC change nahi ho sakte — CNIC wala naam fixed hai.' };
    // Email tabdeeli: naya email pehle OTP se verify hona lazmi hai.
    if (b.email !== undefined) {
      const ne = String(b.email || '').trim().toLowerCase();
      if (ne && ne !== String(me.email || '').trim().toLowerCase()) {
        if (!ne.includes('@')) return { ok: false, error: 'Sahi email likhein.' };
        if (db.profiles.some(x => x.id !== me.id && String(x.email || '').trim().toLowerCase() === ne)) return { ok: false, error: 'Already Used' };
        const o = db.otps.find(x => x.email === ne && x.verifiedAt && (now() - x.verifiedAt) < 20 * 60 * 1000);
        if (!o) return { ok: false, error: 'Pehle naye email ka OTP verify karein.' };
        db.otps = db.otps.filter(x => x !== o);
        me.email = ne; me.otpVerified = 1;
      }
    }
    if (b.mobile !== undefined) {
      const m = normPhone(b.mobile);
      if (m && db.profiles.some(x => x.id !== me.id && x.mobile && normPhone(x.mobile) === m)) return { ok: false, error: 'Already Account', field: 'mobile' };
      if (m) me.mobile = b.mobile;
    }
    if (b.bio !== undefined) me.bio = String(b.bio || '').slice(0, 100); // bio max 100 haroof — khaali bhi save ho (clear karne ke liye)
    // LOCATION NORMALISATION (9 Dec 2026 — Islamabad Plumber fix): province/city canonical save karo.
    if (b.province !== undefined) b.province = normProvince(b.province);
    if (b.city !== undefined) b.city = normCity(b.city);
    ['province', 'city', 'mohalla', 'mohallaStreet', 'address', 'trade'].forEach(k => { if (b[k] !== undefined && String(b[k]).trim() !== '') me[k] = b[k]; });
    // Verified status rehta hai — CNIC identity nahi badli.
    saveDb(); return { ok: true, profile: pubOwnProfile(me) };
  },

  'POST /api/changepassword': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    if (!b.currentPassword || me.passwordHash !== sha(me.salt + String(b.currentPassword))) return { ok: false, error: 'Maujooda password ghalat hai.' };
    if (!b.newPassword || String(b.newPassword).length < 6) return { ok: false, error: 'Naya password kam az kam 6 harf ka ho.' };
    const salt = uid(); me.salt = salt; me.passwordHash = sha(salt + String(b.newPassword)); saveDb(); return { ok: true };
  },
  'POST /api/verifyprofile': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    if (!me.otpVerified) return { ok: false, error: 'Pehle Email OTP verify karein.' };
    // CUSTOMER: Email OTP hi uski verification hai — na Owner approval, na blue tick, kabhi nahi.
    if (me.role !== 'worker') { me.verified = 0; me.verifyPending = 0; saveDb(); return { ok: true, customer: true, note: 'Customer Email OTP se verify ho gaya — approval ya blue tick nahi.' }; }
    // WORKER: OTP sirf pehla step hai — CNIC front/back + face photo, phir Owner approval, tab blue tick.
    // Dobara submit nahi — jab tak pending hai, Owner ke approval ka intezar karein (Pending card dikhta hai).
    if (me.verifyPending === 1 && me.verified !== 1) return { ok: false, error: 'Verification pehle se pending hai — Owner ke approval ka intezar karein.' };
    if (!b.cnicFront && !me.cnicFront || !b.cnicBack && !me.cnicBack || !b.facePhoto && !me.facePhoto) return { ok: false, error: 'Worker ko CNIC front/back aur face photo dena lazmi hai.' };
    // ONE CNIC = ONE blue tick: ye CNIC kisi doosre account par verified/pending hai to dobara verification nahi. Apna CNIC (reject ke baad dobara) allowed hai.
    const _cnEff = String(b.cnicNumber || me.cnicNumber || '').replace(/\D/g, '');
    if (_cnEff && db.profiles.some(x => x.id !== me.id && String(x.cnicNumber || '').replace(/\D/g, '') === _cnEff && (x.verified === 1 || x.verifyPending === 1))) return { ok: false, error: 'Already Used', field: 'cnicNumber' };
    me.verifyPending = 1; me.verifySubmittedAt = now(); me.cnicFront = b.cnicFront || me.cnicFront; me.cnicBack = b.cnicBack || me.cnicBack; me.facePhoto = b.facePhoto || me.facePhoto; me.cnicNumber = b.cnicNumber || me.cnicNumber; me.cnicName = b.cnicName || me.cnicName; saveDb();
    return { ok: true, profile: pubOwnProfile(me), note: 'Verification Owner ko bheji gayi — wo 24 ghante mein approve/reject karega.' };
  },
  // ---------- inbox / chat (shared server — dono taraf dikhta hai) ----------
  'POST /api/sendinboxmessage': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    if (b.toId === me.id) return { ok: false, error: 'Apne aap ko message nahi bhej sakte.' };
    const to = profileById(b.toId); if (!to) return { ok: false, error: 'Woh banda nahi mila.' };
    if ((isOwnerAccount(me) || isOwnerAccount(to)) && !b.help && !b.owner) return { ok: false, error: 'Owner se sirf Help Center ya Owner panel chat se rabta ho sakta hai.' };
    // Owner se chat: blocked/suspended banda Owner ko message kar sakta hai (Help Centre/chat), aur Owner blocked/suspended bande ko jawaab de sakta hai. Baaki sab ke liye block/suspend band hai.
    const _ownerChat = isOwnerAccount(me) || isOwnerAccount(to);
    const _s1 = blockSuspended(me);
    // MODE-AWARE SEND GATE (4 Dec 2026): block/suspend sirf WORKER side par hai.
    // Customer mode mein blocked/suspended banda verified worker ko message kar sakta hai
    // (uski customer side poori tarah chalti rehti hai); Worker mode mein message band rehta hai.
    // Delete hua account kabhi nahi — us par customer-mode chhoot nahi.
    const _custGate = _s1 && !_ownerChat && !me.deletedAt && curMode(me) === 'customer';
    if (_s1 && !_ownerChat && !_custGate) return { ok: false, error: _s1 };
    if (isSuspended(to) && !isOwnerAccount(me)) return { ok: false, error: 'Woh account suspend hai — us se rabta nahi ho sakta.' };
    if (to.blocked && !isOwnerAccount(me)) return { ok: false, error: 'Woh account block hai.' };
    if (to.deletedAt) return { ok: false, error: 'Ye account delete hai.' };
    // WORKER VISIBILITY (7 Dec 2026): Private worker ko koi naya message nahi — na customer, na worker. Owner ko chhoot hai (panel/help chat). Purani thread ki history padhna is gate se nahi rukta (sirf SEND band hai).
    if (!_ownerChat && to.role === 'worker' && to.isPrivate) return { ok: false, error: 'Is worker ne apni ID private kar di hai — message nahi bhej sakte.' };
    // DUAL ROLE: pabandi hamesha CURRENT MODE par — role par nahi.
    // Worker mode mein worker, Customer mode mein customer (chahe base role worker hi kyun na ho).
    const _meEff = curMode(me);
    // MODE-SEPARATION (6 Dec 2026): contact ke liye recipient ki ROLE dekho, live mode nahi —
    // customer-mode worker ko bhi customer message kar sakta hai (worker side reachable rehti hai).
    // NOTIF-MODESWITCH (10 Dec 2026): _toEff SIRF GATES ke liye hai — thread/push ka role
    // is se NAHI banta. Pehle _toEff hi toRole banta tha, is liye customer-mode worker ko
    // bheja gaya message 'worker' thread mein file hota tha: Customer mode mein na dikhta,
    // na unread mein aata, aur push mein role:'worker' jata tha — tap par bhi ghalat mode
    // khulta tha. Ab thread/push ke liye alag _toMode = recipient ka LIVE mode (curMode(to)),
    // aur gates wahi _toEff dekhte hain (worker-in-Customer-mode ko worker message kar sake,
    // warna customer→customer gate use rok deta).
    const _toEff = (!_ownerChat && to.role === 'worker') ? 'worker' : curMode(to);
    const _toMode = curMode(to); // THREAD/PUSH ROLE: recipient ka live mode — gates is ko nahi dekhte
    // Customer kabhi doosre customer se rabta nahi kar sakta — sirf worker se.
    if (_meEff === 'customer' && _toEff === 'customer' && !_ownerChat) return { ok: false, error: 'Customer sirf worker se rabta kar sakta hai.' };
    // Worker kabhi doosre worker se rabta nahi kar sakta — sirf customer se.
    if (!_ownerChat && _meEff === 'worker' && _toEff === 'worker') return { ok: false, error: 'Worker doosre worker se rabta nahi kar sakta.' };
    // Customer tab tak message nahi kar sakta jab tak uski verification mukammal na ho
    // (poora naam + mobile + mukammal pata + Email OTP). Customer mode mein pata =
    // cust address (ya worker wala main address).
    if (!_ownerChat && _meEff === 'customer' && (!me.otpVerified || !me.fullName || !me.mobile || !custAddrComplete(me))) { const _ge = 'Pehle apni verification mukammal karein — naam, mobile, mukammal pata aur Email OTP — phir message kar sakein ge.'; if (!me.otpVerified) return { ok: false, code: 'customer-otp-needed', error: _ge }; if (!me.fullName) return { ok: false, code: 'customer-name-needed', error: _ge }; if (!me.mobile) return { ok: false, code: 'customer-mobile-needed', error: _ge }; const _a = custAddrOf(me), _miss = ['province', 'city', 'mohalla', 'mohallaStreet'].filter(function (k) { return !_a[k]; }); return { ok: false, code: 'customer-address-needed', missing: _miss, error: _ge }; }
    // Worker tab tak message nahi kar sakta jab tak uski ID verification (Owner approval + blue tick) mukammal na ho.
    if (!_ownerChat && _meEff === 'worker' && me.verified !== 1) return { ok: false, error: 'Pehle apni ID verification mukammal karein — CNIC aur face photo — phir message kar sakein ge.' };
    if (_toEff === 'worker' && to.verified !== 1 && _meEff === 'customer') return { ok: false, error: 'Sirf verified worker se rabta ho sakta hai.' };
    if (b.kind === 'video' && (b.duration || 0) > 60) return { ok: false, error: 'Video 1 minute se zyada nahi.' };
    if (b.kind === 'photo' && (b.size || 0) > 50 * 1024 * 1024) return { ok: false, error: 'Photo 50 MB se zyada nahi.' };
    if (b.kind === 'video' && (b.size || 0) > 80 * 1024 * 1024) return { ok: false, error: 'Video 80 MB se zyada nahi.' };
    // LOCATION (9 Dec 2026, design 14): server-side validation — galat / out-of-range
    // coordinates kabhi save nahi hote; live location ki duration 15 min – 8 h.
    if (b.kind === 'location' || b.kind === 'livelocation') { const _lp = String(b.text || '').match(/q=(-?[0-9.]+),(-?[0-9.]+)/); const _la = _lp ? +_lp[1] : NaN, _lo = _lp ? +_lp[2] : NaN; if (!_lp || !isFinite(_la) || !isFinite(_lo) || Math.abs(_la) > 90 || Math.abs(_lo) > 180) return { ok: false, error: 'Location ghalat hai — dobara bhejein.' }; }
    if (b.kind === 'livelocation') { const _lu = +b.liveUntil || 0; if (!_lu || _lu <= now() || _lu < now() + 15 * 60 * 1000 || _lu > now() + 8 * 3600 * 1000) return { ok: false, error: 'Live location ki duration 15 minute se 8 ghante tak honi chahiye.' }; const _lla = +b.lat, _llo = +b.lng; if (!isFinite(_lla) || !isFinite(_llo) || Math.abs(_lla) > 90 || Math.abs(_llo) > 180) return { ok: false, error: 'Location ghalat hai — dobara bhejein.' }; }
    // Offline queue dedupe: agar yehi clientMsgId pehle se bheja ja chuka hai to dobara save na karein (reconnect par duplicate na aaye).
    if (b.clientMsgId) { const dup = db.messages.find(x => x.fromId === me.id && x.clientMsgId === b.clientMsgId); if (dup) return { ok: true, message: dup, dup: true }; }
    const m = { id: uid(), clientMsgId: b.clientMsgId || '', reactions: [], fromId: me.id, toId: to.id, kind: b.kind || 'text', text: b.text || '', media: b.media || '', duration: Math.max(0, +b.duration || 0), peaks: Array.isArray(b.peaks) ? b.peaks.slice(0, 40).map(x => Math.max(0, Math.min(1, +x || 0))) : null, read: 0, listened: 0, status: 'sent', createdAt: now() };
    if (b.kind === 'livelocation') { m.liveUntil = +b.liveUntil; m.liveLat = +b.lat; m.liveLng = +b.lng; m.liveUpdatedAt = now(); }
    m.fromRole = _meEff; m.toRole = _toEff; // GATE TAG: send gates ke liye (base-role value) — thread/push is ko nahi dekhte
    m.toMode = _toMode; // THREAD/PUSH ROLE: recipient ka live mode bhejte waqt ka (msgRoleFor + push role)
    // HELP CENTRE FLAG (4 Dec 2026): sirf help chat se bheje gaye messages par lagta hai
    // (client sendHelpMsg/sendHelpMedia/help:1, ya Owner ka help-chat jawaab). Flag sirf
    // tab store hota hai jab Owner is baat-cheet ka ek taraf ho — warna koi bhi message
    // ko Inbox se chhupa sakta tha.
    if (b.help && (isOwnerAccount(to) || isOwnerAccount(me))) m.help = 1;
    // OWNER CHAT FLAG (4 Dec 2026): sirf panel chat (ownerChat) se bheje gaye
    // messages par lagta hai (client sendMsg, ownerChatMode && !ownerHelpMode).
    // Help chat ke jawaab par nahi — wo help:1 rehta hai. Flag sirf tab store
    // hota hai jab Owner is baat-cheet ka ek taraf ho — warna koi bhi message
    // ko Inbox se chhupa sakta tha.
    if (b.owner && (isOwnerAccount(to) || isOwnerAccount(me))) m.owner = 1;
    db.messages.push(m);
    // HELP READ BADGE (12 Dec 2026, user report): Help thread mein jawaab dena =
    // saamne wale ke help messages dekh liye — WhatsApp ki tarah unread saaf.
    // Owner reply par bande ki help messages Owner ke liye read; user reply par
    // Owner ke jawaab user ke liye read (Profile badge). Normal chat untouched.
    if (m.help) { let _hr=false; db.messages.forEach(x => { if (x.help && x.fromId === to.id && x.toId === me.id && (!x.read || x.status !== 'read')) { x.read = 1; x.status = 'read'; _hr = true; } }); if (_hr) saveDb(); }
    saveDb();
    // HELP CENTRE (4 Dec 2026): pehli HELP message par Owner ke liye report row banao —
    // pehle ye sirf client karta tha (helpFirstMsgReport), is liye offline bheji gayi pehli
    // message ki report kabhi nahi banti thi aur thread Owner panel ki Help Centre list mein
    // kabhi nahi aata tha. Server yahan ek dafa banata hai (sender ke liye sirf ek).
    // FIX 4 Dec 2026 (routing bug): pehle report sirf tab banti thi jab sender aur Owner ke
    // beech KOI purani message na ho (_prior check) — Fawad ki "Hi" history ki wajah se uski
    // help message par report kabhi nahi bani aur panel (0) dikhata raha. Ab report HELP FLAG
    // par banti hai (b.help), purani history se koi farq nahi. HELP ALAG BOX (12 Dec 2026): purani real
    // chat ko help mark NAHI kiya jata — wo normal chat mein hi rehti hai. Normal
    // (non-help) messages Owner ko report NAHI banate — warna Owner se worker-chat karne
    // wala har banda Help Centre list mein aa jata.
    if (b.help && isOwnerAccount(to) && !(db.reports || []).some(r => r.by === me.id && !(r.person || '').trim() && !r.targetId)) {
      if (!db.reports) db.reports = [];
      db.reports.push({ id: uid(), by: me.id, byName: me.fullName, byEmail: me.email || '', byMobile: me.mobile || '', person: '', targetId: '', targetName: '', text: String(m.text || ''), createdAt: now() }); saveDb();
    }
    // DOUBLE TICK (3 Dec 2026): notification (FCM ya web push) deliver hote hi message 'delivered' —
    // warna band app wale bande ko notification milne par bhi sender ko single tick dikhta tha
    // (pehle push ka result phenk diya jata tha; 'delivered' sirf /api/unread par banta tha,
    // jo band app kabhi call nahi karti). FCM/web-push ki kamyabi ka matlab hai Google /
    // push-service ne qubool kiya — screen par pahunchne ki 100% guarantee nahi, wo sirf
    // APK side ki receipt (onMessageReceived se report) se mile gi. 'read' ko kabhi wapas
    // 'delivered' na karein (guard: sirf 'sent' badle).
    // REGRESSION FIX (3 Dec 2026, 15:29 PKT): FCM 200 offline device ke liye bhi aata hai —
    // Google token ke liye qubool karke queue kar leta hai — is liye push ki kamyabi
    // par 'delivered' SIRF tab jab banda usi waqt Online ho (lastSeen 45s window).
    // Offline ho to message 'sent' hi rahe (single grey); banda online aakar poll
    // kare to /api/unread use 'delivered' bana de ga.
    // ONLINE + NOTIFICATION AUTO-SWITCH (7 Dec 2026): push HAMESHA — chahe recipient abhi doosre mode mein ho (6 Dec rule khatam: pehle push sirf same-mode par tha). Notification upar aayega; tap par APK us mode mein switch karke chat khole ga (role payload mein jata hai). HELP message par purana gate rehta hai — Help Centre mein mode switch nahi hota.
    // HELP CENTRE (9 Dec 2026, user order): Owner ke help JAWAAB par KOI push nahi (na FCM, na web push) — user ko Help Center ka notification nahi aana chahiye, wo Help Center khud kholega aur jawaab wahan dekhega. Push ka 'delivered' mark bhi nahi — help thread mein ticks dikhte hi nahi. User ki help SHIKAYAT (user -> Owner) par push pehle jaisa rehta hai (Owner ko pata chale shikayat aayi).
    if (!m.help) sendPushToProfile(to.id, { title: 'Rozgar Pakistan', body: pushBodyForMessage(me, m), tag: 'chat-' + me.id, url: '/', type: 'message', peerId: me.id, peerName: me.fullName || '', fcmBody: fcmBodyForMessage(me, m), role: m.toMode || m.toRole, msgId: m.id }).then(r => { if (r && r.delivered && m.status === 'sent' && isOnlineProfile(to)) { m.status = 'delivered'; saveDb(); } }).catch(() => {});
    else if (!isOwnerAccount(me)) sendPushToProfile(to.id, { title: '🎧 Help Centre — Rozgar Pakistan', body: pushBodyForMessage(me, m), tag: 'help-' + me.id, url: '/?app=owner&ownerv=2', type: 'help', peerId: me.id, peerName: me.fullName || '', fcmBody: pushBodyForMessage(me, m), role: m.toMode || m.toRole, msgId: m.id }).then(r => { if (r && r.delivered && m.status === 'sent' && isOnlineProfile(to)) { m.status = 'delivered'; saveDb(); } }).catch(() => {});
    return { ok: true, message: m };
  },
  /* Reactions: ek user ek message par ek hi reaction — dobara wohi emoji = remove, doosra = replace. */
  'POST /api/react': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const m = db.messages.find(x => x.id === b.msgId); if (!m) return { ok: false, error: 'Message nahi mila.' };
    if (m.fromId !== me.id && m.toId !== me.id) return { ok: false, error: 'Aap is message par react nahi kar sakte.' };
    // Sirf ye 6 emojis allowed hain, user ke final order mein: 👍🏻 ❤️ 😂 😮 🥲 😡
    const REACT_OK = ['👍🏻', '❤️', '😂', '😮', '🥲', '😡'];
    if (b.emoji && !REACT_OK.includes(b.emoji)) return { ok: false, error: 'Sirf ye 6 reactions allowed hain.' };
    if (!Array.isArray(m.reactions)) m.reactions = [];
    // Toggle: wohi emoji dobara = hat jata hai (client null bhejta hai ya wohi emoji — dono par remove).
    const _cur = m.reactions.find(r => r.userId === me.id);
    m.reactions = m.reactions.filter(r => r.userId !== me.id);
    if (b.emoji && (!_cur || _cur.emoji !== b.emoji)) m.reactions.push({ userId: me.id, emoji: String(b.emoji).slice(0, 4) });
    saveDb();
    return { ok: true, reactions: m.reactions };
  },
  /* Voice-listened: receiver ne voice poori sun li — sender ko blue dikhe. Sirf recipient report kar sakta hai (sender apni voice par nahi). */
  'POST /api/voicelistened': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const m = db.messages.find(x => x.id === b.msgId); if (!m) return { ok: false, error: 'Message nahi mila.' };
    if (m.toId !== me.id) return { ok: false, error: 'Sirf sunne wala report kar sakta hai.' };
    if (m.kind !== 'voice') return { ok: false, error: 'Sirf voice message.' };
    if (!m.listened) { m.listened = 1; m.listenedAt = now(); saveDb(); }
    return { ok: true, listened: 1 };
  },
  /* Typing / recording indicator: per (fromId -> toId), 5 second expiry. In-memory; save nahi karte. */
  /* LIVE LOCATION (9 Dec 2026, design 14): sender apni live location update karta hai —
     sirf tab jab abhi live hai (liveUntil se pehle). Server hi expiry enforce karta hai:
     expiry ke baad update refuse (expired:true). Sirf sender. */
  'POST /api/updatelivelocation': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const m = db.messages.find(x => x.id === b.msgId); if (!m) return { ok: false, error: 'Message nahi mila.' };
    if (m.fromId !== me.id) return { ok: false, error: 'Sirf bhejne wala update kar sakta hai.' };
    if (m.kind !== 'livelocation') return { ok: false, error: 'Ye live location nahi hai.' };
    if (!m.liveUntil || now() >= m.liveUntil) { if (!m.liveExpired) { m.liveExpired = 1; saveDb(); } return { ok: false, expired: true, error: 'Live location khatam ho gayi.' }; }
    const la = +b.lat, lo = +b.lng;
    if (!isFinite(la) || !isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) return { ok: false, error: 'Location ghalat hai.' };
    m.liveLat = la; m.liveLng = lo; m.liveUpdatedAt = now(); saveDb();
    return { ok: true, lat: la, lng: lo, liveUntil: m.liveUntil };
  },
  /* LIVE LOCATION STOP (9 Dec 2026): sender waqt se pehle band kar sakta hai. */
  'POST /api/stoplivelocation': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const m = db.messages.find(x => x.id === b.msgId); if (!m) return { ok: false, error: 'Message nahi mila.' };
    if (m.fromId !== me.id) return { ok: false, error: 'Sirf bhejne wala band kar sakta hai.' };
    if (m.kind !== 'livelocation') return { ok: false, error: 'Ye live location nahi hai.' };
    if (!m.liveExpired) { m.liveExpired = 1; m.liveUntil = Math.min(m.liveUntil || now(), now()); saveDb(); }
    return { ok: true, expired: true };
  },
  'POST /api/typing': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const to = profileById(b.toId); if (!to) return { ok: false, error: 'Woh banda nahi mila.' };
    if (!db.typing) db.typing = {};
    const key = me.id + '>' + to.id;
    if (b.state === 'idle') delete db.typing[key];
    else if (b.state === 'typing' || b.state === 'recording') db.typing[key] = { state: b.state, at: now() };
    else return { ok: false, error: 'Ghalat state.' };
    return { ok: true };
  },
  'GET /api/typing': (b, q) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    if (!db.typing) db.typing = {};
    const e = db.typing[(q.peerId || '') + '>' + me.id];
    if (!e || (now() - e.at) > 5000) return { ok: true, state: 'idle' };
    return { ok: true, state: e.state };
  },
  'GET /api/listinbox': (b, q) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const peerId = q.peerId;
    // ROLE GATE: role di ho to SIRF us role ke messages/calls — doosre role ki chat kabhi is
    // thread mein na dikhe (warna inbox se chhupa message chat kholte hi dikh jaye ga).
    const _role = (q.role === 'worker' || q.role === 'customer') ? q.role : '';
    // HELP CENTRE ALAG BOX (12 Dec 2026, user order): filter DONO taraf sakht hai —
    // help view (?help=1) mein SIRF help-flagged messages, real-ID chat aur calls
    // kabhi nahi; normal view mein help messages kabhi nahi (kisi bhi viewer ke liye).
    // Read-marking filtered list par hoti hai, is liye ek box kholne se doosre ka
    // NEW badge clear nahi hota.
    // OWNER CHAT (4 Dec 2026): Owner ke normal view mein owner-thread wale peer
    // ki KOI message nahi — na flagged, na uska unflagged jawaab. Warna normal
    // view mein sirf jawaab dikhta (Owner ka "H" nahi) aur NEW badge ghalat clear
    // ho jata. Thread sirf panel view (?owner=1) ya Help Centre (?help=1) mein.
    const _ownerPeers = new Set(); if (isOwnerAccount(me)) { db.messages.forEach(m => { if (m.owner && (m.fromId === me.id || m.toId === me.id)) _ownerPeers.add(m.fromId === me.id ? m.toId : m.fromId); }); }
    // HELP READ BADGE (12 Dec 2026, user report): help view par role gate NAHI —
    // Help box alag hai, mode/role se farq nahi padta. Pehle chatRole (ownerRole
    // se aaya toRole) msgRoleFor (toMode) se na mile to help messages filter se
    // bahar reh jate thay: thread khulne par read mark nahi hota tha aur red
    // unread badge reply ke baad bhi khada rehta tha. Normal view pehle jaisa.
    let msgs = db.messages.filter(m => ((m.fromId === me.id && m.toId === peerId) || (m.fromId === peerId && m.toId === me.id)) && (!_role || q.help || msgRoleFor(m, me.id) === _role) && (q.help ? !!m.help : !m.help) && !(isOwnerAccount(me) && m.owner && !q.owner && !q.help) && !(isOwnerAccount(me) && _ownerPeers.has(peerId) && !q.owner && !q.help));
    let _chg = false; msgs.forEach(m => { if (m.toId === me.id && (!m.read || m.status !== 'read')) { m.read = 1; m.status = 'read'; _chg = true; } }); if (_chg) saveDb();
    const calls = q.help ? [] : db.calls.filter(c => ((c.callerId === me.id && c.calleeId === peerId) || (c.callerId === peerId && c.calleeId === me.id)) && (!_role || callRoleFor(c, me.id) === _role)).map(c => ({ id: 'call-' + c.id, fromId: c.callerId, toId: c.calleeId, kind: 'call', text: c.state === 'missed' ? 'Missed voice call' : 'Voice call', duration: c.durationMin || 0, state: c.state, createdAt: c.createdAt }));
    return { ok: true, messages: msgs.concat(calls).sort((a, c2) => a.createdAt - c2.createdAt) };
  },
  'GET /api/unread': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    // 'delivered' sirf tab jab banda Online ho (lastSeen 45s window) — band/background
    // app ka poll bina heartbeat ke header ke Offline se nahi milna chahiye, warna
    // sender ko Offline header ke saath double tick dikhta hai. App khulte hi
    // touchpresence foran lastSeen taza karta hai, to agla poll 'delivered' bana de ga.
    // ROLE GATE: 'delivered' + unread + badge + banner — sab SIRF current mode ke messages ke liye.
    // ONLINE + NOTIFICATION AUTO-SWITCH (7 Dec 2026): doosre role ka message total/badge mein kabhi nahi — sirf otherModeLatest mein banner ke liye jata hai. Inbox sakhti se mode-separated rehta hai.
    const _myMode = curMode(me);
    let _dv = false; if (isOnlineProfile(me)) { db.messages.forEach(m => { if (m.toId === me.id && m.status === 'sent' && msgRoleFor(m, me.id) === _myMode) { m.status = 'delivered'; _dv = true; } }); } if (_dv) saveDb();
    // OWNER CHAT (4 Dec 2026): Owner ke owner-thread wale peers — unki koi bhi
    // message (owner-flagged ya unflagged jawaab) Owner ke unread mein nahi.
    const _ownerPeers = new Set(); if (isOwnerAccount(me)) { db.messages.forEach(m => { if (m.owner && (m.fromId === me.id || m.toId === me.id)) _ownerPeers.add(m.fromId === me.id ? m.toId : m.fromId); }); }
    const un = db.messages.filter(m => m.toId === me.id && !m.read && msgRoleFor(m, me.id) === _myMode && !m.help && !(isOwnerAccount(me) && _ownerPeers.has(m.fromId))); // HELP ALAG BOX (12 Dec 2026): help messages KISI ke Inbox badge/banner/latest mein nahi — user ko sirf Profile Help Center badge (helpUnread), Owner ko sirf panel Help Centre box; OWNER CHAT: panel-chat peers ki messages sirf panel Chats list mein
    const byPeer = {}; un.forEach(m => { const _k = m.fromId + ':' + msgRoleFor(m, me.id); byPeer[_k] = (byPeer[_k] || 0) + 1; });
    const latest = un.length ? un[un.length - 1] : null;
    const lp = latest ? profileById(latest.fromId) : null;
    // Doosre mode ka sab se naya unread — SIRF banner ke liye (total/badge/inbox mein nahi).
    const unOther = db.messages.filter(m => m.toId === me.id && !m.read && msgRoleFor(m, me.id) !== _myMode && !m.help && !(isOwnerAccount(me) && _ownerPeers.has(m.fromId))); // HELP CENTRE (9 Dec 2026, user order): help message kabhi doosre-mode banner nahi banata — banner mein Owner ka naam + preview kabhi nahi aata; user Help Center khud kholega.
    const latestOther = unOther.length ? unOther[unOther.length - 1] : null;
    const lop = latestOther ? profileById(latestOther.fromId) : null;
    // HELP CENTRE UNREAD (9 Dec 2026, user order): Profile Help Center row par dot/count
    // ke liye — mere saare unread help messages (DONO roles, server-side gintee, kabhi
    // fake nahi). Help message mujhe sirf Owner bhej sakta hai (flag sirf tab lagta hai
    // jab Owner ek taraf ho), is liye fromId check ki zaroorat nahi.
    const helpUnread = db.messages.filter(m => m.toId === me.id && !m.read && m.help).length;
    return { ok: true, total: un.length, byPeer, helpUnread, latest: latest ? { peerId: latest.fromId, peerName: lp ? lp.fullName : '', kind: latest.kind, text: latest.text || '', createdAt: latest.createdAt, role: msgRoleFor(latest, me.id) } : null, otherModeLatest: latestOther ? { peerId: latestOther.fromId, peerName: lop ? lop.fullName : '', kind: latestOther.kind, text: latestOther.text || '', createdAt: latestOther.createdAt, role: msgRoleFor(latestOther, me.id) } : null };
  },
  'GET /api/inboxlist': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    // Thread key = peer + role (mere liye is thread ka role). Ek hi peer se dono roles ki
    // alag threads ho sakti hain (dual-role peer) — is liye peer se group nahi, peer+role se.
    // SIRF current mode ki threads wapas — doosre role ki thread yahan se kabhi nahi milti.
    const _myMode = curMode(me);
    // OWNER CHAT (4 Dec 2026): Owner ke owner-thread wale peers — poori thread
    // (kisi bhi role ki) normal Inbox se bahar; sirf panel Chats list mein.
    const _ownerPeers = new Set(); if (isOwnerAccount(me)) { db.messages.forEach(m => { if (m.owner && (m.fromId === me.id || m.toId === me.id)) _ownerPeers.add(m.fromId === me.id ? m.toId : m.fromId); }); }
    const threads = {};
    db.messages.forEach(m => { const other = m.fromId === me.id ? m.toId : (m.toId === me.id ? m.fromId : null); if (!other || other === me.id) return; if (_ownerPeers.has(other)) return; const r = msgRoleFor(m, me.id); if (r !== _myMode) return; if (m.help) return; /* HELP CENTRE (9 Dec 2026, user order): help message kabhi normal Inbox thread nahi banata — kisi bhi viewer ke liye nahi. Help reply sirf Help Centre thread mein dikhta hai, Inbox mein Owner ka naam kabhi nahi aata. */ const k = other + ':' + r; const _pm = m.fromId === other ? m.fromRole : (m.toMode || m.toRole); const _pmOk = (_pm === 'worker' || _pm === 'customer') ? _pm : null; if (!threads[k]) threads[k] = { peerId: other, role: r, last: m, peerMode: _pmOk }; else if (m.createdAt >= (threads[k].last.createdAt || 0)) { threads[k].last = m; if (_pmOk) threads[k].peerMode = _pmOk; } });
    // Call bhi inbox mein dikhe — jis se call hui, woh inbox mein aaye (us call ke role mein).
    db.calls.forEach(c => { const other = c.callerId === me.id ? c.calleeId : (c.calleeId === me.id ? c.callerId : null); if (!other || other === me.id) return; if (_ownerPeers.has(other)) return; const r = callRoleFor(c, me.id); if (r !== _myMode) return; const k = other + ':' + r; if (!threads[k]) { const _pm = c.callerId === other ? c.fromRole : c.toRole; threads[k] = { peerId: other, role: r, peerMode: (_pm === 'worker' || _pm === 'customer') ? _pm : null, last: { kind: 'call', state: c.state, duration: c.durationMin || 0, createdAt: c.createdAt } }; } });
    /* peerMode (4 Dec 2026): is thread mein peer kis mode se bol raha hai — client inbox row /
       chat header mein tick+trade isi se tay karta hai, peer profile ke current mode se nahi. */
    const chats = Object.values(threads).map(t => ({ peer: pubProfile(profileById(t.peerId)), role: t.role, last: t.last, peerMode: t.peerMode || null }));
    chats.sort((a, c2) => ((c2.last && c2.last.createdAt) || 0) - ((a.last && a.last.createdAt) || 0));
    return { ok: true, chats };
  },
  // ---------- call signalling (60 sec ringing, Accept par hi connect) ----------
  'POST /api/startcall': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' }; if (!CALLS_ENABLED) return { ok: false, error: 'Calls band hain — voice message ya text message karein.' }; const _s = blockSuspended(me); if (_s) return { ok: false, error: _s };
    const _to = profileById(b.toId); if (!_to) return { ok: false, error: 'Woh banda nahi mila.' };
    if (isOwnerAccount(me) || isOwnerAccount(_to)) return { ok: false, error: 'Owner panel se call nahi hoti.' };
    if (_to.deletedAt) return { ok: false, error: 'Ye account delete hai.' };
    if (b.toId === me.id) return { ok: false, error: 'Apne aap ko call nahi kar sakte.' };
    // DUAL ROLE: call ki pabandi bhi CURRENT MODE par.
    if (!isOwnerAccount(me) && curMode(me) === 'worker' && curMode(_to) === 'worker') return { ok: false, error: 'Worker doosre worker se rabta nahi kar sakta.' };
    // DOUBLE-CALL DEDUPE (10 Dec 2026): same caller -> same callee, still ringing and
    // created <60s ago — return the EXISTING call, no new db.calls record, no second push.
    // (Client also guards with a synchronous startingCall flag; this is the server backstop
    // for two rapid taps / two concurrent startCall executions.)
    const _dup = db.calls.find(x => x.callerId === me.id && x.calleeId === b.toId && x.state === 'ringing' && now() - x.createdAt < 60000);
    if (_dup) return { ok: true, call: _dup, deduped: true };
    const c = { id: uid(), callerId: me.id, calleeId: b.toId, state: 'ringing', createdAt: now(), fromRole: curMode(me), toRole: curMode(_to) };
    db.calls.push(c); saveDb();
    if (c.toRole === curMode(_to)) sendPushToProfile(b.toId, { title: '📞 Incoming call', body: (me.fullName || '') + ' aap ko call kar raha hai', tag: 'call-' + c.id, url: '/', type: 'call', peerId: me.id, peerName: me.fullName || '', role: c.toRole, callId: c.id }).catch(() => {});
    return { ok: true, call: c };
  },
  'GET /api/getincomingcall': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' }; if (!CALLS_ENABLED) return { ok: true, call: null };
    const c = db.calls.filter(x => x.calleeId === me.id && x.state === 'ringing' && now() - x.createdAt < 60000 && callRoleFor(x, me.id) === curMode(me)).pop();
    return { ok: true, call: c ? { ...c, caller: pubProfile(profileById(c.callerId)) } : null };
  },
  'GET /api/pollcall': (b, q) => {
    const c = db.calls.find(x => x.id === q.callId); if (!c) return { ok: true, state: 'none' };
    if (c.state === 'ringing' && now() - c.createdAt > 60000) { c.state = 'noanswer'; saveDb(); }
    return { ok: true, state: c.state };
  },
  'POST /api/answercall': (b) => {
    const me = auth(null, b); if (!CALLS_ENABLED) return { ok: false, error: 'Calls band hain.' }; const c = db.calls.find(x => x.id === b.callId && x.calleeId === (me && me.id));
    if (!c || c.state !== 'ringing') return { ok: false, error: 'Call ab ringing nahi hai.' };
    c.state = b.accept ? 'accepted' : 'declined'; if (!b.accept) c.state = 'missed'; c.answeredAt = now(); saveDb(); return { ok: true, state: c.state };
  },
  'POST /api/endcallsignal': (b) => {
    const c = db.calls.find(x => x.id === b.callId); if (!c) return { ok: false, error: 'Call nahi mili.' };
    if (c.state === 'accepted' && c.answeredAt) c.durationMin = Math.max(1, Math.round((now() - c.answeredAt) / 60000));
    if (c.state === 'ringing') c.state = 'missed';
    else c.state = 'ended'; c.signals = []; saveDb(); return { ok: true, state: c.state, durationMin: c.durationMin || 0 };
  },
  // ---------- WebRTC voice signalling (SDP offer/answer + ICE, STUN-only, no TURN) ----------
  // Caller bhejta hai offer, callee bhejta hai answer, dono bhejte hain ICE candidates.
  // Signal sirf usi call ke caller/callee dekh sakte hain — koi teesra nahi.
  'POST /api/callsignal': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' }; if (!CALLS_ENABLED) return { ok: false, error: 'Calls band hain.' };
    const c = db.calls.find(x => x.id === b.callId); if (!c) return { ok: false, error: 'Call nahi mili.' };
    if (c.callerId !== me.id && c.calleeId !== me.id) return { ok: false, error: 'Ye call aapki nahi hai.' };
    if (c.state === 'ended' || c.state === 'missed' || c.state === 'noanswer' || c.state === 'declined') return { ok: false, error: 'Call khatam ho gayi.' };
    const type = String(b.type || '');
    if (type !== 'offer' && type !== 'answer' && type !== 'ice' && type !== 'micfail') return { ok: false, error: 'Ghalat signal.' };
    if (!Array.isArray(c.signals)) c.signals = [];
    const data = String(b.data == null ? '' : b.data).slice(0, 8000);
    c.signals.push({ idx: (c.signals.length ? c.signals[c.signals.length - 1].idx + 1 : 0), from: me.id, type, data, at: now() });
    if (c.signals.length > 100) c.signals.splice(0, c.signals.length - 100);
    saveDb(); return { ok: true };
  },
  'GET /api/callsignal': (b, q) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const c = db.calls.find(x => x.id === q.callId); if (!c) return { ok: true, signals: [] };
    if (c.callerId !== me.id && c.calleeId !== me.id) return { ok: false, error: 'Ye call aapki nahi hai.' };
    return { ok: true, signals: (c.signals || []).filter(s => s.from !== me.id) };
  },
  'POST /api/logcall': (b) => ({ ok: true }),
  // ---------- presence ----------
  'POST /api/touchpresence': (b) => { const me = auth(null, b); if (!me) return { ok: false }; me.lastSeen = now(); saveDb(); return { ok: true }; },
  'POST /api/gooffline': (b) => { const me = auth(null, b); if (!me) return { ok: false }; me.lastSeen = 0; saveDb(); return { ok: true }; },
  'GET /api/getpresence': (b, q) => {
    const ids = String(q.ids || '').split(',').filter(Boolean);
    return { ok: true, presence: ids.map(id => { const p = profileById(id); return { id, online: isOnlineProfile(p) }; }) };
  },
  // ---------- friends / reviews / jobs ----------
  'POST /api/sendfriendrequest': (b) => { const me = auth(null, b); if (!me) return { ok: false }; const _s = blockSuspended(me); if (_s) return { ok: false, error: _s }; if (db.friends.find(f => (f.a === me.id && f.b === b.toId) || (f.a === b.toId && f.b === me.id))) return { ok: true, note: 'Pehle se hai.' }; db.friends.push({ id: uid(), a: me.id, b: b.toId, state: 'pending', createdAt: now() }); saveDb(); return { ok: true }; },
  'POST /api/respondfriendrequest': (b) => { const me = auth(null, b); const f = db.friends.find(x => x.id === b.id && x.b === me.id); if (!f) return { ok: false }; f.state = b.accept ? 'accepted' : 'rejected'; saveDb(); return { ok: true }; },
  'GET /api/listfriends': (b) => { const me = auth(null, b); if (!me) return { ok: false }; const mine = db.friends.filter(f => f.a === me.id || f.b === me.id); return { ok: true, friends: mine.map(f => ({ ...f, other: pubProfile(db.profiles.find(p => p.id === (f.a === me.id ? f.b : f.a))) })) }; },
  'POST /api/addreview': (b) => { const me = auth(null, b); if (!me) return { ok: false }; const _s = blockSuspended(me); if (_s) return { ok: false, error: _s }; if (me.id === b.workerId) return { ok: false, error: 'Khud ko review nahi.' }; const _w = db.profiles.find(p => p.id === b.workerId); if (_w && _w.deletedAt) return { ok: false, error: 'Ye account delete hai.' }; db.reviews = db.reviews.filter(r => !(r.by === me.id && r.workerId === b.workerId)); db.reviews.push({ id: uid(), by: me.id, byName: me.fullName, workerId: b.workerId, workerName: _w ? _w.fullName : '', stars: Math.max(1, Math.min(5, +b.stars || 5)), seenByOwner: Math.max(1, Math.min(5, +b.stars || 5)) <= 2 ? 0 : 1, text: b.text || '', createdAt: now() }); saveDb(); return { ok: true }; },
  'GET /api/listreviews': (b, q) => { const list = db.reviews.filter(r => r.workerId === q.workerId).map(r => ({ ...r, byName: r.byName || (db.profiles.find(p => p.id === r.by) || {}).fullName || '', workerName: r.workerName || (db.profiles.find(p => p.id === r.workerId) || {}).fullName || '' })); return { ok: true, reviews: list, avg: list.length ? (list.reduce((s, r) => s + r.stars, 0) / list.length).toFixed(1) : null }; },
  // ---------- work posts (Facebook-style: photo + optional text, Like + Comments only, NO Share) ----------
  'POST /api/createpost': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const _s = blockSuspended(me); if (_s) return { ok: false, error: _s };
    if (me.role !== 'worker') return { ok: false, error: 'Sirf worker apna kaam post kar sakta hai.' };
    const photo = String(b.photo || '').trim();
    if (!photo) return { ok: false, error: 'Photo zaroori hai.' };
    if (!photo.startsWith('/media/') && !photo.startsWith('data:image/')) return { ok: false, error: 'Photo upload karein.' };
    const caption = String(b.caption || '').slice(0, 500);
    if (!Array.isArray(db.posts)) db.posts = [];
    const p = { id: uid(), userId: me.id, authorName: me.fullName, authorPhoto: me.facePhoto || '', photo, caption, privacy: 'public', likes: [], comments: [], createdAt: now() };
    db.posts.push(p); saveDb();
    return { ok: true, post: pubPost(p, me) };
  },
  'GET /api/listposts': (b, q) => {
    const me = auth(null, b);
    // Private posts are visible ONLY to their own owner; everyone else sees Public posts only.
    // Old posts without a privacy field count as Public.
    const list = (db.posts || []).filter(p => p.userId === q.userId && !isDeletedId(p.userId) && (p.privacy !== 'private' || (me && me.id === p.userId))).sort((a, c) => c.createdAt - a.createdAt);
    return { ok: true, posts: list.map(p => pubPost(p, me)) };
  },
  'POST /api/editpost': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const p = (db.posts || []).find(x => x.id === b.postId); if (!p) return { ok: false, error: 'Post nahi mili.' };
    if (p.userId !== me.id) return { ok: false, error: 'Sirf apni post edit kar sakte hain.' };
    if (typeof b.caption === 'string') p.caption = String(b.caption).slice(0, 500);
    if (b.photo) { const ph = String(b.photo).trim(); if (ph.startsWith('/media/') || ph.startsWith('data:image/')) p.photo = ph; }
    saveDb();
    return { ok: true, post: pubPost(p, me) };
  },
  'POST /api/setpostprivacy': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const p = (db.posts || []).find(x => x.id === b.postId); if (!p) return { ok: false, error: 'Post nahi mili.' };
    if (p.userId !== me.id) return { ok: false, error: 'Sirf apni post ki privacy badal sakte hain.' };
    if (b.privacy !== 'public' && b.privacy !== 'private') return { ok: false, error: 'Privacy Public ya Private honi chahiye.' };
    p.privacy = b.privacy; saveDb();
    return { ok: true, post: pubPost(p, me) };
  },
  'POST /api/deletepost': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const p = (db.posts || []).find(x => x.id === b.postId); if (!p) return { ok: false, error: 'Post nahi mili.' };
    if (p.userId !== me.id) return { ok: false, error: 'Sirf apni post delete kar sakte hain.' };
    db.posts = (db.posts || []).filter(x => x.id !== b.postId); saveDb();
    return { ok: true };
  },
  'POST /api/likepost': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const p = (db.posts || []).find(x => x.id === b.postId); if (!p) return { ok: false, error: 'Post nahi mili.' };
    if (p.privacy === 'private' && p.userId !== me.id) return { ok: false, error: 'Post nahi mili.' };
    if (!Array.isArray(p.likes)) p.likes = [];
    const i = p.likes.indexOf(me.id);
    if (i >= 0) p.likes.splice(i, 1); else p.likes.push(me.id);
    saveDb();
    return { ok: true, liked: i < 0, count: p.likes.length };
  },
  'POST /api/addcomment': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const _s = blockSuspended(me); if (_s) return { ok: false, error: _s };
    const p = (db.posts || []).find(x => x.id === b.postId); if (!p) return { ok: false, error: 'Post nahi mili.' };
    if (p.privacy === 'private' && p.userId !== me.id) return { ok: false, error: 'Post nahi mili.' };
    const text = String(b.text || '').trim().slice(0, 500);
    if (!text) return { ok: false, error: 'Comment likhein.' };
    if (!Array.isArray(p.comments)) p.comments = [];
    const c = { id: uid(), userId: me.id, authorName: me.fullName, authorPhoto: me.facePhoto || '', text, createdAt: now() };
    p.comments.push(c); saveDb();
    return { ok: true, comment: c };
  },
  'GET /api/listcomments': (b, q) => {
    const me = auth(null, b);
    const p = (db.posts || []).find(x => x.id === q.postId); if (!p) return { ok: true, comments: [] };
    if (p.privacy === 'private' && (!me || p.userId !== me.id)) return { ok: true, comments: [] };
    return { ok: true, comments: (p.comments || []).slice().sort((a, c) => a.createdAt - c.createdAt) };
  },
  'POST /api/createjob': (b) => { const me = auth(null, b); if (!me) return { ok: false }; const _s = blockSuspended(me); if (_s) return { ok: false, error: _s }; const j = { id: uid(), by: me.id, trade: b.trade || '', city: b.city || '', desc: b.desc || '', status: 'open', createdAt: now() }; db.jobs.push(j); saveDb(); return { ok: true, job: j }; },
  'GET /api/listjobs': (b, q) => ({ ok: true, jobs: db.jobs.filter(j => !isDeletedId(j.by) && (!q.trade || j.trade === q.trade) && (!q.city || j.city === q.city)) }),
  'GET /api/gethomestats': () => { const live = db.profiles.filter(p => !p.deletedAt); return { ok: true, users: live.length, workers: live.filter(p => p.role === 'worker').length, openJobs: db.jobs.filter(j => j.status === 'open' && !isDeletedId(j.by)).length }; },
  'GET /api/version': () => { try { return { ok: true, v: String(fs.statSync(path.join(__dirname, 'public', 'index.html')).mtimeMs) }; } catch (e) { return { ok: true, v: '1' }; } },
  // TURN iceServers: pehle Metered REST API, phir static credential, phir STUN-only.
  // Source sirf 'rest' / 'static' / 'stun' batata hai — koi key/credential kabhi
  // log ya response mein nahi aata (iceServers mein TURN username+credential
  // browser ke liye zaroori hai — Metered ki docs ke mutabiq).
  'GET /api/turnservers': async () => {
    if (turnCache.iceServers && Date.now() - turnCache.at < TURN_CACHE_MS)
      return { ok: true, iceServers: turnCache.iceServers, source: turnCache.source };
    const app = String(process.env.METERED_TURN_APP || '').trim();
    const key = String(process.env.METERED_TURN_API_KEY || '').trim();
    let ice = null, source = 'stun';
    if (app && key) { ice = await turnFetchRest(app, key); if (ice) source = 'rest'; }
    if (!ice && key) { ice = turnParseStatic(key); if (ice) source = 'static'; }
    if (!ice) { ice = TURN_STUN_ONLY; source = 'stun'; }
    turnCache = { at: Date.now(), iceServers: ice, source };
    return { ok: true, iceServers: ice, source };
  },
  // ---------- media upload (photo / video / voice files land on the server) ----------
  'POST /api/uploadmedia': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const data = String(b.data || '');
    if (!data.startsWith('data:')) return { ok: false, error: 'File data nahi mili.' };
    const m = data.match(/^data:([^,]+);base64,(.+)$/);
    if (!m) return { ok: false, error: 'File data ghalat hai.' };
    const buf = Buffer.from(m[2], 'base64');
    const kind = b.kind || 'photo';
    // Limits (user-confirmed 2 Dec 2026): photo max 50 MB, video max 80 MB + 1 minute duration (duration sendinboxmessage par check hoti hai). Voice par koi size limit nahi.
    if (kind === 'photo' && buf.length > 50 * 1024 * 1024) return { ok: false, error: 'Photo 50 MB se zyada nahi.' };
    if (kind === 'video' && buf.length > 80 * 1024 * 1024) return { ok: false, error: 'Video 80 MB se zyada nahi.' };
    const mime = (m[1].split(';')[0] || '');
    const ext = (mime.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'bin';
    const name = uid() + '.' + ext;
    const dir = path.join(DATA_DIR, 'media');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), buf);
    return { ok: true, url: '/media/' + name };
  },
  // ---------- name change goes to Owner for approval, never applies directly ----------
  'POST /api/requestnamechange': (b) => {
    // Naam NON-changeable hai — CNIC wala naam fixed hai, is liye koi name-change request nahi banti.
    return { ok: false, error: 'Naam change nahi ho sakta — CNIC wala naam fixed hai.' };
  },
  // ---------- Help Centre report (Rozgar Pakistan) ----------
  'POST /api/report': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    if (!db.reports) db.reports = [];
    const _person = String(b.person || '').trim();
    const _tgt = b.targetId ? (db.profiles.find(p => p.id === b.targetId) || null) : (_person ? db.profiles.find(p => p.fullName.toLowerCase() === _person.toLowerCase() || p.email.toLowerCase() === _person.toLowerCase() || (p.mobile && normPhone(p.mobile) === normPhone(_person))) : null);
    // HELP CENTRE DEDUPE (4 Dec 2026): ek sender ki help report sirf ek — server bhi pehli
    // help message par report banata hai (upar sendinboxmessage), is liye client ki dobara
    // post yahan ruk jati hai. Normal reports (person/target wali) par koi asar nahi.
    // HELP ALAG BOX (12 Dec 2026): help chat dobara kholne par client thread register
    // karta hai, lekin purani real chat ko help mark NAHI kiya jata — Help Centre
    // sirf help-flagged messages ka alag box hai.
    if (!_person && !_tgt && (db.reports || []).some(r => r.by === me.id && !(r.person || '').trim() && !r.targetId)) { return { ok: true }; }
    db.reports.push({ id: uid(), by: me.id, byName: me.fullName, byEmail: me.email || '', byMobile: me.mobile || '', person: _person, targetId: _tgt ? _tgt.id : '', targetName: _tgt ? _tgt.fullName : '', text: String(b.text || ''), createdAt: now() });
    saveDb(); return { ok: true };
  },
  // HELP CENTRE (4 Dec 2026): read-only, no PIN — lets the user-side app learn the Owner's profile id so a help chat (text + photo) can be sent through the existing chat stack. Exposes nothing sensitive: the Owner's name is already public in worker lists and the id is opaque.
  'GET /api/ownerid': () => ({ ok:true, ownerId: OWNER_SYSTEM_ID, ownerName: 'Rozgar Pakistan Owner' }),
  // ---------- owner (PIN: env OWNER_PIN, or the in-app PIN stored hashed in db.settings) ----------
  'GET /api/ownerstatus': () => ({ ok: true, pinSet: ownerPinSet() }),
  'POST /api/ownerpinlogin': (b) => {
    // Owner app v2 (?app=owner&ownerv=2): NO login screen — the Owner PIN is the credential.
    // A correct PIN mints a normal session token for the Owner account (rozgerpakistan@gmail.com)
    // so the Owner can chat from the panel; without a token /api/sendinboxmessage refuses with
    // 'Login karein.'. Same privilege the PIN already grants (full adminpanel) — nothing new is
    // exposed, and no new PIN is invented. Token is session-only on the client (no Remember Me).
    if (!ownerPinOk(b.pin || '')) return { ok: false, error: 'Owner PIN ghalat.' };
    // OWNER UNBIND: PIN session system identity ka hai — kisi user account ka nahi.
    const token = uid(); db.sessions[token] = { profileId: OWNER_SYSTEM_ID, createdAt: now() }; saveDb();
    return { ok: true, token, profile: pubOwnProfile(ownerIdentity()) };
  },
  // OWNER BIND (4 Dec 2026): live DB mein Owner profile ki email appEmail se exact
  // match nahi karti (space/typo) — is liye Owner khud apni ID bind karta hai, ek dafa.
  // Sirf wohi kar sakta hai jo PIN janta hai AUR login hai — wahi privilege jo PIN se
  // adminpanel kholta hai, kuch naya nahi. Bind ke baad ownerid + ownerpinlogin (Owner
  // APK v2 ka PIN step) chalte hain.
  'POST /api/bindowner': () => ({ ok: false, error: 'Owner ab alag system hai — koi ID Owner bind nahi hoti.' }),
  'POST /api/setownerpin': (b) => {
    if (ownerPinSet()) return { ok: false, error: 'Owner PIN pehle se set hai — panel se Change PIN use karein.' };
    const pin = String(b.pin || ''), confirm = String(b.confirmPin || '');
    if (pin.length < 4) return { ok: false, error: 'PIN kam az kam 4 harf ka ho.' };
    if (pin !== confirm) return { ok: false, error: 'Dono PIN same nahi hain — dobara likhein.' };
    const salt = uid();
    if (!db.settings) db.settings = {};
    db.settings.ownerPinSalt = salt; db.settings.ownerPinHash = sha(salt + pin); saveDb();
    return { ok: true };
  },
  'POST /api/changeownerpin': (b) => {
    if (!ownerPinOk(b.oldPin)) return { ok: false, error: 'Purana PIN ghalat hai.' };
    const pin = String(b.pin || ''), confirm = String(b.confirmPin || '');
    if (pin.length < 4) return { ok: false, error: 'PIN kam az kam 4 harf ka ho.' };
    if (pin !== confirm) return { ok: false, error: 'Dono PIN same nahi hain — dobara likhein.' };
    const salt = uid();
    if (!db.settings) db.settings = {};
    db.settings.ownerPinSalt = salt; db.settings.ownerPinHash = sha(salt + pin); saveDb();
    return { ok: true };
  },
  'GET /api/adminpanel': (b, q) => {
    if (!ownerPinSet()) return { ok: false, error: 'no_pin', pinSet: false };
    if (!ownerPinOk(q.pin || b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' };
    purgeDeleted(); // 30 din guzar gaye hon to woh accounts ab hamesha ke liye khatam
    // Self-heal: kisi customer ko ghalti se verified/tick ya pending mil gaya ho to hata dein — customer ko kabhi blue tick nahi.
    let _fixed = false; db.profiles.forEach(x => { if (x.role !== 'worker' && (x.verified === 1 || x.verifyPending === 1)) { x.verified = 0; x.verifyPending = 0; x.verifySubmittedAt = 0; _fixed = true; } }); if (_fixed) saveDb();
    const pending = db.profiles.filter(p => p.verifyPending === 1 || p.pendingName).map(p => {
      const { passwordHash, salt, ...rest } = p; return rest; // Owner ko CNIC photos bhi dikhte hain
    });
    const bad = db.reviews.filter(r => r.stars <= 2).map(r => ({ ...r, byName: r.byName || (db.profiles.find(p => p.id === r.by) || {}).fullName || '', workerName: r.workerName || (db.profiles.find(p => p.id === r.workerId) || {}).fullName || '' }));
    const reports = (db.reports || []).map(r => ({ ...r, byName: r.byName || (db.profiles.find(p => p.id === r.by) || {}).fullName || '', byEmail: r.byEmail || (db.profiles.find(p => p.id === r.by) || {}).email || '', byMobile: r.byMobile || (db.profiles.find(p => p.id === r.by) || {}).mobile || '' }));
    const _helpIds = helpCentreIds();
    return { ok: true, pending, bad, reports, users: db.profiles.filter(p => !p.deletedAt).map(p => { const { passwordHash, salt, ...rest } = p; return { ...rest, isOwner: 0, inHelp: _helpIds.has(p.id) ? 1 : 0 }; }), deleted: db.profiles.filter(p => p.deletedAt).map(p => { const { passwordHash, salt, ...rest } = p; return { ...rest, isOwner: 0 }; }) };
  },
  'GET /api/adminthread': (b, q) => { if (!ownerPinOk((q && q.pin) || b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' }; const _a = String(q.a || ''), _c = String(q.b || ''); if (!_a || !_c) return { ok: false, error: 'IDs chahiye.' }; const msgs = (db.messages || []).filter(m => ((m.fromId === _a && m.toId === _c) || (m.fromId === _c && m.toId === _a))).sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0)).map(m => ({ id: m.id, fromId: m.fromId, toId: m.toId, kind: m.kind, text: m.text || '', duration: m.duration || 0, createdAt: m.createdAt })); return { ok: true, messages: msgs }; },
  // HELP CENTRE THREADS (4 Dec 2026): Owner panel ki 🎧 list. Help thread = /api/report row
  // jisme person:'' aur koi target nahi (pehli help message). PIN-gated; sirf Owner ko
  // sender ka mobile dikhta hai (adminpanel jaisa). unread = sender se Owner ko aaye
  // na-parhe messages (read flag — thread kholte hi listinbox read mark karta hai).
  'GET /api/adminhelpthreads': (b, q) => {
    if (!ownerPinOk((q && q.pin) || b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' };
    const owner = findOwner(); if (!owner) return { ok: false, error: 'Owner nahi mila.' };
    const firstAt = {};
    (db.reports || []).forEach(r => { if (!r.targetId && !(r.person || '').trim() && r.by && r.by !== owner.id) { if (!firstAt[r.by] || (r.createdAt || 0) < firstAt[r.by]) firstAt[r.by] = r.createdAt || 0; } });
    // FIX 4 Dec 2026: thread sirf report row se nahi — help-flagged messages se bhi.
    // Report row gum ho (purani history ki wajah se kabhi bani hi nahi) to bhi thread dikhe.
    (db.messages || []).forEach(m => { if (m.help && m.toId === owner.id && m.fromId && m.fromId !== owner.id) { if (!firstAt[m.fromId] || (m.createdAt || 0) < firstAt[m.fromId]) firstAt[m.fromId] = m.createdAt || 0; } });
    const threads = Object.keys(firstAt).map(id => {
      const p = db.profiles.find(x => x.id === id);
      if (!p || p.deletedAt) return null;
      const msgs = (db.messages || []).filter(m => m.help && ((m.fromId === id && m.toId === owner.id) || (m.fromId === owner.id && m.toId === id))).sort((a, c2) => (a.createdAt || 0) - (c2.createdAt || 0));
      if (!msgs.length) {
        // HELP ALAG BOX: report row hai lekin koi help message nahi (masalan purani
        // galat-flagged chat migration se normal ho gayi) — thread list mein rakho,
        // preview report text se, unread 0. Thread kholne par khaali Help box dikhega.
        const _rep = (db.reports || []).filter(r => r.by === id && !r.targetId && !(r.person || '').trim()).sort((a, c2) => (a.createdAt || 0) - (c2.createdAt || 0))[0];
        return { senderId: id, name: p.fullName || '', role: (p.role === 'worker') ? 'worker' : 'customer', mobile: p.mobile || '', facePhoto: p.facePhoto || '', lastText: (_rep && _rep.text) || '', lastKind: 'text', lastAt: firstAt[id] || 0, lastFromId: id, unread: 0, ownerRole: '', firstAt: firstAt[id] || 0 };
      }
      const last = msgs[msgs.length - 1];
      let role = null;
      for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i].fromId === id && msgs[i].fromRole) { role = msgs[i].fromRole; break; } }
      if (!role) role = (p.role === 'worker') ? 'worker' : 'customer';
      let ownerRole = '';
      if (last.fromId === id && last.toRole) ownerRole = last.toRole;
      else if (last.fromId === owner.id && last.fromRole) ownerRole = last.fromRole;
      return { senderId: id, name: p.fullName || '', role, mobile: p.mobile || '', facePhoto: p.facePhoto || '', lastText: last.text || '', lastKind: last.kind || 'text', lastAt: last.createdAt || 0, lastFromId: last.fromId || '', unread: msgs.filter(m => m.fromId === id && m.toId === owner.id && !m.read).length, ownerRole, firstAt: firstAt[id] || 0 };
    }).filter(Boolean);
    threads.sort((a, c2) => ((c2.lastAt || 0) - (a.lastAt || 0)));
    return { ok: true, threads };
  },
  // OWNER CHATS (4 Dec 2026): Owner panel ki Chats list. Owner thread = Owner se
  // panel chat (ownerChat) — message par owner:1 flag, ya register se purani
  // messages par flag. PIN-gated; unread = peer se Owner ko aaye na-parhe
  // (non-help) messages (read flag — thread kholte hi listinbox?owner=1 read
  // mark karta hai). Help messages is list mein nahi — wo Help Centre ki hain.
  // DUPLICATE FIX (12 Dec 2026, user report): jo banda Help Centre mein hai wo
  // Chats mein dobara NAHI aata (Fawad case — help thread bhi thi aur purani
  // panel-chat "Hi" bhi, banda dono liston mein dikha). Help pehchan bilkul
  // adminhelpthreads wali hai: help report row (person:'', no target) ya
  // help-flagged message. Sirf list se duplicate hatta hai — koi message ya
  // thread delete/move nahi hota, Help Centre bilkul waisa hi rehta hai.
  'GET /api/adminownerthreads': (b, q) => {
    if (!ownerPinOk((q && q.pin) || b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' };
    const owner = findOwner(); if (!owner) return { ok: false, error: 'Owner nahi mila.' };
    // Help Centre wale bande Chats se bahar (duplicate fix — upar comment).
    const helpIds = helpCentreIds();
    const firstAt = {};
    (db.messages || []).forEach(m => { if (m.owner && !m.help && ((m.fromId === owner.id && m.toId) || (m.toId === owner.id && m.fromId))) { const other = m.fromId === owner.id ? m.toId : m.fromId; if (other && other !== owner.id && !helpIds.has(other)) { if (!firstAt[other] || (m.createdAt || 0) < firstAt[other]) firstAt[other] = m.createdAt || 0; } } });
    const threads = Object.keys(firstAt).map(id => {
      const p = db.profiles.find(x => x.id === id);
      if (!p || p.deletedAt) return null;
      const msgs = (db.messages || []).filter(m => !m.help && ((m.fromId === id && m.toId === owner.id) || (m.fromId === owner.id && m.toId === id))).sort((a, c2) => (a.createdAt || 0) - (c2.createdAt || 0));
      if (!msgs.length) return null;
      const last = msgs[msgs.length - 1];
      let role = null;
      for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i].fromId === id && msgs[i].fromRole) { role = msgs[i].fromRole; break; } }
      if (!role) role = (p.role === 'worker') ? 'worker' : 'customer';
      let ownerRole = '';
      if (last.fromId === id && last.toRole) ownerRole = last.toRole;
      else if (last.fromId === owner.id && last.fromRole) ownerRole = last.fromRole;
      return { senderId: id, name: p.fullName || '', role, mobile: p.mobile || '', facePhoto: p.facePhoto || '', lastText: last.text || '', lastKind: last.kind || 'text', lastAt: last.createdAt || 0, lastFromId: last.fromId || '', unread: msgs.filter(m => m.fromId === id && m.toId === owner.id && !m.read).length, ownerRole, firstAt: firstAt[id] || 0 };
    }).filter(Boolean);
    threads.sort((a, c2) => ((c2.lastAt || 0) - (a.lastAt || 0)));
    return { ok: true, threads };
  },
  // OWNER CHAT REGISTER (4 Dec 2026): purani (unflagged) Owner<->peer thread ko
  // panel chat banao — markOwnerMessages saari non-help messages par owner:1
  // lagata hai. Session se Owner check (PIN nahi — ownerChat ke lockOwner() ne
  // panel PIN pehle hi clear kar diya hota hai). Messages kabhi delete/move
  // nahi hote.
  'POST /api/adminownerregister': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    if (!isOwnerAccount(me)) return { ok: false, error: 'Sirf Owner.' };
    const peer = db.profiles.find(p => p.id === b.peerId); if (!peer || peer.deletedAt) return { ok: false, error: 'Woh banda nahi mila.' };
    const n = markOwnerMessages(peer.id, me.id);
    if (n) saveDb();
    return { ok: true, marked: n };
  },
  'POST /api/adminreviewverification': (b) => {
    if (!ownerPinOk(b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' };
    const p = db.profiles.find(x => x.id === b.profileId); if (!p) return { ok: false };
    // Approve: blue tick SIRF worker ko — customer ka naam badal sakta hai, lekin uska verified/tick hamesha 0 rahega.
    if (b.approve) { if (p.pendingName) { p.fullName = p.pendingName; p.pendingName = ''; } if (p.role === 'worker' && p.verifyPending) p.verified = 1; if (p.role !== 'worker') p.verified = 0; p.verifyPending = 0; p.verifySubmittedAt = 0; } else { p.verified = 0; p.verifyPending = 0; p.verifySubmittedAt = 0; p.rejectReason = b.reason || ''; }
    saveDb(); return { ok: true };
  },
  'POST /api/adminsetblocked': (b) => {
    if (!ownerPinOk(b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' };
    const p = db.profiles.find(x => x.id === b.profileId); if (!p) return { ok: false };
    p.blocked = b.blocked ? 1 : 0; saveDb(); return { ok: true };
  },
  'POST /api/adminsetsuspend': (b) => {
    if (!ownerPinOk(b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' };
    const p = db.profiles.find(x => x.id === b.profileId); if (!p) return { ok: false };
    const hours = +b.hours || 0;
    p.suspendedUntil = hours > 0 ? now() + hours * 3600 * 1000 : 0;
    if (hours > 0) { for (const tk of Object.keys(db.sessions)) if (db.sessions[tk].profileId === p.id) delete db.sessions[tk]; }
    saveDb(); return { ok: true, suspendedUntil: p.suspendedUntil };
  },
  // Owner deletes a user (worker or customer, from the inside profile only) — SOFT delete:
  // account 30 din ke liye Deleted box mein jata hai, restore ho sakta hai; 30 din ke baad
  // purgeDeleted() use hamesha ke liye khatam kar deta hai (posts/chats samet). PIN-checked,
  // aur Owner ka apna account (rozgerpakistan@gmail.com) kabhi delete nahi ho sakta.
  // 30 din ke andar: account login nahi kar sakta, lists mein nahi dikhta, posts/chats chhupe
  // rehte hain (delete nahi hote) — Restore par sab kuch waisa ka waisa wapis aa jata hai.
  'POST /api/deleteuser': (b) => {
    if (!ownerPinOk(b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' };
    const p = db.profiles.find(x => x.id === b.profileId); if (!p) return { ok: false };
    if (isOwnerAccount(p)) return { ok: false, error: 'Owner ka apna account delete nahi ho sakta.' };
    if (p.deletedAt) return { ok: false, error: 'Ye account pehle se delete hai.' };
    p.deletedAt = now();
    for (const tk of Object.keys(db.sessions)) if (db.sessions[tk].profileId === p.id) delete db.sessions[tk];
    saveDb(); return { ok: true, deletedAt: p.deletedAt };
  },
  // Owner restores a deleted account from the Deleted box — sirf 30 din ke andar.
  'POST /api/restoreuser': (b) => {
    if (!ownerPinOk(b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' };
    const p = db.profiles.find(x => x.id === b.profileId); if (!p) return { ok: false, error: 'Account nahi mila — shayad 30 din guzar gaye.' };
    if (!p.deletedAt) return { ok: false, error: 'Ye account delete nahi hai.' };
    if (now() - p.deletedAt > DELETE_KEEP_MS) { purgeDeleted(); return { ok: false, error: '30 din guzar gaye — account hamesha ke liye delete ho gaya.' }; }
    p.deletedAt = 0; saveDb(); return { ok: true };
  },
  // Self-delete OTP: user ke APNE email par 6-digit code, 20 min valid — verification OTP
  // wala hi email path (Brevo/Resend/Gmail SMTP). Code alag store (db.deleteOtps) mein hai
  // taaki verification OTP se takrao na ho. Bina is OTP ke /api/deletemyaccount kabhi
  // delete nahi karta. Owner ka apna account kabhi nahi.
  'POST /api/requestdeleteotp': async (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    if (isOwnerAccount(me)) return { ok: false, error: 'Owner ka apna account delete nahi ho sakta.' };
    if (me.deletedAt) return { ok: false, error: 'Ye account pehle se delete hai.' };
    const email = String(me.email || '').trim();
    if (!email.includes('@')) return { ok: false, error: 'Apne account mein pehle email add karein.' };
    const code = String(Math.floor(100000 + Math.random() * 900000));
    if (!Array.isArray(db.deleteOtps)) db.deleteOtps = [];
    db.deleteOtps = db.deleteOtps.filter(o => o.email !== email);
    db.deleteOtps.push({ email, code: sha(code), expiresAt: now() + OTP_MINUTES * 60 * 1000 }); saveDb();
    const sent = await sendEmailHttps(email, 'Rozgar Pakistan — account delete code', 'Aap ka Rozgar Pakistan account delete karne ka code: ' + code + '\nYe code 20 minute tak valid hai. Agar aap ne ye request nahi ki to is email ko ignore karein.');
    if (!sent) {
      if (ALLOW_TEST_OTP) { console.log('[TEST DELETE OTP] ' + email + ' -> ' + code + ' (sirf local test mode mein log mein; production mein kabhi client ko nahi bheja jata)'); return { ok: true, sent: false, note: 'Email provider set nahi — code server log mein hai (test mode).' }; }
      return { ok: false, error: 'Email bhejne wala provider set nahi hai (Brevo/Resend/SendGrid API key ya Gmail App Password). Owner se kahein ke wo key lagayein.' };
    }
    return { ok: true, sent: true };
  },
  // User deletes HIS OWN account from the Verification tab (Option 2 link) — OTP LAZMI:
  // bina sahi delete-OTP ke kabhi delete nahi hota. SAME soft-delete flow: 30 din ke liye
  // Deleted box mein jata hai; 30 din ke andar dobara login par khud-bakhud restore, ya
  // Owner restore kar sakta hai. Owner apna account khud bhi delete nahi kar sakta.
  'POST /api/deletemyaccount': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    if (isOwnerAccount(me)) return { ok: false, error: 'Owner ka apna account delete nahi ho sakta.' };
    if (me.deletedAt) return { ok: false, error: 'Ye account pehle se delete hai.' };
    const email = String(me.email || '').trim();
    const o = (db.deleteOtps || []).find(x => x.email === email);
    if (!o || o.expiresAt < now()) return { ok: false, error: 'Code expire ho gaya — dobara bhejein.' };
    if (o.code !== sha(String(b.otp || '').trim())) return { ok: false, error: 'Ghalat code — dobara likhein.' };
    db.deleteOtps = (db.deleteOtps || []).filter(x => x.email !== email);
    me.deletedAt = now();
    for (const tk of Object.keys(db.sessions)) if (db.sessions[tk].profileId === me.id) delete db.sessions[tk];
    saveDb(); return { ok: true, deletedAt: me.deletedAt };
  },
  'GET /api/adminlistbadreviews': (b, q) => { if (!ownerPinOk((q && q.pin) || b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' }; return { ok: true, bad: db.reviews.filter(r => r.stars <= 2).map(r => ({ ...r, byName: r.byName || (db.profiles.find(p => p.id === r.by) || {}).fullName || '', workerName: r.workerName || (db.profiles.find(p => p.id === r.workerId) || {}).fullName || '' })) }; },
  'POST /api/markbadreviewsseen': (b) => { if (!ownerPinOk(b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' }; let n = 0; db.reviews.forEach(r => { if (r.stars <= 2 && r.seenByOwner === 0) { r.seenByOwner = 1; n++; } }); if (n) saveDb(); return { ok: true, marked: n }; },
  'POST /api/admindeletereview': (b) => { if (!ownerPinOk(b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' }; const before = (db.reviews || []).length; db.reviews = (db.reviews || []).filter(r => r.id !== b.reviewId); if (db.reviews.length === before) return { ok: false, error: 'Review nahi mila.' }; saveDb(); return { ok: true }; },
  // Deleted Accounts — PERMANENT delete, turant (Owner only, PIN-gated).
  // Sirf deleted accounts: 30 din ki mohlat ke baghair, abhi hamesha ke liye
  // khatam. Removal purgeDeleted() jaisa hi hai (us ko change kiye baghair).
  'POST /api/adminpermanentdelete': (b) => { if (!ownerPinOk(b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' }; const p = db.profiles.find(x => x.id === String(b.profileId || '')); if (!p) return { ok: false, error: 'Account nahi mila.' }; if (!p.deletedAt) return { ok: false, error: 'Sirf deleted account permanent delete ho sakta hai.' }; const ids = new Set([p.id]); const emails = new Set([(p.email || '').toLowerCase()]); db.profiles = db.profiles.filter(x => !ids.has(x.id)); for (const tk of Object.keys(db.sessions)) if (ids.has(db.sessions[tk].profileId)) delete db.sessions[tk]; db.posts = (db.posts || []).filter(x => !ids.has(x.userId)); db.reviews = (db.reviews || []).filter(x => !ids.has(x.by) && !ids.has(x.workerId)); db.reports = (db.reports || []).filter(x => !ids.has(x.by) && !ids.has(x.targetId)); db.friends = (db.friends || []).filter(x => !ids.has(x.a) && !ids.has(x.b)); db.jobs = (db.jobs || []).filter(x => !ids.has(x.by)); db.messages = (db.messages || []).filter(x => !ids.has(x.fromId) && !ids.has(x.toId)); db.calls = (db.calls || []).filter(x => !ids.has(x.callerId) && !ids.has(x.calleeId)); db.otps = (db.otps || []).filter(x => !emails.has((x.email || '').toLowerCase())); db.resetOtps = (db.resetOtps || []).filter(x => !emails.has((x.email || '').toLowerCase())); db.deleteOtps = (db.deleteOtps || []).filter(x => !emails.has((x.email || '').toLowerCase())); db.pushSubs = (db.pushSubs || []).filter(x => !ids.has(x.profileId)); db.fcmTokens = (db.fcmTokens || []).filter(x => !ids.has(x.profileId)); saveDb(); return { ok: true }; },
  // ---------- web push ----------
  'POST /api/push-subscribe': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const sub = b.subscription || {};
    if (!sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return { ok: false, error: 'Subscription ghalat hai.' };
    db.pushSubs = (db.pushSubs || []).filter(x => x.endpoint !== sub.endpoint);
    db.pushSubs.push({ profileId: me.id, endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, createdAt: now() });
    saveDb(); return { ok: true };
  },
  'POST /api/push-unsubscribe': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    db.pushSubs = (db.pushSubs || []).filter(x => !(x.endpoint === b.endpoint && x.profileId === me.id));
    saveDb(); return { ok: true };
  },
  'GET /api/push-vapid': () => ({ ok: true, publicKey: VAPID_PUBLIC }),
  'POST /api/push-test': async (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    if (!process.env.VAPID_PRIVATE_KEY) return { ok: false, error: 'VAPID_PRIVATE_KEY nahi set — Suga Variables mein set karein.' };
    const r = await sendPushToProfile(me.id, { title: 'Rozgar Pakistan', body: 'Test notification — Rozgar Pakistan ki notifications ON hain.', tag: 'test', url: '/' });
    return { ok: true, sent: r.sent, failed: r.failed, total: r.total };
  },
  // ---------- FCM (APK closed-app push) — token store + FCM v1 send (bhejna sirf jab FCM_SERVICE_ACCOUNT_JSON set ho) ----------
  'POST /api/push-fcm-token': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    if (!b.fcmToken) return { ok: false, error: 'FCM token nahi mila.' };
    // Ek device = ek token: dobara login par usi device ka purana token replace ho jata hai.
    db.fcmTokens = (db.fcmTokens || []).filter(x => x.token !== b.fcmToken && !(b.device && x.profileId === me.id && x.device === b.device));
    db.fcmTokens.push({ profileId: me.id, token: b.fcmToken, device: b.device || '', createdAt: now() });
    saveDb(); return { ok: true };
  },
  // MSG-RECEIPT (7 Dec 2026): APK ki delivery receipt — FCM data mein aaya msgId
  // bhej kar device khud batata hai message mil gaya. Sirf 'sent' -> 'delivered'
  // hota hai; 'read' ko kabhi wapas nahi kiya jata. Is se band app wale bande ka
  // tick bhi sahi ho jata hai (pehle delivered sirf tab mark hota tha jab push ke
  // waqt recipient online hota — band app par hamesha single tick rehta).
  'POST /api/msgdelivered': (b) => {
    const me = auth(null, b); if (!me) return { ok: false, error: 'Login karein.' };
    const m = db.messages.find(x => x.id === b.msgId);
    if (!m || m.toId !== me.id) return { ok: false, error: 'Message nahi mila.' };
    if (m.status === 'sent') { m.status = 'delivered'; saveDb(); }
    return { ok: true, status: m.status };
  },

  'GET /api/push-fcm-status': () => ({ ok: true, configured: !!process.env.FCM_SERVICE_ACCOUNT_JSON, note: process.env.FCM_SERVICE_ACCOUNT_JSON ? 'FCM set hai.' : 'FCM abhi set nahi — Firebase project chahiye.' }),
  'POST /api/push-fcm-status': () => ({ ok: true, configured: !!process.env.FCM_SERVICE_ACCOUNT_JSON, note: process.env.FCM_SERVICE_ACCOUNT_JSON ? 'FCM set hai.' : 'FCM abhi set nahi — Firebase project chahiye.' }),
  // ---------- Google Drive daily backup — PIN-gated, Owner only ----------
  'GET /api/drivebackupstatus': (b, q) => { if (!ownerPinOk((q && q.pin) || b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' }; return driveBackupStatus(); },
  'POST /api/drivebackupnow': async (b) => { if (!ownerPinOk(b.ownerPin || '')) return { ok: false, error: 'Owner PIN ghalat.' }; return uploadBackupToDrive('manual'); },
  'GET /api/health': () => ({ ok: true, service: 'rozgar-pakistan-online', time: new Date().toISOString(), users: db.profiles.length }),
  'GET /api/whoami': (b) => { const me = auth(null, b); return me ? { ok: true, profile: pubOwnProfile(me) } : { ok: false, error: 'Not logged in.' }; },
};

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const key = req.method + ' ' + u.pathname;
  if (routes[key]) {
    try {
      const b = req.method === 'GET' ? {} : await body(req);
      const q = Object.fromEntries(u.searchParams.entries());
      b.token = b.token || q.token || req.headers['x-token'];
      const out = await routes[key](b, q, req);
      return send(res, 200, out);
    } catch (e) { return send(res, 500, { ok: false, error: String(e && e.message || e) }); }
  }
  // Owner backup download (PIN-gated): poora db.json file download — Owner
  // apne paas copy rakhta hai. Sirf Owner PIN se khulta hai.
  if (u.pathname === '/api/adminbackup') {
    if (!ownerPinOk(u.searchParams.get('pin') || '')) return send(res, 403, { ok: false, error: 'Owner PIN ghalat.' });
    try { const buf = fs.readFileSync(DB_FILE); res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="rozgar-pakistan-backup-' + new Date().toISOString().slice(0, 10) + '.json"' }); res.end(buf); return; }
    catch (e) { return send(res, 500, { ok: false, error: 'Backup nahi mila.' }); }
  }
  // uploaded media files (data/media/...)
  if (u.pathname.startsWith('/media/')) {
    const fp = path.join(DATA_DIR, 'media', path.basename(u.pathname));
    if (fs.existsSync(fp)) {
      const ext = path.extname(fp).toLowerCase();
      const mt = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.webm': 'video/webm', '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mt });
      fs.createReadStream(fp).pipe(res); return;
    }
    return send(res, 404, { ok: false, error: 'Media nahi mili.' });
  }
  // static client
  let fp = path.join(PUBLIC_DIR, u.pathname === '/' ? 'index.html' : u.pathname);
  if (!fp.startsWith(PUBLIC_DIR) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) fp = path.join(PUBLIC_DIR, 'index.html');
  const ext = path.extname(fp);
  // APK v11 / web-push: notification icon + badge (logo-icon.png, logo-badge.png)
  // pehle text/html ke roop mein serve hote the — Chrome image decode nahi
  // karta tha reliably. Ab image files ko sahi image/* type milta hai.
  const mimeMap = { '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm' };
  const headers = { 'Content-Type': mimeMap[ext] || 'text/html; charset=utf-8' };
  if (fp.endsWith('index.html')) headers['Cache-Control'] = 'no-cache';
  res.writeHead(200, headers);
  fs.createReadStream(fp).pipe(res);
});
startDriveBackupTimer(); // rozana Drive backup — pehli dafa server start ke 30 min baad (agar us din ka backup baqi ho), phir har 24 ghante
server.listen(PORT, () => console.log('Rozgar Pakistan online server on :' + PORT));
