'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 3008);
const HOST = '0.0.0.0';
const IS_CLOUD = Boolean(
  process.env.RENDER ||
  process.env.RAILWAY_ENVIRONMENT ||
  process.env.ZEABUR ||
  process.env.FLY_APP_NAME ||
  process.env.KOYEB_PUBLIC_DOMAIN ||
  process.env.CLOUD_MODE === '1'
);
const PUBLIC_DIR = path.join(__dirname, 'public');
const SKILLS_DATA = JSON.parse(fs.readFileSync(path.join(__dirname, 'skills.json'), 'utf8'));

// Skills that leave an ongoing reminder on the tabletop after being cast
const DURATION_EFFECT_TEMPLATES = {
  haoen: {
    scope: 'rounds',
    defaultTurns: 2,
    hint: '每名其他角色回合内首次使用非基本牌（锦囊/装备共限1次）时，发动者摸 1 牌',
  },
  jinchan: {
    scope: 'round',
    defaultTurns: 1,
    hint: '武将牌上扣置有「蝉」（免被观望/弃置/获得），发动者下回合开始收回',
  },
  bengcu: {
    scope: 'round',
    defaultTurns: 1,
    hint: '目标所有非锁定技失效，直到发动者下回合开始',
  },
  zhengsu: {
    scope: 'turn',
    defaultTurns: 1,
    hint: '回合结束时若未造成伤害，发动者失去 1 点体力',
  },
  liejun: {
    scope: 'turn',
    defaultTurns: 1,
    hint: '本回合对指定目标距离恒为 1，可额外出一张【杀】',
  },
  pozhen: {
    scope: 'turn',
    defaultTurns: 1,
    hint: '本回合目标防具失效，发动者对其下次伤害 +1',
  },
  shefu: {
    scope: 'turn',
    defaultTurns: 1,
    hint: '本回合伤害来源不能再指定发动者为牌的目标',
  },
  dianling: {
    scope: 'turn',
    defaultTurns: 1,
    hint: '即将进行额外回合（该额外回合内禁止使用特殊限定技）',
  },
};

function getSkillSet(setId) {
  const key = setId && SKILLS_DATA.skillSets[setId] ? setId : SKILLS_DATA.defaultSkillSet;
  return SKILLS_DATA.skillSets[key];
}

function getSkillsByIdForSet(setId) {
  const set = getSkillSet(setId);
  return Object.fromEntries(set.skills.map((s) => [s.id, s]));
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** @type {Map<string, any>} */
const rooms = new Map();

// ==================== Built-in Public HTTPS Tunnel (OpenSSH -> localhost.run) ====================
const tunnelState = {
  status: 'idle',
  url: null,
  error: null,
  provider: 'localhost.run',
  startedAt: null,
  proc: null,
};

function getPublicTunnelInfo() {
  return {
    status: tunnelState.status,
    url: tunnelState.url,
    error: tunnelState.error,
    provider: tunnelState.provider,
    startedAt: tunnelState.startedAt,
  };
}

function stripAnsi(str) {
  return String(str || '').replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
}

function broadcastTunnelUpdate() {
  const info = getPublicTunnelInfo();
  for (const room of rooms.values()) {
    for (const [clientId, client] of room.clients.entries()) {
      try {
        client.res.write(`event: tunnel\n`);
        client.res.write(`data: ${JSON.stringify(info)}\n\n`);
      } catch {
        room.clients.delete(clientId);
      }
    }
  }
}

function stopPublicTunnel() {
  if (tunnelState.proc) {
    try {
      tunnelState.proc.kill('SIGTERM');
    } catch {}
    tunnelState.proc = null;
  }
  tunnelState.status = 'idle';
  tunnelState.url = null;
  tunnelState.error = null;
  tunnelState.startedAt = null;
  broadcastTunnelUpdate();
  return getPublicTunnelInfo();
}

function startPublicTunnel() {
  if (tunnelState.status === 'running' && tunnelState.url) {
    return Promise.resolve(getPublicTunnelInfo());
  }
  if (tunnelState.proc) {
    try {
      tunnelState.proc.kill('SIGTERM');
    } catch {}
    tunnelState.proc = null;
  }

  tunnelState.status = 'starting';
  tunnelState.url = null;
  tunnelState.error = null;
  tunnelState.startedAt = null;
  broadcastTunnelUpdate();

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      broadcastTunnelUpdate();
      resolve(getPublicTunnelInfo());
    };

    const sshBin = process.platform === 'win32' ? 'ssh.exe' : 'ssh';
    const args = [
      '-T',
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=25',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'BatchMode=yes',
      '-R', `80:127.0.0.1:${PORT}`,
      'nokey@localhost.run',
    ];

    let proc;
    try {
      proc = spawn(sshBin, args, { windowsHide: true });
    } catch (err) {
      tunnelState.status = 'error';
      tunnelState.error = `启动 SSH 隧道失败：${err.message}`;
      return finish();
    }

    tunnelState.proc = proc;

    const timer = setTimeout(() => {
      if (tunnelState.status === 'starting') {
        tunnelState.status = 'error';
        tunnelState.error = '公网穿透连接超时，请确认本机已联网，或改用同 Wi-Fi / 手机热点局域网直连。';
        try {
          proc.kill('SIGTERM');
        } catch {}
        tunnelState.proc = null;
        finish();
      }
    }, 14000);

    const handleOutput = (chunk) => {
      const clean = stripAnsi(chunk.toString('utf8'));
      const match = clean.match(/https:\/\/[a-zA-Z0-9-]+\.(?:[a-zA-Z0-9-]+\.)?lhr\.life/);
      if (match && !tunnelState.url) {
        tunnelState.url = match[0];
        tunnelState.status = 'running';
        tunnelState.error = null;
        tunnelState.startedAt = Date.now();
        console.log(`[Public Tunnel] 已开启公网直连：${tunnelState.url}`);
        finish();
      }
    };

    proc.stdout.on('data', handleOutput);
    proc.stderr.on('data', handleOutput);

    proc.on('error', (err) => {
      if (tunnelState.proc === proc) {
        tunnelState.proc = null;
        tunnelState.status = 'error';
        tunnelState.url = null;
        tunnelState.error = `无法启动内置 OpenSSH：${err.message}`;
        finish();
      }
    });

    proc.on('exit', (code) => {
      if (tunnelState.proc === proc) {
        tunnelState.proc = null;
        const wasStarting = tunnelState.status === 'starting';
        tunnelState.url = null;
        if (wasStarting) {
          tunnelState.status = 'error';
          tunnelState.error = `公网隧道建立失败（退出码 ${code ?? 'unknown'}），请检查网络连接或改用局域网直连。`;
          finish();
        } else if (tunnelState.status === 'running') {
          tunnelState.status = 'idle';
          broadcastTunnelUpdate();
        }
      }
    });
  });
}

