/**
 * 喷射战士 · 后端（SQLite 持久化）
 * HTTP 账号接口 + WebSocket 联机涂地
 *
 * 启动：PORT=3032 node server.js
 * 数据库：data/splat.db（users / sessions / records）
 *
 * 账号接口（JSON）
 *   POST /api/register  {username,email,password}
 *   POST /api/verify   {email,code}
 *   POST /api/login    {account,password}
 *   GET  /api/me?token=
 *
 * WS 协议
 *   C→S {type:"auth", token}
 *   S→C {type:"self", id}
 *   S→C {type:"self", id, team}
 *   S→C {type:"snapshot", players, grid, scores, kd}   (仅连接时一次)
 *   C→S {type:"move", x,z,rot,action,weapon}
 *   C→S {type:"ink", cells:[[gx,gz],...]}  (兼容旧 {gx,gz})
 *   C→S {type:"abs", cells:[[gx,gz],...]}  吸收地面墨迹（清空格子）
 *   S→C {type:"state", players, scores, kd}
 *   S→C {type:"ink", cells, team, by, scores}
 *   C→S {type:"shot", x,z,yaw,weapon,kind}
 *   C→S {type:"skill", x,z,yaw,weapon}
 *   C→S {type:"hit", target, dmg, x, z, yaw}
 *   S→C {type:"shot"|"skill"|"hit"|"ko"}
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const tls = require("tls");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3032;
const DATA_DIR = path.join(__dirname, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, "splat.db");
const USERS_FILE = path.join(DATA_DIR, "users.json");

const GRID = 100;                 // 场地网格 GRID x GRID
const SESSION_TTL = 24 * 3600 * 1000;   // 登录缓存 1 天

/* ---------------- 存储层（SQLite 优先，缺失时回退 JSON 文件） ---------------- */
let stm = null;
let storeMode = "json";
function createJsonStore(){
  const STORE_FILE = path.join(DATA_DIR, "store.json");
  let data = { users:{}, sessions:{}, records:[] };
  try { data = JSON.parse(fs.readFileSync(STORE_FILE, "utf8")); } catch {}
  data.users = data.users || {}; data.sessions = data.sessions || {}; data.records = data.records || [];
  // 迁移最早期的 users.json 账号文件
  try {
    if (fs.existsSync(USERS_FILE)){
      const old = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
      for (const [mail, u] of Object.entries(old)){
        if (!data.users[mail]){
          data.users[mail] = {
            email:mail, username:u.username, salt:u.salt, pass_hash:u.passHash,
            verified:u.verified ? 1 : 0, code:u.code || null, code_expire:u.codeExpire || 0,
            created_at:u.createdAt || Date.now(),
          };
        }
      }
      save();
    }
  } catch {}
  function save(){
    try { fs.mkdirSync(DATA_DIR, { recursive:true }); fs.writeFileSync(STORE_FILE, JSON.stringify(data)); }
    catch (e){ console.error("[db] 回退存储写入失败", e.message); }
  }
  let autoId = data.records.reduce((m, r) => Math.max(m, r.id || 0), 0);
  return {
    userByEmail: { get: mail => data.users[mail] || undefined },
    userByName:  { get: name => Object.values(data.users).find(u => u.username === name) },
    insertUser:  { run: o => { data.users[o.email] = Object.assign({}, o, { email:o.email, verified:0 }); save(); } },
    verifyUser:  { run: mail => { const u = data.users[mail]; if (u){ u.verified = 1; u.code = null; u.code_expire = 0; save(); } } },
    sessionGet:  { get: token => data.sessions[token] || undefined },
    sessionAdd:  { run: (token, email, expire_at, created_at) => { data.sessions[token] = { token, email, expire_at, created_at }; save(); } },
    sessionDel:  { run: token => { delete data.sessions[token]; save(); } },
    sessionClean:{ run: now => { for (const [t, s] of Object.entries(data.sessions)) if (s.expire_at < now) delete data.sessions[t]; save(); } },
    addRecord:   { run: (email, username, team, ink_cells, created_at) => { data.records.push({ id:++autoId, email, username, team, ink_cells, created_at }); save(); } },
    updatePass:  { run: (salt, pass_hash, email) => { const u = data.users[email]; if (u){ u.salt = salt; u.pass_hash = pass_hash; save(); } } },
  };
}

