/**
 * 喷射战士 · 2.5D Web 复刻后端
 * 零额外依赖（仅 ws）：HTTP 账号接口 + WebSocket 联机涂地
 *
 * 启动：PORT=3032 node server.js
 * 数据：data/users.json（最简 JSON 库）
 *
 * 账号接口（JSON）
 *   POST /api/register  {username,email,password}
 *   POST /api/verify   {email,code}
 *   POST /api/login    {account,password}
 *   GET  /api/me?token=
 *
 * 邮件：未配置 SMTP 环境变量时，验证码随 devCode 返回（开发模式）；
 *       配置 SPLAT_SMTP_HOST/PORT/USER/PASS/FROM 后走真实发信。
 *
 * WS 协议
 *   C→S {type:"auth", token}
 *   C→S {type:"move", x,z,rot,action}
 *   C→S {type:"ink", gx,gz}
 *   S→C {type:"state", selfId, players, grid, scores, teams}
 *   S→C {type:"ink", gx,gz,team}
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const tls = require("tls");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3032;
const DATA_DIR = path.join(__dirname, "data");
const USERS_FILE = path.join(DATA_DIR, "users.json");

const GRID = 100;                 // 场地网格 GRID x GRID
const TEAM_A = "A", TEAM_B = "B";

/* ---------------- 账号库（JSON 最简存储） ---------------- */
function loadUsers(){
  try { return JSON.parse(fs.readFileSync(USERS_FILE, "utf8")); }
  catch { return {}; }
}
function saveUsers(users){
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}
function scrypt(pw, salt){
  return crypto.scryptSync(pw, salt, 32).toString("hex");
}
function randHex(n){ return crypto.randomBytes(n).toString("hex"); }
function code6(){ return String(Math.floor(100000 + Math.random()*900000)); }

// 内存会话：token -> email
const sessions = new Map();

/* ---------------- 内存对局状态 ---------------- */
const players = new Map();       // id -> {id, name, email, team, x,z,rot,action,ws}
let grid = new Array(GRID*GRID).fill(null);

function countScores(){
  let a=0,b=0;
  for (const c of grid){ if(c===TEAM_A)a++; else if(c===TEAM_B)b++; }
  return { A:a, B:b, total: GRID*GRID };
}
function playerSnapshot(p){
  return { id:p.id, name:p.name, team:p.team, x:p.x, z:p.z, rot:p.rot, action:p.action||"idle" };
}
function broadcastState(includeGrid){
  const msg = {
    type:"state",
    players:[...players.values()].map(playerSnapshot),
    scores:countScores(),
  };
  if (includeGrid) msg.grid = grid;
  wss.clients.forEach(c=>{ if(c.readyState===1) c.send(JSON.stringify(msg)); });
}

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
  // CORS 预检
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
    const users = loadUsers();
    if (users[mail]) return sendJSON(res, 409, { ok:false, error:"该邮箱已注册" });
    if (Object.values(users).some(u=>u.username===uname))
      return sendJSON(res, 409, { ok:false, error:"昵称已被占用" });

    const salt = randHex(8);
    const code = code6();
    users[mail] = {
      username:uname, email:mail, salt,
      passHash:scrypt(pw, salt),
      verified:false, code, codeExpire:Date.now()+10*60*1000,
      createdAt:Date.now(),
    };
    saveUsers(users);
    const mailed = await sendMail(mail, "喷射战士 邮箱验证", `你的验证码是 ${code}，10 分钟内有效。`);
    // 发信成功不回传验证码；失败时回传前端兜底，便于完成验证
    return sendJSON(res, 200, { ok:true, needVerify:true, devCode: mailed ? undefined : code, email:mail });
  }

  if (req.method === "POST" && url.pathname === "/api/verify"){
    const { email, code } = await readBody(req);
    const mail = String(email||"").trim().toLowerCase();
    const users = loadUsers();
    const u = users[mail];
    if (!u) return sendJSON(res, 404, { ok:false, error:"账号不存在" });
    if (u.verified) return sendJSON(res, 200, { ok:true, verified:true });
    if (!u.code || Date.now() > u.codeExpire || String(code) !== u.code)
      return sendJSON(res, 400, { ok:false, error:"验证码错误或已过期" });
    u.verified = true; u.code = null; u.codeExpire = 0;
    saveUsers(users);
    return sendJSON(res, 200, { ok:true, verified:true });
  }

  if (req.method === "POST" && url.pathname === "/api/login"){
    const { account, password } = await readBody(req);
    const acc = String(account||"").trim().toLowerCase();
    const pw = String(password||"");
    const users = loadUsers();
    const u = users[acc] || Object.values(users).find(x=>x.username.toLowerCase()===acc);
    if (!u || scrypt(pw, u.salt) !== u.passHash)
      return sendJSON(res, 401, { ok:false, error:"账号或密码错误" });
    if (!u.verified) return sendJSON(res, 403, { ok:false, needVerify:true, error:"邮箱尚未验证", email:u.email });
    const token = randHex(24);
    sessions.set(token, u.email);
    return sendJSON(res, 200, { ok:true, token, username:u.username, email:u.email });
  }

  if (req.method === "GET" && url.pathname === "/api/me"){
    const token = url.searchParams.get("token");
    const email = sessions.get(token);
    if (!email) return sendJSON(res, 401, { ok:false, error:"未登录" });
    const u = loadUsers()[email];
    if (!u) return sendJSON(res, 401, { ok:false, error:"账号不存在" });
    return sendJSON(res, 200, { ok:true, username:u.username, email:u.email });
  }

  sendJSON(res, 404, { ok:false, error:"not found" });
});