process.on('exit', () => {
  if (tunnelState.proc) {
    try {
      tunnelState.proc.kill('SIGTERM');
    } catch {}
  }
});
process.on('SIGINT', () => {
  stopPublicTunnel();
  process.exit(0);
});

// ==================== Helpers ====================
function randomId(bytes = 6) {
  return crypto.randomBytes(bytes).toString('hex');
}

function generateRoomCode() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const code = String(Math.floor(1000 + Math.random() * 9000));
    if (!rooms.has(code)) return code;
  }
  return String(Math.floor(100000 + Math.random() * 900000));
}

function getLanIps() {
  const interfaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    const lower = name.toLowerCase();
    const isVirtual =
      lower.includes('virtual') ||
      lower.includes('vmware') ||
      lower.includes('vbox') ||
      lower.includes('hyper-v') ||
      lower.includes('wsl') ||
      lower.includes('docker') ||
      lower.includes('loopback') ||
      lower.includes('tailscale') ||
      lower.includes('zerotier') ||
      lower.includes('clash') ||
      lower.includes('singbox') ||
      lower.includes('alijiasu') ||
      lower.includes('tun') ||
      lower.includes('tap');
    const isWifi =
      lower.includes('wi-fi') ||
      lower.includes('wifi') ||
      lower.includes('wlan') ||
      lower.includes('无线');
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue;
      if (addr.address.startsWith('198.18.')) continue;
      let score = 0;
      if (isWifi) score += 35;
      if (!isVirtual) score += 25;
      if (addr.address.startsWith('192.168.')) score += 18;
      else if (addr.address.startsWith('10.')) score += 12;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(addr.address)) score += 10;
      candidates.push({ name, address: addr.address, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

function shuffle(list) {
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Compute live seat distance between two living players under house rule:
 * base ring distance (living players only) + 1 global bonus!
 */
function computeSeatDistance(players, fromId, toId) {
  if (fromId === toId) return 0;
  const alivePlayers = players.filter((p) => p.alive);
  const idxA = alivePlayers.findIndex((p) => p.id === fromId);
  const idxB = alivePlayers.findIndex((p) => p.id === toId);
  if (idxA === -1 || idxB === -1) return null;
  const n = alivePlayers.length;
  const diff = Math.abs(idxA - idxB);
  const ringDist = Math.min(diff, n - diff);
  return ringDist + 1; // +1 global distance rule
}

function dealHandsForPlayers(players, settings) {
  const cardsPerPlayer = Math.max(1, Math.min(6, Number(settings.cardsPerPlayer || 4)));
  const maxPerCategory = Math.max(1, Math.min(4, Number(settings.maxPerCategory || 2)));
  const dealMode = settings.dealMode || 'independent';
  const disabledSet = new Set(Array.isArray(settings.disabledSkills) ? settings.disabledSkills : []);

  const rawSkills = getSkillSet(settings.skillSet).skills;
  let allSkills = rawSkills.filter((s) => !disabledSet.has(s.id));
  if (allSkills.length < cardsPerPlayer) {
    allSkills = rawSkills; // safety fallback if user disabled too many skills
  }

  const drawSingleHand = (pool, allowSameSkillDup) => {
    for (let attempt = 0; attempt < 260; attempt++) {
      const shuffled = shuffle(pool);
      const chosen = [];
      const catCounts = {};
      const skillCounts = {};
      for (const sk of shuffled) {
        if (chosen.length >= cardsPerPlayer) break;
        const cCount = catCounts[sk.category] || 0;
        const sCount = skillCounts[sk.id] || 0;
        if (cCount >= maxPerCategory) continue;
        if (!allowSameSkillDup && sCount >= 1) continue;
        if (allowSameSkillDup && sCount >= 2) continue;
        chosen.push(sk);
        catCounts[sk.category] = cCount + 1;
        skillCounts[sk.id] = sCount + 1;
      }
      if (chosen.length === cardsPerPlayer) return chosen;
    }
    return shuffle(allSkills).slice(0, cardsPerPlayer);
  };

  if (dealMode === 'shared_pool' && players.length * cardsPerPlayer <= allSkills.length * 2) {
    for (let globalTry = 0; globalTry < 150; globalTry++) {
      const deck = shuffle([...allSkills, ...allSkills]).map((sk, idx) => ({ sk, idx }));
      const usedIdx = new Set();
      const assignments = new Map();
      let ok = true;

      for (const player of players) {
        const chosen = [];
        const catCounts = {};
        const skillSet = new Set();
        for (const item of deck) {
          if (usedIdx.has(item.idx)) continue;
          if (chosen.length >= cardsPerPlayer) break;
          const cCount = catCounts[item.sk.category] || 0;
          if (cCount >= maxPerCategory) continue;
          if (skillSet.has(item.sk.id)) continue;
          chosen.push(item);
          catCounts[item.sk.category] = cCount + 1;
          skillSet.add(item.sk.id);
        }
        if (chosen.length < cardsPerPlayer) {
          ok = false;
          break;
        }
        chosen.forEach((item) => usedIdx.add(item.idx));
        assignments.set(player.id, chosen.map((item) => item.sk));
      }

      if (ok) return assignments;
    }
  }

  const assignments = new Map();
  const basePool = dealMode === 'allow_dup' ? [...allSkills, ...allSkills] : allSkills;
  for (const player of players) {
    assignments.set(player.id, drawSingleHand(basePool, dealMode === 'allow_dup'));
  }
  return assignments;
}

function makeCardInstances(skills) {
  return skills.map((sk, index) => ({
    cardId: randomId(4),
    skillId: sk.id,
    slotIndex: index,
    used: false,
    usedRound: null,
    usedAt: null,
  }));
}

function createRoom({ hostName, heroName, settings = {} }) {
  const code = generateRoomCode();
  const hostId = randomId(6);
  const hostToken = randomId(12);
  const skillSet =
    settings.skillSet && SKILLS_DATA.skillSets[settings.skillSet]
      ? settings.skillSet
      : SKILLS_DATA.defaultSkillSet;

  const room = {
    code,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    status: 'lobby',
    round: 1,
    hostId,
    firstPlayerId: null,
    settings: {
      skillSet,
      cardsPerPlayer: Math.max(2, Math.min(6, Number(settings.cardsPerPlayer || 4))),
      maxPerCategory: 2,
      maxUsePerRound: Math.max(1, Math.min(4, Number(settings.maxUsePerRound || 2))),
      dealMode: settings.dealMode || 'independent',
      allowAnyoneNextRound: settings.allowAnyoneNextRound !== false,
      disabledSkills: Array.isArray(settings.disabledSkills) ? settings.disabledSkills : [],
    },
    players: [
      {
        id: hostId,
        token: hostToken,
        name: hostName.trim().slice(0, 16) || '房主',
        heroName: (heroName || '').trim().slice(0, 16),
        seat: 1,
        hp: 5,
        maxHp: 5,
        alive: true,
        usedThisRound: 0,
        cards: [],
        connected: true,
        joinedAt: Date.now(),
      },
    ],
    activeEffects: [],
    logs: [
      {
        id: randomId(4),
        type: 'system',
        round: 1,
        text: `${hostName.trim() || '房主'} 创建了各自为战牌局（房号 ${code} · ${getSkillSet(skillSet).name}）`,
        timestamp: Date.now(),
      },
    ],
    lastAnnouncement: null,
    clients: new Map(),
  };

  rooms.set(code, room);
  return { room, playerId: hostId, playerToken: hostToken };
}

function detectWinner(room) {
  if (room.status !== 'playing' || room.players.length < 2) return null;
  const alive = room.players.filter((p) => p.alive);
  if (alive.length === 1) {
    return { id: alive[0].id, name: alive[0].name, heroName: alive[0].heroName };
  }
  return null;
}

function buildPlayerView(room, viewerPlayerId) {
  const viewer = room.players.find((p) => p.id === viewerPlayerId) || null;
  const skillsById = getSkillsByIdForSet(room.settings.skillSet);
  const aliveCount = room.players.filter((p) => p.alive).length;

  return {
    code: room.code,
    status: room.status,
    round: room.round,
    hostId: room.hostId,
    firstPlayerId: room.firstPlayerId,
    aliveCount,
    winner: detectWinner(room),
    settings: room.settings,
    serverTime: Date.now(),
    tunnel: IS_CLOUD ? { status: 'cloud', url: null, error: null } : getPublicTunnelInfo(),
    lastAnnouncement: room.lastAnnouncement,
    activeEffects: room.activeEffects,
    logs: room.logs.slice(-45),
    players: room.players.map((p) => {
      const isMe = p.id === viewerPlayerId;
      const activeCards = p.cards.filter((c) => !c.used);
      const usedCards = p.cards.filter((c) => c.used);
      return {
        id: p.id,
        name: p.name,
        heroName: p.heroName,
        seat: p.seat,
        hp: p.hp,
        maxHp: p.maxHp,
        alive: p.alive,
        isHost: p.id === room.hostId,
        isFirst: p.id === room.firstPlayerId,
        connected: p.connected,
        usedThisRound: p.usedThisRound,
        totalCards: p.cards.length,
        remainingCount: activeCards.length,
        usedCount: usedCards.length,
        distanceFromMe: viewer ? computeSeatDistance(room.players, viewer.id, p.id) : null,
        cards: isMe
          ? p.cards.map((c) => ({
              cardId: c.cardId,
              slotIndex: c.slotIndex,
              used: c.used,
              usedRound: c.usedRound,
              skill: skillsById[c.skillId] || null,
            }))
          : p.cards.map((c) => ({
              cardId: c.cardId,
              slotIndex: c.slotIndex,
              used: c.used,
              usedRound: c.usedRound,
              skill: c.used ? skillsById[c.skillId] || null : null,
            })),
      };
    }),
    me: viewer
      ? {
          id: viewer.id,
          name: viewer.name,
          isHost: viewer.id === room.hostId,
        }
      : null,
  };
}

function broadcastRoom(room, eventName = 'state', extraPayload = null) {
  room.updatedAt = Date.now();
  for (const [clientId, client] of room.clients.entries()) {
    try {
      const payload =
        eventName === 'state'
          ? buildPlayerView(room, client.playerId)
          : { ...extraPayload, state: buildPlayerView(room, client.playerId) };
      client.res.write(`event: ${eventName}\n`);
      client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      room.clients.delete(clientId);
    }
  }
}

function addLog(room, entry) {
  room.logs.push({
    id: randomId(4),
    round: room.round,
    timestamp: Date.now(),
    ...entry,
  });
  if (room.logs.length > 120) {
    room.logs = room.logs.slice(-120);
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 256) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function findPlayerByAuth(room, playerId, token) {
  if (!room || !playerId || !token) return null;
  return room.players.find((p) => p.id === playerId && p.token === token) || null;
}

function isLocalRequest(req) {
  const remote = req.socket?.remoteAddress || '';
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

const STATIC_WHITELIST = new Set([
  'index.html',
  'styles.css',
  'app.js',
  'qrcode.js',
  'manifest.json',
  'icon.svg',
]);

function serveStatic(req, res, pathname) {
  let relPath = pathname === '/' ? '/index.html' : pathname;
  relPath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const baseName = relPath.replace(/^[/\\]+/, '');
  const publicPath = path.join(PUBLIC_DIR, relPath);
  if (!publicPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  const sendFile = (targetPath) => {
    fs.readFile(targetPath, (err, content) => {
      if (err) {
        // Fallback: if user uploaded files flat to repo root on a tablet/phone
        if (targetPath === publicPath && STATIC_WHITELIST.has(baseName)) {
          return sendFile(path.join(__dirname, baseName));
        }
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not Found');
      }
      const ext = path.extname(targetPath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(content);
    });
  };

  sendFile(publicPath);
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  try {
    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        cloud: IS_CLOUD,
        rooms: rooms.size,
        uptimeSec: Math.round(process.uptime()),
      });
    }

    if (req.method === 'GET' && pathname === '/api/info') {
      const ips = IS_CLOUD ? [] : getLanIps();
      const primaryIp = ips[0]?.address || '127.0.0.1';
      return sendJson(res, 200, {
        port: PORT,
        isCloud: IS_CLOUD,
        primaryIp,
        lanUrl: IS_CLOUD ? null : `http://${primaryIp}:${PORT}`,
        ips,
        tunnel: IS_CLOUD ? { status: 'cloud', url: null, error: null } : getPublicTunnelInfo(),
        skillsData: SKILLS_DATA,
        activeRooms: rooms.size,
      });
    }

    if (req.method === 'GET' && pathname === '/api/tunnel') {
      return sendJson(res, 200, getPublicTunnelInfo());
    }

    if (req.method === 'POST' && pathname === '/api/tunnel/start') {
      const body = await parseBody(req);
      const room = body.code ? rooms.get(String(body.code).toUpperCase()) : null;
      const caller = room ? findPlayerByAuth(room, body.playerId, body.playerToken) : null;
      const authorized = isLocalRequest(req) || (caller && caller.id === room.hostId);
      if (!authorized) {
        return sendJson(res, 403, { error: '仅房主或运行服务的本机电脑可开启公网直连隧道' });
      }
      const info = await startPublicTunnel();
      return sendJson(res, info.status === 'error' ? 502 : 200, info);
    }

    if (req.method === 'POST' && pathname === '/api/tunnel/stop') {
      const body = await parseBody(req);
      const room = body.code ? rooms.get(String(body.code).toUpperCase()) : null;
      const caller = room ? findPlayerByAuth(room, body.playerId, body.playerToken) : null;
      const authorized = isLocalRequest(req) || (caller && caller.id === room.hostId);
      if (!authorized) {
        return sendJson(res, 403, { error: '仅房主或本机电脑可关闭公网直连隧道' });
      }
      return sendJson(res, 200, stopPublicTunnel());
    }

    if (req.method === 'POST' && pathname === '/api/rooms') {
      const body = await parseBody(req);
      const hostName = String(body.name || '').trim();
      if (!hostName) {
        return sendJson(res, 400, { error: '请输入你的昵称' });
      }
      const { room, playerId, playerToken } = createRoom({
        hostName,
        heroName: body.heroName,
        settings: body.settings || {},
      });
      return sendJson(res, 200, {
        code: room.code,
        playerId,
        playerToken,
        state: buildPlayerView(room, playerId),
      });
    }

    const roomMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)(?:\/(.*))?$/);
    if (roomMatch) {
      const code = roomMatch[1].toUpperCase();
      const sub = roomMatch[2] || '';
      const room = rooms.get(code);
      if (!room) {
        return sendJson(res, 404, { error: '房间不存在或已关闭，请核对房间号' });
      }
      const skillsById = getSkillsByIdForSet(room.settings.skillSet);

      if (req.method === 'POST' && sub === 'join') {
        const body = await parseBody(req);
        const name = String(body.name || '').trim().slice(0, 16);
        const heroName = String(body.heroName || '').trim().slice(0, 16);
        if (!name) {
          return sendJson(res, 400, { error: '请输入你的昵称' });
        }

        if (body.playerId && body.playerToken) {
          const existing = findPlayerByAuth(room, body.playerId, body.playerToken);
          if (existing) {
            existing.connected = true;
            if (name) existing.name = name;
            if (heroName !== undefined) existing.heroName = heroName;
            broadcastRoom(room);
            return sendJson(res, 200, {
              code: room.code,
              playerId: existing.id,
              playerToken: existing.token,
              state: buildPlayerView(room, existing.id),
            });
          }
        }

        if (room.players.length >= 12) {
          return sendJson(res, 400, { error: '房间人数已满（最多 12 人）' });
        }

        const playerId = randomId(6);
        const playerToken = randomId(12);
        const newPlayer = {
          id: playerId,
          token: playerToken,
          name,
          heroName,
          seat: room.players.length + 1,
          hp: 5,
          maxHp: 5,
          alive: true,
          usedThisRound: 0,
          cards: [],
          connected: true,
          joinedAt: Date.now(),
        };

        if (room.status === 'playing') {
          const dealt = dealHandsForPlayers([newPlayer], room.settings);
          newPlayer.cards = makeCardInstances(dealt.get(playerId) || []);
          addLog(room, {
            type: 'system',
            text: `${name} 中途加入牌局，已自动随机发放 ${newPlayer.cards.length} 个暗置限定技。`,
          });
        } else {
          addLog(room, {
            type: 'system',
            text: `${name} 加入了房间（${newPlayer.seat}号位）。`,
          });
        }

        room.players.push(newPlayer);
        broadcastRoom(room);
        return sendJson(res, 200, {
          code: room.code,
          playerId,
          playerToken,
          state: buildPlayerView(room, playerId),
        });
      }

      if (req.method === 'GET' && sub === 'state') {
        const playerId = urlObj.searchParams.get('playerId');
        const token = urlObj.searchParams.get('token');
        const player = findPlayerByAuth(room, playerId, token);
        if (!player) {
          return sendJson(res, 401, { error: '身份凭证失效，请重新加入房间' });
        }
        return sendJson(res, 200, { state: buildPlayerView(room, player.id) });
      }

      if (req.method === 'GET' && sub === 'events') {
        const playerId = urlObj.searchParams.get('playerId');
        const token = urlObj.searchParams.get('token');
        const player = findPlayerByAuth(room, playerId, token);
        if (!player) {
          res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('Unauthorized');
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        const clientId = randomId(6);
        room.clients.set(clientId, { res, playerId: player.id });
        if (!player.connected) {
          player.connected = true;
          broadcastRoom(room);
        } else {
          res.write(`event: state\n`);
          res.write(`data: ${JSON.stringify(buildPlayerView(room, player.id))}\n\n`);
        }

        const heartbeat = setInterval(() => {
          try {
            res.write(`: ping ${Date.now()}\n\n`);
          } catch {
            clearInterval(heartbeat);
          }
        }, 15000);

        req.on('close', () => {
          clearInterval(heartbeat);
          room.clients.delete(clientId);
          const stillHasClient = Array.from(room.clients.values()).some(
            (c) => c.playerId === player.id
          );
          if (!stillHasClient) {
            player.connected = false;
            broadcastRoom(room);
          }
        });
        return;
      }

      if (req.method === 'POST') {
        const body = await parseBody(req);
        const player = findPlayerByAuth(room, body.playerId, body.playerToken);
        if (!player) {
          return sendJson(res, 401, { error: '身份校验失败，请重新加入房间' });
        }

        if (sub === 'settings') {
          if (player.id !== room.hostId) {
            return sendJson(res, 403, { error: '仅房主可修改房间规则' });
          }
          if (body.skillSet && SKILLS_DATA.skillSets[body.skillSet]) {
            room.settings.skillSet = body.skillSet;
            room.settings.disabledSkills = [];
          }
          if (body.dealMode && ['independent', 'shared_pool', 'allow_dup'].includes(body.dealMode)) {
            room.settings.dealMode = body.dealMode;
          }
          if (typeof body.cardsPerPlayer === 'number') {
            room.settings.cardsPerPlayer = Math.max(2, Math.min(6, Math.round(body.cardsPerPlayer)));
          }
          if (typeof body.maxUsePerRound === 'number') {
            room.settings.maxUsePerRound = Math.max(1, Math.min(4, Math.round(body.maxUsePerRound)));
          }
          if (Array.isArray(body.disabledSkills)) {
            room.settings.disabledSkills = body.disabledSkills.map(String);
          }
          if (typeof body.allowAnyoneNextRound === 'boolean') {
            room.settings.allowAnyoneNextRound = body.allowAnyoneNextRound;
          }
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true, state: buildPlayerView(room, player.id) });
        }

        // Reorder seats in lobby (host only) so distance ring matches physical table
        if (sub === 'reorder') {
          if (player.id !== room.hostId) {
            return sendJson(res, 403, { error: '仅房主可调整座次顺序' });
          }
          const idx = room.players.findIndex((p) => p.id === body.targetPlayerId);
          const dir = body.direction === 'up' ? -1 : 1;
          const nextIdx = idx + dir;
          if (idx === -1 || nextIdx < 0 || nextIdx >= room.players.length) {
            return sendJson(res, 400, { error: '无法移动该座次' });
          }
          [room.players[idx], room.players[nextIdx]] = [room.players[nextIdx], room.players[idx]];
          room.players.forEach((p, i) => {
            p.seat = i + 1;
          });
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true, state: buildPlayerView(room, player.id) });
        }

        // Randomly pick first player (starting turn)
        if (sub === 'random-first') {
          const pool = room.players.filter((p) => p.alive);
          const list = pool.length > 0 ? pool : room.players;
          const picked = list[Math.floor(Math.random() * list.length)];
          room.firstPlayerId = picked.id;
          addLog(room, {
            type: 'round',
            text: `【抽签定先手】本局先手角色：${picked.seat}号位 ${picked.name}${picked.heroName ? `（${picked.heroName}）` : ''}！`,
          });
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true, firstPlayer: picked.name, state: buildPlayerView(room, player.id) });
        }

        if (sub === 'start') {
          if (player.id !== room.hostId) {
            return sendJson(res, 403, { error: '仅房主可发牌开局' });
          }
          const isRestart = room.status === 'playing';
          room.status = 'playing';
          room.round = 1;
          room.lastAnnouncement = null;
          room.activeEffects = [];
          const hands = dealHandsForPlayers(room.players, room.settings);
          for (const p of room.players) {
            p.usedThisRound = 0;
            p.alive = true;
            p.hp = p.maxHp;
            p.cards = makeCardInstances(hands.get(p.id) || []);
          }
          const setName = getSkillSet(room.settings.skillSet).name;
          addLog(room, {
            type: 'round',
            text: isRestart
              ? `【新一局开始 · ${setName}】已为全员重新随机发放 ${room.settings.cardsPerPlayer} 个暗置限定技，当前第 1 轮。`
              : `【乱斗开局 · ${setName}】已为全员随机发放 ${room.settings.cardsPerPlayer} 个暗置限定技（各自为战 · 体力上限 +1 · 距离 +1 · 每轮限用 ${room.settings.maxUsePerRound} 技）。`,
          });
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true, state: buildPlayerView(room, player.id) });
        }

        if (sub === 'use-card') {
          if (room.status !== 'playing') {
            return sendJson(res, 400, { error: '对局尚未开始' });
          }
          const card = player.cards.find((c) => c.cardId === body.cardId);
          if (!card) {
            return sendJson(res, 404, { error: '未找到该技能卡' });
          }
          if (card.used) {
            return sendJson(res, 400, { error: '该限定技已发动并消失' });
          }
          if (player.usedThisRound >= room.settings.maxUsePerRound) {
            return sendJson(res, 400, {
              error: `本轮已发动 ${player.usedThisRound}/${room.settings.maxUsePerRound} 个限定技，请等待进入下一轮`,
            });
          }

          card.used = true;
          card.usedRound = room.round;
          card.usedAt = Date.now();
          player.usedThisRound += 1;

          const skill = skillsById[card.skillId];
          const category = SKILLS_DATA.categories[skill.category];
          const announcement = {
            id: randomId(4),
            playerId: player.id,
            playerName: player.name,
            heroName: player.heroName,
            cardId: card.cardId,
            skill,
            category,
            round: room.round,
            usedThisRound: player.usedThisRound,
            timestamp: Date.now(),
          };
          room.lastAnnouncement = announcement;

          // Auto-pin duration reminder on the tabletop if applicable
          const tpl = DURATION_EFFECT_TEMPLATES[skill.id];
          if (tpl) {
            room.activeEffects.push({
              id: randomId(4),
              cardId: card.cardId,
              playerId: player.id,
              playerName: player.name,
              skillId: skill.id,
              skillName: skill.name,
              categoryId: skill.category,
              scope: tpl.scope,
              remainingTurns: tpl.defaultTurns,
              hint: tpl.hint,
              createdRound: room.round,
              createdAt: Date.now(),
            });
          }

          addLog(room, {
            type: 'skill',
            playerId: player.id,
            playerName: player.name,
            heroName: player.heroName,
            cardId: card.cardId,
            skillId: skill.id,
            skillName: skill.name,
            categoryId: skill.category,
            categoryName: category.name,
            text: `${player.name}${player.heroName ? `(${player.heroName})` : ''} 发动了${category.name}【${skill.name}】`,
            description: skill.description,
          });

          broadcastRoom(room, 'skill_used', { announcement });
          return sendJson(res, 200, {
            ok: true,
            announcement,
            state: buildPlayerView(room, player.id),
          });
        }

        // Manage pinned active tabletop effects (dismiss or adjust turn counter)
        if (sub === 'effects/update') {
          const effIdx = room.activeEffects.findIndex((e) => e.id === body.effectId);
          if (effIdx === -1) {
            return sendJson(res, 404, { error: '该状态提示已清除' });
          }
          if (body.action === 'dismiss') {
            room.activeEffects.splice(effIdx, 1);
          } else if (body.action === 'delta') {
            const eff = room.activeEffects[effIdx];
            eff.remainingTurns = Math.max(0, (eff.remainingTurns || 1) + Number(body.delta || -1));
            if (eff.remainingTurns === 0) {
              room.activeEffects.splice(effIdx, 1);
            }
          }
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true, state: buildPlayerView(room, player.id) });
        }

        if (sub === 'undo-card') {
          const targetPlayer = room.players.find((p) => p.id === (body.targetPlayerId || player.id));
          if (!targetPlayer) {
            return sendJson(res, 404, { error: '未找到目标玩家' });
          }
          if (targetPlayer.id !== player.id && player.id !== room.hostId) {
            return sendJson(res, 403, { error: '仅本人或房主可撤回误触' });
          }
          const card = targetPlayer.cards.find((c) => c.cardId === body.cardId);
          if (!card || !card.used) {
            return sendJson(res, 400, { error: '该技能卡当前无法撤回' });
          }
          const wasSameRound = card.usedRound === room.round;
          card.used = false;
          card.usedRound = null;
          card.usedAt = null;
          if (wasSameRound && targetPlayer.usedThisRound > 0) {
            targetPlayer.usedThisRound -= 1;
          }
          room.activeEffects = room.activeEffects.filter((e) => e.cardId !== card.cardId);
          const skill = skillsById[card.skillId];
          addLog(room, {
            type: 'system',
            text: `${player.name} 撤回了 ${targetPlayer.name} 对【${skill.name}】的发动（已恢复为暗置状态）。`,
          });
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true, state: buildPlayerView(room, player.id) });
        }

        if (sub === 'next-round') {
          if (player.id !== room.hostId && !room.settings.allowAnyoneNextRound) {
            return sendJson(res, 403, { error: '当前房间仅允许房主推进下一轮' });
          }
          room.round += 1;
          for (const p of room.players) {
            p.usedThisRound = 0;
          }
          // Auto-clear single-turn effects; keep multi-round effects (like 浩恩/崩殂) for manual confirm
          room.activeEffects = room.activeEffects.filter((e) => e.scope !== 'turn');

          addLog(room, {
            type: 'round',
            text: `—— ${player.name} 开启了第 ${room.round} 轮（全员本轮技能使用次数已重置为 0/${room.settings.maxUsePerRound}）——`,
          });
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true, state: buildPlayerView(room, player.id) });
        }

        if (sub === 'profile') {
          const target =
            body.targetPlayerId && player.id === room.hostId
              ? room.players.find((p) => p.id === body.targetPlayerId) || player
              : player;
          const wasAlive = target.alive;
          if (typeof body.heroName === 'string') {
            target.heroName = body.heroName.trim().slice(0, 16);
          }
          if (typeof body.name === 'string' && body.name.trim()) {
            target.name = body.name.trim().slice(0, 16);
          }
          if (typeof body.maxHp === 'number') {
            target.maxHp = Math.max(1, Math.min(12, Math.round(body.maxHp)));
            if (target.hp > target.maxHp) target.hp = target.maxHp;
          }
          if (typeof body.hp === 'number') {
            target.hp = Math.max(0, Math.min(target.maxHp, Math.round(body.hp)));
            target.alive = target.hp > 0;
          }
          if (typeof body.alive === 'boolean') {
            target.alive = body.alive;
            if (!target.alive) target.hp = 0;
            else if (target.hp === 0) target.hp = 1;
          }
          if (wasAlive && !target.alive) {
            addLog(room, {
              type: 'system',
              text: `【阵亡】${target.seat}号位 ${target.name} 已出局，其余角色座次距离已自动重算。`,
            });
            const winner = detectWinner(room);
            if (winner) {
              addLog(room, {
                type: 'round',
                text: `🏆 【大乱斗吃鸡】恭喜 ${winner.name}${winner.heroName ? `（${winner.heroName}）` : ''} 笑到最后，赢得本局胜利！`,
              });
            }
          } else if (!wasAlive && target.alive) {
            addLog(room, {
              type: 'system',
              text: `${target.seat}号位 ${target.name} 重回战场，座次距离已重新计算。`,
            });
          }
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true, state: buildPlayerView(room, player.id) });
        }

        if (sub === 'kick') {
          if (player.id !== room.hostId) {
            return sendJson(res, 403, { error: '仅房主可移除玩家' });
          }
          const idx = room.players.findIndex((p) => p.id === body.targetPlayerId);
          if (idx === -1 || room.players[idx].id === room.hostId) {
            return sendJson(res, 400, { error: '无法移除该玩家' });
          }
          const [removed] = room.players.splice(idx, 1);
          room.players.forEach((p, i) => {
            p.seat = i + 1;
          });
          addLog(room, {
            type: 'system',
            text: `房主移除了玩家 ${removed.name}。`,
          });
          broadcastRoom(room);
          return sendJson(res, 200, { ok: true, state: buildPlayerView(room, player.id) });
        }
      }
    }

    if (req.method === 'GET') {
      return serveStatic(req, res, pathname);
    }

    res.writeHead(405);
    res.end('Method Not Allowed');
  } catch (err) {
    console.error('[Server Error]', err);
    sendJson(res, 500, { error: err.message || '服务器内部错误' });
  }
});

setInterval(() => {
  const cutoff = Date.now() - 12 * 3600 * 1000;
  for (const [code, room] of rooms.entries()) {
    if (room.updatedAt < cutoff && room.clients.size === 0) {
      rooms.delete(code);
    }
  }
}, 30 * 60 * 1000);

server.listen(PORT, HOST, () => {
  const ips = IS_CLOUD ? [] : getLanIps();
  const primary = ips[0]?.address || '127.0.0.1';
  console.log('======================================================');
  console.log('  三国杀 · 限定奇谋 v3.0（乱斗 20 技 · 距离实时算 · 状态追踪）');
  console.log('======================================================');
  if (IS_CLOUD) {
    console.log(`  云端运行模式已开启，监听端口：${PORT}`);
  } else {
    console.log(`  本机访问：http://localhost:${PORT}`);
    console.log(`  局域网直连（同 Wi-Fi / 热点）：`);
    if (ips.length > 0) {
      ips.forEach((item, idx) => {
        const tag = idx === 0 ? ' [推荐]' : '';
        console.log(`    -> http://${item.address}:${PORT}  (${item.name})${tag}`);
      });
    } else {
      console.log(`    -> http://${primary}:${PORT}`);
    }
  }
  console.log('======================================================');
});