try {
  const Database = require("better-sqlite3");
  const db = new Database(DB_FILE);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users(
      email       TEXT PRIMARY KEY,
      username    TEXT,
      salt        TEXT,
      pass_hash   TEXT,
      verified    INTEGER DEFAULT 0,
      code        TEXT,
      code_expire INTEGER,
      created_at  INTEGER
    );
    CREATE TABLE IF NOT EXISTS sessions(
      token      TEXT PRIMARY KEY,
      email      TEXT,
      expire_at  INTEGER,
      created_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS records(
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      email      TEXT,
      username   TEXT,
      team       TEXT,
      ink_cells  INTEGER,
      created_at INTEGER
    );
  `);

  stm = {
    userByEmail: db.prepare("SELECT * FROM users WHERE email = ?"),
    userByName:  db.prepare("SELECT * FROM users WHERE username = ?"),
    insertUser:  db.prepare(`INSERT INTO users(email,username,salt,pass_hash,verified,code,code_expire,created_at)
                             VALUES(@email,@username,@salt,@pass_hash,0,@code,@code_expire,@created_at)`),
    verifyUser:  db.prepare("UPDATE users SET verified=1, code=NULL, code_expire=0 WHERE email=?"),
    sessionGet:  db.prepare("SELECT * FROM sessions WHERE token=?"),
    sessionAdd:  db.prepare("INSERT OR REPLACE INTO sessions(token,email,expire_at,created_at) VALUES(?,?,?,?)"),
    sessionDel:  db.prepare("DELETE FROM sessions WHERE token=?"),
    sessionClean:db.prepare("DELETE FROM sessions WHERE expire_at < ?"),
    addRecord:   db.prepare("INSERT INTO records(email,username,team,ink_cells,created_at) VALUES(?,?,?,?,?)"),
    updatePass:  db.prepare("UPDATE users SET salt=?, pass_hash=? WHERE email=?"),
  };

  // 旧 JSON 账号一次性迁入 SQLite（已存在则忽略）
  (function migrateLegacy(){
    try{
      if (!fs.existsSync(USERS_FILE)) return;
      const old = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
      const ins = db.prepare(`INSERT OR IGNORE INTO users(email,username,salt,pass_hash,verified,code,code_expire,created_at)
                              VALUES(?,?,?,?,?,?,?,?)`);
      for (const [mail, u] of Object.entries(old)){
        ins.run(mail, u.username, u.salt, u.passHash, u.verified ? 1 : 0,
                u.code || null, u.codeExpire || 0, u.createdAt || Date.now());
      }
      console.log("[db] 旧 JSON 账号迁移完成");
    }catch(e){ console.error("[db] 迁移失败", e.message); }
  })();
  storeMode = "sqlite";
  console.log("[db] SQLite 已启用:", DB_FILE);
} catch (err) {
  console.warn("[db] better-sqlite3 不可用（" + err.message + "），使用 JSON 回退存储");
  stm = createJsonStore();
}

function scrypt(pw, salt){ return crypto.scryptSync(pw, salt, 32).toString("hex"); }
function randHex(n){ return crypto.randomBytes(n).toString("hex"); }
function code6(){ return String(Math.floor(100000 + Math.random()*900000)); }

/* 取有效会话；顺手清掉过期记录 */
function getSession(token){
  if (!token) return null;
  const row = stm.sessionGet.get(token);
  if (!row) return null;
  if (row.expire_at < Date.now()){ stm.sessionDel.run(token); return null; }
  return row;
}

/* ---------------- 内存对局状态（多人自由混战 · 每人独立颜色） ---------------- */
const players = new Map();       // id -> {id, name, email, color, x,z,rot,action, weapon, hp, kills, deaths, inkCount, hitAt, ws}
const COLOR_COUNT = 8;
let grid = new Array(GRID*GRID).fill(null);   // 每格存颜色索引（0..COLOR_COUNT-1）或 null
const WEAPONS = ["dagger","sword","axe","pistol","rifle","shotgun","sniper"];
// 武器生命倍率：近战略高于远程（2.0 / 2.5 / 3.0 倍），不再使用夸张的 ×10
const WEAPON_HP_MULT = { dagger:2.0, sword:2.5, axe:3.0 };
function weaponHpMult(w){ return WEAPON_HP_MULT[w] || 1; }
const ROUND_MS = Math.max(3000, Number(process.env.SPLAT_ROUND_MS) || 30 * 60 * 1000);   // 每 30 分钟结算一回合
const SPAWNS = [
  { x:12, z:12 }, { x:88, z:12 }, { x:12, z:88 }, { x:88, z:88 },
  { x:50, z:10 }, { x:50, z:90 }, { x:10, z:50 }, { x:90, z:50 },
];
let roundNo = 1;
let roundEndsAt = Date.now() + ROUND_MS;

function clampNum(v, lo, hi, fallback){
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fallback;
}
function pickColor(){
  const used = new Set([...players.values()].map(p => p.color));
  for (let c = 0; c < COLOR_COUNT; c++) if (!used.has(c)) return c;
  return Math.floor(Math.random() * COLOR_COUNT);
}
function spawnPos(){
  let best = null, bestD = -1;
  for (const s of SPAWNS){
    const x = clampNum(s.x + (Math.random()*6 - 3), 3, GRID - 3, s.x);
    const z = clampNum(s.z + (Math.random()*6 - 3), 3, GRID - 3, s.z);
    let d = 999;
    for (const o of players.values()) d = Math.min(d, Math.hypot(o.x - x, o.z - z));
    if (d > bestD){ bestD = d; best = { x, z }; }
  }
  return best || { x:GRID/2, z:GRID/2 };
}
function countScores(){
  const colorCells = new Array(COLOR_COUNT).fill(0);
  for (const c of grid) if (c != null) colorCells[c]++;
  return { colorCells, total: GRID*GRID };
}
function playerSnapshot(p){
  return {
    id:p.id, name:p.name, color:p.color, x:p.x, z:p.z, rot:p.rot,
    action:p.action||"idle", weapon:p.weapon||"shooter",
    hp:p.hp==null?100:p.hp, maxHp:p.maxHp==null?100:p.maxHp,
  };
}
function roundInfo(){
  return { type:"round", no:roundNo, endsAt:roundEndsAt, now:Date.now(), duration:ROUND_MS };
}
function broadcastRaw(obj){
  const msg = JSON.stringify(obj);
  wss.clients.forEach(c=>{ if(c.readyState===1) c.send(msg); });
}
function broadcastState(){
  broadcastRaw({
    type:"state",
    players:[...players.values()].map(playerSnapshot),
    scores:countScores(),
    kd:[...players.values()].map(p=>({ id:p.id, kills:p.kills||0, deaths:p.deaths||0 })),
  });
}
function snapshotMsg(){
  return {
    type:"snapshot",
    players:[...players.values()].map(playerSnapshot),
    grid,
    scores:countScores(),
    kd:[...players.values()].map(p=>({ id:p.id, kills:p.kills||0, deaths:p.deaths||0 })),
    round: { no:roundNo, endsAt:roundEndsAt, now:Date.now(), duration:ROUND_MS },
  };
}

/* ---------------- 回合计时与结算（每 30 分钟） ---------------- */
function settleRound(){
  const scores = countScores();
  const total = GRID*GRID;
  const ranking = [...players.values()]
    .map(p => {
      const cells = scores.colorCells[p.color] || 0;
      return { id:p.id, name:p.name, color:p.color, cells, percent: Math.round(cells / total * 10000) / 100 };
    })
    .sort((a, b) => b.cells - a.cells || String(a.name).localeCompare(String(b.name)))
    .map((r, i) => Object.assign(r, { rank: i + 1 }));
  const endedNo = roundNo;
  const winner = ranking[0] || null;
  for (const p of players.values()){
    const cells = scores.colorCells[p.color] || 0;
    if (cells > 0 && p.email !== "debug@local"){
      try { stm.addRecord.run(p.email, p.name, "c" + p.color, cells, Date.now()); }
      catch (e){ console.error("[db] 记录失败", e.message); }
    }
    p.inkCount = 0;
  }
  // 开启新回合：清空墨迹、重置出生点
  roundNo++;
  grid = new Array(GRID*GRID).fill(null);
  roundEndsAt = Date.now() + ROUND_MS;
  let idx = 0;
  for (const p of players.values()){
    const s = SPAWNS[idx % SPAWNS.length]; idx++;
    p.x = clampNum(s.x + (Math.random()*6 - 3), 3, GRID - 3, s.x);
    p.z = clampNum(s.z + (Math.random()*6 - 3), 3, GRID - 3, s.z);
    const hm = weaponHpMult(p.weapon);
    p.hp = 100 * hm;
    p.maxHp = 100 * hm;
  }
  broadcastRaw({
    type:"roundEnd",
    no: endedNo,
    winner,
    ranking,
    positions: [...players.values()].map(p => ({ id:p.id, x:p.x, z:p.z })),
    endedAt: Date.now(),
    nextNo: roundNo,
    nextEndsAt: roundEndsAt,
    duration: ROUND_MS,
  });
  broadcastState();
}

setInterval(()=>{
  if (Date.now() >= roundEndsAt){ settleRound(); return; }
  broadcastRaw(roundInfo());
}, 1000);

/* ---------------- HTTP 接口 ---------------- */
function readBody(req){
  return new Promise((resolve)=>{
    let buf="";
    req.on("data", d=>{ buf+=d; if(buf.length>1e6) req.destroy(); });
    req.on("end", ()=>{ try{ resolve(JSON.parse(buf||"{}")); }catch{ resolve({}); } });
  });
}
function sendJSON(res, code, obj){
  res.writeHead(code, { "Content-Type":"application/json; charset=utf-8", "Access-Control-Allow-Origin":"*" });
  res.end(JSON.stringify(obj));
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 零依赖 SMTP（SSL 465）发信；未配置凭据时跳过，验证码回传前端兜底
async function sendMail(to, subject, text){
  const host = process.env.SPLAT_SMTP_HOST;
  const user = process.env.SPLAT_SMTP_USER;
  const pass = process.env.SPLAT_SMTP_PASS;
  const from = process.env.SPLAT_SMTP_FROM || user;
  if (!host || !user || !pass){ console.log("[mail] 未配置 SMTP，跳过"); return false; }

  return new Promise((resolve)=>{
    let sock, settled=false;
    const finish=(ok)=>{ if(settled)return; settled=true; try{sock&&sock.end();}catch{}; resolve(ok); };
    try{
      sock = tls.connect({ host, port:Number(process.env.SPLAT_SMTP_PORT||465), servername:host, rejectUnauthorized:true });
    }catch(e){ console.error("[mail] 连接异常", e.message); return resolve(false); }
    sock.setTimeout(9000, ()=>{ console.error("[mail] 超时"); finish(false); });
    sock.on("error", e=>{ console.error("[mail] 错误", e.message); finish(false); });

    const b64 = s => Buffer.from(s,"utf8").toString("base64");
    const recv = ()=>new Promise((res)=>{
      let buf="";
      const onData=d=>{ buf+=d.toString(); const line=buf.split(/\r?\n/)[0]; if(/^\d{3}/.test(line)){ sock.removeListener("data",onData); res(line); } };
      sock.on("data",onData);
      setTimeout(()=>res(""), 8000);
    });
    const send = async cmd=>{ sock.write(cmd+"\r\n"); return await recv(); };

    (async ()=>{
      let r = await recv();
      if (!r.startsWith("220")) return finish(false);
      r = await send("EHLO localhost");
      if (!r.startsWith("250")) return finish(false);
      r = await send("AUTH LOGIN");
      if (!r.startsWith("334")) return finish(false);
      r = await send(b64(user));
      if (!r.startsWith("334")) return finish(false);
      r = await send(b64(pass));
      if (!r.startsWith("235")){ console.error("[mail] 鉴权失败", r); return finish(false); }
      r = await send(`MAIL FROM:<${user}>`);
      if (!r.startsWith("250")) return finish(false);
      r = await send(`RCPT TO:<${to}>`);
      if (!r.startsWith("250") && !r.startsWith("251")) return finish(false);
      r = await send("DATA");
      if (!r.startsWith("354")) return finish(false);

      const subjectB64 = b64(subject);
      const bodyB64 = b64(text);
      const mime = [
        `From: ${from}`,
        `To: ${to}`,
        `Subject: =?UTF-8?B?${subjectB64}?=`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain;charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "",
        bodyB64
      ].join("\r\n");
      sock.write(mime + "\r\n.\r\n");
      r = await recv();
      if (!r.startsWith("250")){ console.error("[mail] 投递失败", r); return finish(false); }
      await send("QUIT");
      finish(true);
    })().catch(e=>{ console.error("[mail] 流程异常", e.message); finish(false); });
  });
}

const server = http.createServer(async (req, res)=>{
  if (req.method === "OPTIONS"){
    res.writeHead(204, { "Access-Control-Allow-Origin":"*", "Access-Control-Allow-Methods":"GET,POST,OPTIONS", "Access-Control-Allow-Headers":"Content-Type" });
    return res.end();
  }
  const url = new URL(req.url, "http://x");

  if (req.method === "POST" && url.pathname === "/api/register"){
    const { username, email, password } = await readBody(req);
    const uname = String(username||"").trim().slice(0,16);
    const mail = String(email||"").trim().toLowerCase();
    const pw = String(password||"");
    if (!uname || !EMAIL_RE.test(mail) || pw.length < 6)
      return sendJSON(res, 400, { ok:false, error:"昵称/邮箱/密码(至少6位)不合法" });
    if (stm.userByEmail.get(mail)) return sendJSON(res, 409, { ok:false, error:"该邮箱已注册" });
    if (stm.userByName.get(uname)) return sendJSON(res, 409, { ok:false, error:"昵称已被占用" });

    const salt = randHex(8);
    const code = code6();
    stm.insertUser.run({
      email:mail, username:uname, salt,
      pass_hash:scrypt(pw, salt),
      code, code_expire:Date.now()+10*60*1000,
      created_at:Date.now(),
    });
    const mailed = await sendMail(mail, "PROJECT01 邮箱验证", `你的验证码是 ${code}，10 分钟内有效。`);
    return sendJSON(res, 200, { ok:true, needVerify:true, devCode: mailed ? undefined : code, email:mail });
  }

  if (req.method === "POST" && url.pathname === "/api/verify"){
    const { email, code } = await readBody(req);
    const mail = String(email||"").trim().toLowerCase();
    const u = stm.userByEmail.get(mail);
    if (!u) return sendJSON(res, 404, { ok:false, error:"账号不存在" });
    if (u.verified) return sendJSON(res, 200, { ok:true, verified:true });
    if (!u.code || Date.now() > u.code_expire || String(code) !== u.code)
      return sendJSON(res, 400, { ok:false, error:"验证码错误或已过期" });
    stm.verifyUser.run(mail);
    return sendJSON(res, 200, { ok:true, verified:true });
  }

  if (req.method === "POST" && url.pathname === "/api/login"){
    const { account, password } = await readBody(req);
    const acc = String(account||"").trim().toLowerCase();
    const pw = String(password||"");
    const u = stm.userByEmail.get(acc) || stm.userByName.get(acc);
    if (!u || scrypt(pw, u.salt) !== u.pass_hash)
      return sendJSON(res, 401, { ok:false, error:"账号或密码错误" });
    if (!u.verified) return sendJSON(res, 403, { ok:false, needVerify:true, error:"邮箱尚未验证", email:u.email });
    const token = randHex(24);
    stm.sessionAdd.run(token, u.email, Date.now()+SESSION_TTL, Date.now());
    return sendJSON(res, 200, { ok:true, token, username:u.username, email:u.email });
  }

  if (req.method === "GET" && url.pathname === "/api/me"){
    const token = url.searchParams.get("token");
    const s = getSession(token);
    if (!s) return sendJSON(res, 401, { ok:false, error:"未登录或已过期" });
    const u = stm.userByEmail.get(s.email);
    if (!u) return sendJSON(res, 401, { ok:false, error:"账号不存在" });
    return sendJSON(res, 200, { ok:true, username:u.username, email:u.email });
  }

  if (req.method === "POST" && url.pathname === "/api/change-password"){
    const body = await readBody(req);
    const s = getSession(body.token);
    if (!s) return sendJSON(res, 401, { ok:false, error:"未登录或已过期" });
    const u = stm.userByEmail.get(s.email);
    if (!u) return sendJSON(res, 401, { ok:false, error:"账号不存在" });
    const oldPw = String(body.oldPassword || "");
    const newPw = String(body.newPassword || "");
    if (scrypt(oldPw, u.salt) !== u.pass_hash) return sendJSON(res, 400, { ok:false, error:"旧密码不正确" });
    if (newPw.length < 6) return sendJSON(res, 400, { ok:false, error:"新密码至少 6 位" });
    const salt = randHex(8);
    stm.updatePass.run(salt, scrypt(newPw, salt), u.email);
    return sendJSON(res, 200, { ok:true });
  }

  sendJSON(res, 404, { ok:false, error:"not found" });
});

/* ---------------- WebSocket 联机 ---------------- */
const wss = new WebSocketServer({ server, path:"/ws" });

wss.on("connection", (ws)=>{
  let selfId = null;

  ws.on("message", async (raw)=>{
    let msg; try{ msg=JSON.parse(raw); }catch{ return; }

    if (msg.type === "auth"){
      let user = null;
      // debug=1 免登录：客户端以 {type:"auth", debug:true, name} 接入（SPLAT_ALLOW_DEBUG=0 可关闭）
      if (msg.debug === true && process.env.SPLAT_ALLOW_DEBUG !== "0"){
        const nm = String(msg.name||"").trim().slice(0,16) || ("调试员" + (100 + Math.floor(Math.random()*900)));
        user = { username:nm, email:"debug@local" };
      } else {
        const s = getSession(msg.token);
        if (!s){ ws.send(JSON.stringify({type:"error", error:"登录已失效"})); return; }
        const u = stm.userByEmail.get(s.email);
        if (!u){ ws.send(JSON.stringify({type:"error", error:"账号不存在"})); return; }
        user = u;
      }
      selfId = "p" + crypto.randomBytes(4).toString("hex");
      const color = pickColor();
      const sp = spawnPos();
      players.set(selfId, {
        id:selfId, name:user.username, email:user.email, color,
        x:sp.x, z:sp.z, rot:0, action:"idle", weapon:"pistol", hp:100, maxHp:100,
        kills:0, deaths:0, inkCount:0, hitAt:0, ws,
      });
      ws.send(JSON.stringify({ type:"self", id:selfId, color }));
      // 仅为新连接下发一次完整场地快照（含 grid 与回合计时）
      ws.send(JSON.stringify(snapshotMsg()));
      broadcastState();
      return;
    }

    if (!selfId) return;
    const p = players.get(selfId);
    if (!p) return;

    if (msg.type === "move"){
      p.x = clampNum(msg.x, 0, GRID-1, p.x);
      p.z = clampNum(msg.z, 0, GRID-1, p.z);
      p.rot = Number(msg.rot)||0;
      const act = String(msg.action||"idle");
      p.action = ["idle","run","fire","skill"].includes(act) ? act : "idle";
      if (WEAPONS.includes(msg.weapon)) p.weapon = msg.weapon;
      // 生命值上限可被「吸收己方墨迹」提高；客户端上报后同步给其他玩家
      if (msg.maxHp != null) p.maxHp = Math.round(clampNum(msg.maxHp, 1, 1e9, p.maxHp == null ? 100 : p.maxHp));
      if (msg.hp != null) p.hp = clampNum(msg.hp, 0, p.maxHp == null ? 100 : p.maxHp, p.hp == null ? 100 : p.hp);
      broadcastState();
    } else if (msg.type === "abs"){
      // 吸收墨迹：走过己方墨迹回血增上限 / 走过他人墨迹扣血，墨迹从地面消失
      const cells = [];
      const put = (gx0, gz0)=>{
        const gx = Math.floor(Number(gx0)), gz = Math.floor(Number(gz0));
        if (!Number.isFinite(gx) || !Number.isFinite(gz)) return;
        if (gx < 0 || gx >= GRID || gz < 0 || gz >= GRID) return;
        const idx = gz*GRID + gx;
        if (grid[idx] == null) return;
        grid[idx] = null;
        cells.push([gx, gz]);
      };
      if (Array.isArray(msg.cells)){
        for (const c of msg.cells.slice(0, 64)) if (Array.isArray(c)) put(c[0], c[1]);
      }
      if (cells.length){
        broadcastRaw({ type:"abs", cells, by:selfId, color:p.color, scores:countScores() });
      }
    } else if (msg.type === "ink"){
      const cells = [];
      const put = (gx0, gz0)=>{
        const gx = Math.floor(Number(gx0)), gz = Math.floor(Number(gz0));
        if (!Number.isFinite(gx) || !Number.isFinite(gz)) return;
        if (gx < 0 || gx >= GRID || gz < 0 || gz >= GRID) return;
        const idx = gz*GRID + gx;
        if (grid[idx] !== p.color){ grid[idx] = p.color; p.inkCount++; cells.push([gx,gz]); }
      };
      if (Array.isArray(msg.cells)){
        for (const c of msg.cells.slice(0, 128)) if (Array.isArray(c)) put(c[0], c[1]);
      } else if (msg.gx != null && msg.gz != null){
        put(msg.gx, msg.gz);
      }
      if (cells.length){
        broadcastRaw({ type:"ink", cells, color:p.color, by:selfId, scores:countScores() });
      }
    } else if (msg.type === "shot"){
      const out = {
        type:"shot", id:selfId,
        x: clampNum(msg.x, 0, GRID-1, p.x), z: clampNum(msg.z, 0, GRID-1, p.z),
        yaw: Number(msg.yaw)||0,
        weapon: WEAPONS.includes(msg.weapon) ? msg.weapon : p.weapon,
        kind: String(msg.kind||"shot").slice(0,16),
        color: p.color,
      };
      const rawOut = JSON.stringify(out);
      wss.clients.forEach(c=>{ if(c!==ws && c.readyState===1) c.send(rawOut); });
    } else if (msg.type === "skill"){
      const out = {
        type:"skill", id:selfId,
        x: clampNum(msg.x, 0, GRID-1, p.x), z: clampNum(msg.z, 0, GRID-1, p.z),
        yaw: Number(msg.yaw)||0,
        weapon: WEAPONS.includes(msg.weapon) ? msg.weapon : p.weapon,
        skill: String(msg.skill||"").slice(0,16),
        color: p.color,
      };
      const rawOut = JSON.stringify(out);
      wss.clients.forEach(c=>{ if(c!==ws && c.readyState===1) c.send(rawOut); });
    } else if (msg.type === "hit"){
      const target = players.get(String(msg.target||""));
      const dmg = clampNum(msg.dmg, 1, 100, 20);
      if (!target || target.id === selfId) return;     // 每人独立，互为对手
      if (Date.now() - (target.hitAt||0) < 50) return;   // 防刷伤害
      target.hitAt = Date.now();
      // kill=true：第一人称狙击必杀，直接把目标血量清零
      if (msg.kill === true) target.hp = 0;
      else target.hp = Math.max(0, (target.hp==null?100:target.hp) - dmg);
      const hx = clampNum(msg.x, 0, GRID-1, target.x);
      const hz = clampNum(msg.z, 0, GRID-1, target.z);
      broadcastRaw({
        type:"hit", target:target.id, by:selfId, dmg, hp:target.hp, maxHp:target.maxHp==null?100:target.maxHp,
        x:hx, z:hz, yaw:Number(msg.yaw)||0,
      });
      if (target.hp <= 0){
        p.kills = (p.kills||0) + 1;
        target.deaths = (target.deaths||0) + 1;
        const sp = spawnPos();
        const hm = weaponHpMult(target.weapon);
        target.hp = 100 * hm;
        target.maxHp = 100 * hm;
        target.x = sp.x; target.z = sp.z;
        broadcastRaw({
          type:"ko", target:target.id, by:selfId,
          rx:target.x, rz:target.z,
          killerName:p.name, victimName:target.name,
        });
        broadcastState();
      }
    }
  });

  ws.on("close", ()=>{
    if (selfId){
      const p = players.get(selfId);
      if (p && p.inkCount > 0 && p.email !== "debug@local"){
        try { stm.addRecord.run(p.email, p.name, "c" + p.color, p.inkCount, Date.now()); } catch (e){ console.error("[db] 记录失败", e.message); }
      }
      players.delete(selfId);
      broadcastState();
    }
  });
});

server.listen(PORT, ()=>{
  console.log(`[splat] 服务已启动： http://0.0.0.0:${PORT}  (ws /ws)  store=${storeMode}  round=${ROUND_MS}ms`);
});