/* ---------------- WebSocket 联机 ---------------- */
const wss = new WebSocketServer({ server, path:"/ws" });

function teamBalance(){
  const a=[...players.values()].filter(p=>p.team===TEAM_A).length;
  const b=players.size-a;
  return a<=b ? TEAM_A : TEAM_B;
}

wss.on("connection", (ws)=>{
  let selfId = null;
  let email = null;

  ws.on("message", async (raw)=>{
    let msg; try{ msg=JSON.parse(raw); }catch{ return; }

    if (msg.type === "auth"){
      const em = sessions.get(msg.token);
      if (!em){ ws.send(JSON.stringify({type:"error", error:"登录已失效"})); return; }
      const u = loadUsers()[em];
      if (!u) return;
      email = em;
      selfId = "p" + crypto.randomBytes(4).toString("hex");
      players.set(selfId, {
        id:selfId, name:u.username, email:em,
        team:teamBalance(),
        x:GRID/2 + (Math.random()*10-5), z:GRID/2 + (Math.random()*10-5), rot:0, action:"idle", ws,
      });
      ws.send(JSON.stringify({ type:"self", id:selfId }));
      broadcastState(true);
      return;
    }

    if (!selfId) return;
    const p = players.get(selfId);
    if (!p) return;

    if (msg.type === "move"){
      p.x = Number(msg.x)||0; p.z = Number(msg.z)||0;
      p.rot = Number(msg.rot)||0; p.action = msg.action||"idle";
      broadcastState(false);
    } else if (msg.type === "ink"){
      const gx = Math.max(0, Math.min(GRID-1, Math.floor(Number(msg.gx))));
      const gz = Math.max(0, Math.min(GRID-1, Math.floor(Number(msg.gz))));
      grid[gz*GRID+gx] = p.team;
      const out = JSON.stringify({ type:"ink", gx, gz, team:p.team });
      wss.clients.forEach(c=>{ if(c.readyState===1) c.send(out); });
    }
  });

  ws.on("close", ()=>{
    if (selfId){ players.delete(selfId); broadcastState(false); }
  });
});

server.listen(PORT, ()=>{
  console.log(`[splat] 服务已启动： http://0.0.0.0:${PORT}  (ws /ws)`);
});
