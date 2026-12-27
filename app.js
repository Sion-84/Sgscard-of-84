(function () {
  'use strict';

  const SESSION_KEY = 'sgs_skill_table_session_v2';
  const NICKNAME_KEY = 'sgs_skill_table_nickname_v2';
  const SOUND_KEY = 'sgs_skill_table_sound_v1';

  const appState = {
    mode: 'online', // 'online' | 'passplay'
    serverInfo: null,
    selectedIp: null,
    inviteChannel: 'lan', // 'lan' | 'public'
    tunnel: { status: 'idle', url: null, error: null },
    session: null, // { code, playerId, playerToken }
    room: null,
    eventSource: null,
    fallbackPollTimer: null,
    flippedCards: new Set(),
    confirmingCardId: null,
    vanishingCards: new Set(),
    lastBannerId: null,
    bannerTimer: null,
    soundEnabled: localStorage.getItem(SOUND_KEY) !== '0',
    codexSet: 'balanced_20',
    codexFilter: 'all',
  };

  // ==================== Web Audio Tabletop SFX ====================
  let audioCtx = null;
  function getAudioCtx() {
    if (!appState.soundEnabled) return null;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  function playSfx(type) {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;

    if (type === 'flip') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(320, now);
      osc.frequency.exponentialRampToValueAtTime(580, now + 0.08);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.12);
    } else if (type === 'hide') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(460, now);
      osc.frequency.exponentialRampToValueAtTime(240, now + 0.08);
      gain.gain.setValueAtTime(0.07, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.11);
    } else if (type === 'cast') {
      [261.6, 392.0, 523.25].forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = idx === 0 ? 'sine' : 'triangle';
        osc.frequency.setValueAtTime(freq, now + idx * 0.03);
        gain.gain.setValueAtTime(0.09 / (idx + 1), now + idx * 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.72);
        osc.connect(gain).connect(ctx.destination);
        osc.start(now + idx * 0.03);
        osc.stop(now + 0.75);
      });
    } else if (type === 'round') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.exponentialRampToValueAtTime(660, now + 0.18);
      gain.gain.setValueAtTime(0.09, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.35);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.38);
    }
  }

  // ==================== Helpers ====================
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function highlightSkillDesc(text) {
    const safe = escapeHtml(text);
    return safe
      .replace(/(【[^】]+】)/g, '<span class="kw-card">$1</span>')
      .replace(
        /(火焰伤害|额外回合|拼点|重铸|判定|无距离限制|立即结束当前阶段|回复一点体力|回复 X 点体力|回复等量体力|防具失效|伤害 \+1|伤害 -1|无需弃牌|交换所有手牌|目标转移|扣置于武将牌上|非基本牌|观看牌堆顶 5 张牌)/g,
        '<strong>$1</strong>'
      );
  }

  function formatTime(ts) {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  function showToast(msg, isError = false) {
    const container = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast${isError ? ' error' : ''}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 2800);
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function getSkillSetData(setId) {
    const sets = appState.serverInfo?.skillsData?.skillSets;
    if (!sets) return { id: 'balanced_20', name: '乱斗完全体（20 技）', summary: '', skills: [] };
    const key = setId && sets[setId] ? setId : appState.serverInfo.skillsData.defaultSkillSet || 'balanced_20';
    return sets[key];
  }

  function getCategoryInfo(catId) {
    return (
      appState.serverInfo?.skillsData?.categories?.[catId] || {
        id: catId,
        name: '限定技',
        seal: '秘',
        timing: '限定',
      }
    );
  }

  function isCloudDeployment() {
    if (appState.serverInfo?.isCloud) return true;
    const h = window.location.hostname;
    if (!h || h === 'localhost' || h === '127.0.0.1') return false;
    if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
    // Public domain (Render, Zeabur, Fly, lhr.life, custom domain)
    return true;
  }

  function getLanJoinUrl(roomCode) {
    if (isCloudDeployment()) {
      return `${window.location.origin}/?room=${encodeURIComponent(roomCode)}`;
    }
    const port = appState.serverInfo?.port || window.location.port || '3008';
    const hostIp = appState.selectedIp || appState.serverInfo?.primaryIp;
    const isLocalHost =
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1';
    const base =
      isLocalHost && hostIp && hostIp !== '127.0.0.1'
        ? `http://${hostIp}:${port}`
        : window.location.origin;
    return `${base}/?room=${encodeURIComponent(roomCode)}`;
  }

  function getActiveJoinUrl(roomCode, forceChannel) {
    if (isCloudDeployment()) {
      return `${window.location.origin}/?room=${encodeURIComponent(roomCode)}`;
    }
    const ch = forceChannel || appState.inviteChannel;
    if (ch === 'public' && appState.tunnel?.status === 'running' && appState.tunnel?.url) {
      return `${appState.tunnel.url}/?room=${encodeURIComponent(roomCode)}`;
    }
    return getLanJoinUrl(roomCode);
  }

  function copyText(text, label = '联机链接已复制，快发给好友微信吧') {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => showToast(label),
        () => fallbackCopy(text, label)
      );
    } else {
      fallbackCopy(text, label);
    }
  }

  function fallbackCopy(text, label) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast(label);
    } catch {
      showToast('请手动长按复制上方链接', true);
    }
    ta.remove();
  }

  function saveSession(session) {
    appState.session = session;
    if (session) {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } else {
      localStorage.removeItem(SESSION_KEY);
    }
  }

  function loadSavedSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function saveLastNickname(name) {
    if (name && name.trim()) {
      localStorage.setItem(NICKNAME_KEY, name.trim().slice(0, 16));
    }
  }

  function loadLastNickname() {
    return localStorage.getItem(NICKNAME_KEY) || '';
  }

  // ==================== View & Modals ====================
  function showView(viewId) {
    document.querySelectorAll('.view').forEach((el) => {
      el.classList.toggle('active', el.id === viewId);
    });
  }

  function openModal(id) {
    $(id).classList.remove('hidden');
  }

  function closeModal(id) {
    $(id).classList.add('hidden');
  }

  function updateSoundIcon() {
    $('btn-toggle-sound').textContent = appState.soundEnabled ? '🔊' : '🔇';
  }

  // ==================== Public Tunnel Controls ====================
  function applyTunnelInfo(info) {
    if (!info) return;
    appState.tunnel = info;
    if (info.status === 'running' && info.url) {
      appState.inviteChannel = 'public';
    } else if (info.status === 'idle' && appState.inviteChannel === 'public') {
      appState.inviteChannel = 'lan';
    }
    renderInvitePanels();
  }

  async function togglePublicTunnel(start) {
    const btnLobby = $('btn-lobby-tunnel');
    const btnStartModal = $('btn-modal-start-tunnel');
    btnLobby.disabled = true;
    btnStartModal.disabled = true;

    try {
      const payload = appState.session
        ? {
            code: appState.session.code,
            playerId: appState.session.playerId,
            playerToken: appState.session.playerToken,
          }
        : {};
      if (start) {
        btnLobby.textContent = '连接中…';
        btnStartModal.textContent = '正在建立加密通道…';
        showToast('正在开启公网直连隧道（约 2～4 秒）…');
        const info = await api('/api/tunnel/start', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        applyTunnelInfo(info);
        if (info.status === 'running') {
          showToast('公网直连已开启！好友用 5G / 任意 Wi-Fi 均可扫码直连');
        }
      } else {
        const info = await api('/api/tunnel/stop', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        applyTunnelInfo(info);
        showToast('已关闭公网隧道，切回纯局域网直连');
      }
    } catch (err) {
      showToast(err.message, true);
      appState.tunnel = { status: 'error', url: null, error: err.message };
      renderInvitePanels();
    } finally {
      btnLobby.disabled = false;
      btnStartModal.disabled = false;
    }
  }

  function renderQrInto(containerEl, urlTextEl, url) {
    urlTextEl.textContent = url;
    if (window.OfflineQR) {
      containerEl.innerHTML = window.OfflineQR.toSvg(url, { margin: 3 });
    }
  }

  function renderInvitePanels() {
    if (!appState.room || appState.mode !== 'online') return;
    const code = appState.room.code;
    const isCloud = isCloudDeployment();
    const t = appState.tunnel || { status: 'idle', url: null };
    const isPublicRunning = t.status === 'running' && Boolean(t.url);
    const isHost = Boolean(appState.room.me?.isHost);

    // Cloud deployment mode: permanent HTTPS URL already live, hide local tunnel/LAN chrome!
    const lobbyTunnelBar = document.querySelector('.tunnel-bar');
    const modalChannelTabs = document.querySelector('.conn-channel-tabs');

    if (isCloud) {
      const cloudUrl = `${window.location.origin}/?room=${encodeURIComponent(code)}`;
      if (lobbyTunnelBar) lobbyTunnelBar.classList.add('hidden');
      if (modalChannelTabs) modalChannelTabs.classList.add('hidden');
      $('modal-tunnel-panel').classList.add('hidden');
      $('modal-ip-switcher').classList.add('hidden');

      const lobbyBadge = $('lobby-channel-badge');
      lobbyBadge.textContent = '云端永久联机';
      lobbyBadge.className = 'channel-badge public';
      $('lobby-qr-tip').innerHTML = `云端永久联机已就绪！好友用 4G/5G 或任意 Wi-Fi 扫码即可直接进入房间 <strong>${escapeHtml(code)}</strong>。`;
      renderQrInto($('lobby-qr-box'), $('lobby-join-url'), cloudUrl);

      $('modal-qr-code').textContent = `#${code}`;
      renderQrInto($('modal-qr-box'), $('modal-qr-url'), cloudUrl);
      $('modal-qr-note').innerHTML =
        '当前运行在<strong>云端永久服务器</strong>上：好友无需连同一 Wi-Fi，微信扫码或直接点开链接即可跨网加入。';
      return;
    }

    if (lobbyTunnelBar) lobbyTunnelBar.classList.remove('hidden');
    if (modalChannelTabs) modalChannelTabs.classList.remove('hidden');

    // 1. Lobby QR Panel (Local mode)
    const lobbyBadge = $('lobby-channel-badge');
    const lobbyBtn = $('btn-lobby-tunnel');
    if (isPublicRunning) {
      lobbyBadge.textContent = '公网直连中';
      lobbyBadge.className = 'channel-badge public';
      $('lobby-tunnel-title').textContent = '公网 HTTPS 通道已开启';
      $('lobby-tunnel-sub').textContent = '无视校园网隔离与防火墙，好友用手机流量扫码即可入座';
      lobbyBtn.textContent = '关闭公网隧道';
      lobbyBtn.className = 'btn btn-danger-outline btn-xs';
      lobbyBtn.classList.toggle('hidden', !isHost);
      $('lobby-qr-tip').innerHTML = `公网二维码已就绪！好友微信或相机扫码即可进入房间 <strong>${escapeHtml(code)}</strong>（无需同一 Wi-Fi）。`;
    } else {
      lobbyBadge.textContent = '局域网直连';
      lobbyBadge.className = 'channel-badge lan';
      $('lobby-tunnel-title').textContent = '校园网隔离 / 好友用 5G 流量？';
      $('lobby-tunnel-sub').textContent =
        t.status === 'error' && t.error
          ? t.error
          : '一键生成公网 HTTPS 链接，无需同 Wi-Fi，微信直开';
      lobbyBtn.textContent = t.status === 'starting' ? '连接中…' : '一键开启公网链接';
      lobbyBtn.className = 'btn btn-gold btn-xs';
      lobbyBtn.classList.toggle('hidden', !isHost);
      $('lobby-qr-tip').innerHTML = `同 Wi-Fi / 热点下好友扫码进入房间 <strong>${escapeHtml(code)}</strong>；若扫不出可点上方开启公网链接。`;
    }

    const lobbyUrl = getActiveJoinUrl(code, isPublicRunning ? 'public' : 'lan');
    renderQrInto($('lobby-qr-box'), $('lobby-join-url'), lobbyUrl);

    // 2. Invite Modal
    $('modal-qr-code').textContent = `#${code}`;
    const showPublicTab = appState.inviteChannel === 'public';
    $('btn-chan-public').classList.toggle('active', showPublicTab);
    $('btn-chan-lan').classList.toggle('active', !showPublicTab);

    const tunnelBox = $('modal-tunnel-panel');
    const ipSwitcher = $('modal-ip-switcher');
    const startBtn = $('btn-modal-start-tunnel');
    const stopBtn = $('btn-modal-stop-tunnel');

    if (showPublicTab) {
      tunnelBox.classList.remove('hidden');
      ipSwitcher.classList.add('hidden');
      if (isPublicRunning) {
        $('modal-tunnel-status').textContent = '公网加密隧道运行中：微信转发下方链接或直接扫码，4G/5G/校园网均可直连。';
        startBtn.classList.add('hidden');
        stopBtn.classList.toggle('hidden', !isHost);
        $('modal-qr-box').classList.remove('hidden');
        renderQrInto($('modal-qr-box'), $('modal-qr-url'), getActiveJoinUrl(code, 'public'));
      } else {
        $('modal-tunnel-status').textContent =
          t.status === 'error' && t.error
            ? `连接失败：${t.error}`
            : '点击下方按钮将自动生成临时 HTTPS 公网地址，彻底无视校园网 Wi-Fi 隔离与防火墙。';
        startBtn.textContent = t.status === 'starting' ? '正在建立加密通道…' : '一键开启公网链接';
        startBtn.classList.toggle('hidden', !isHost);
        stopBtn.classList.add('hidden');
        renderQrInto($('modal-qr-box'), $('modal-qr-url'), getLanJoinUrl(code));
      }
      $('modal-qr-note').innerHTML =
        '提示：公网链接在电脑保持运行本程序期间有效，关闭窗口后自动销毁，安全零残留。';
    } else {
      tunnelBox.classList.add('hidden');
      renderQrInto($('modal-qr-box'), $('modal-qr-url'), getLanJoinUrl(code));
      const ips = appState.serverInfo?.ips || [];
      if (ips.length > 1) {
        ipSwitcher.classList.remove('hidden');
        ipSwitcher.innerHTML = ips
          .map(
            (item) =>
              `<button type="button" class="filter-pill ${
                item.address === (appState.selectedIp || appState.serverInfo.primaryIp) ? 'active' : ''
              }" data-ip="${escapeHtml(item.address)}">${escapeHtml(item.address)} (${escapeHtml(item.name)})</button>`
          )
          .join('');
      } else {
        ipSwitcher.classList.add('hidden');
      }
      $('modal-qr-note').innerHTML =
        '局域网模式下请确保好友手机与电脑连在<strong>同一 Wi-Fi 或同一手机热点</strong>下；若被校园网隔离或防火墙拦住，请直接切换到上方「公网直连」。';
    }
  }

  // ==================== Banner & Cinematic Splash ====================
  function triggerSkillSplash(announcement) {
    const root = $('skill-splash-root');
    if (!root || !announcement || !announcement.skill) return;
    const cat = announcement.category || getCategoryInfo(announcement.skill.category);
    const heroSuffix = announcement.heroName ? ` · ${announcement.heroName}` : '';

    root.innerHTML = `
      <div class="skill-splash" id="active-skill-splash">
        <div class="skill-splash-card" data-cat="${escapeHtml(announcement.skill.category)}">
          <div class="skill-splash-actor">${escapeHtml(announcement.playerName)}${escapeHtml(heroSuffix)} 发动</div>
          <div class="skill-splash-name">${escapeHtml(announcement.skill.name)}</div>
          <div class="skill-splash-cat">${escapeHtml(cat.name)} · ${escapeHtml(announcement.skill.timing)}</div>
        </div>
      </div>
    `;
    const el = $('active-skill-splash');
    const clear = () => {
      if (root.firstElementChild === el) root.innerHTML = '';
    };
    el.addEventListener('click', clear);
    setTimeout(clear, 1560);
  }

  function showCastBanner(announcement) {
    if (!announcement) return;
    if (announcement.id === appState.lastBannerId) return;
    appState.lastBannerId = announcement.id;

    const cat = announcement.category || getCategoryInfo(announcement.skill.category);
    const badge = $('cast-cat-badge');
    badge.className = `cat-tag ${announcement.skill.category}`;
    badge.textContent = cat.name;

    const heroSuffix = announcement.heroName ? `（${announcement.heroName}）` : '';
    $('cast-title').textContent = `${announcement.playerName}${heroSuffix} 发动了【${announcement.skill.name}】！`;
    $('cast-desc').innerHTML = highlightSkillDesc(announcement.skill.description);
    $('cast-banner').classList.remove('hidden');

    playSfx('cast');
    triggerSkillSplash(announcement);

    if (appState.bannerTimer) clearTimeout(appState.bannerTimer);
    appState.bannerTimer = setTimeout(() => {
      $('cast-banner').classList.add('hidden');
    }, 11000);
  }

  // ==================== Codex & Rules Modals ====================
  function renderCodex() {
    const setData = getSkillSetData(appState.codexSet);
    const skills = setData.skills || [];
    $('codex-modal-title').textContent = `特殊限定技全图鉴（共 ${skills.length} 技）`;
    $('codex-set-summary').textContent = setData.summary || '';

    document.querySelectorAll('#codex-set-switch [data-set]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.set === setData.id);
    });

    const counts = { all: skills.length, attack: 0, counter: 0, defense: 0, utility: 0 };
    skills.forEach((s) => {
      counts[s.category] = (counts[s.category] || 0) + 1;
    });

    $('codex-filter').innerHTML = [
      ['all', `全部 (${counts.all})`],
      ['attack', `进军技 (${counts.attack})`],
      ['counter', `反击技 (${counts.counter})`],
      ['defense', `防守技 (${counts.defense})`],
      ['utility', `功能技 (${counts.utility})`],
    ]
      .map(
        ([k, label]) =>
          `<button type="button" class="filter-pill ${appState.codexFilter === k ? 'active' : ''}" data-cat="${k}">${label}</button>`
      )
      .join('');

    const filtered =
      appState.codexFilter === 'all'
        ? skills
        : skills.filter((s) => s.category === appState.codexFilter);

    $('codex-list').innerHTML = filtered
      .map((s) => {
        const cat = getCategoryInfo(s.category);
        const isNewish = s.badge === '新增' || s.badge === '新奇';
        const badgeHtml = s.badge
          ? `<span class="skill-change-badge ${isNewish ? 'is-new' : 'is-tuned'}">${escapeHtml(s.badge)}</span>`
          : '';
        return `
          <div class="codex-item">
            <div class="codex-item-head">
              <div><strong>${escapeHtml(s.name)}</strong>${badgeHtml}</div>
              <span class="cat-tag ${s.category}">${escapeHtml(cat.name)}</span>
            </div>
            <div class="codex-timing">时机：${escapeHtml(s.timing)}</div>
            <p class="codex-desc">${highlightSkillDesc(s.description)}</p>
          </div>
        `;
      })
      .join('');
  }

  function renderRulesModal() {
    const rules = appState.serverInfo?.skillsData?.houseRules || [];
    $('rules-modal-list').innerHTML = rules
      .map(
        (r) => `
          <div class="rules-modal-item">
            <strong>${escapeHtml(r.short)}</strong>
            <p>${escapeHtml(r.detail)}</p>
          </div>
        `
      )
      .join('');
  }

  // ==================== SSE Connection & Mobile Wakeup Resilience ====================
  function stopFallbackPoll() {
    if (appState.fallbackPollTimer) {
      clearInterval(appState.fallbackPollTimer);
      appState.fallbackPollTimer = null;
    }
  }

  function startFallbackPoll() {
    if (appState.fallbackPollTimer || appState.mode !== 'online' || !appState.session) return;
    appState.fallbackPollTimer = setInterval(() => {
      syncRoomSnapshot().catch(() => {});
    }, 4500);
  }

  async function syncRoomSnapshot() {
    if (appState.mode !== 'online' || !appState.session) return;
    const { code, playerId, playerToken } = appState.session;
    const resp = await api(
      `/api/rooms/${encodeURIComponent(code)}/state?playerId=${encodeURIComponent(playerId)}&token=${encodeURIComponent(playerToken)}`
    );
    if (resp.state) applyRoomState(resp.state);
  }

  function disconnectSSE() {
    stopFallbackPoll();
    if (appState.eventSource) {
      appState.eventSource.close();
      appState.eventSource = null;
    }
  }

  function connectSSE() {
    disconnectSSE();
    if (appState.mode !== 'online' || !appState.session) return;
    const { code, playerId, playerToken } = appState.session;
    const url = `/api/rooms/${encodeURIComponent(code)}/events?playerId=${encodeURIComponent(playerId)}&token=${encodeURIComponent(playerToken)}`;
    const es = new EventSource(url);
    appState.eventSource = es;

    es.onopen = () => {
      stopFallbackPoll();
      $('hdr-conn-dot').classList.remove('offline');
      $('hdr-conn-dot').classList.add('online');
      $('hdr-conn-dot').title = '实时联机中';
    };

    es.addEventListener('state', (ev) => {
      try {
        applyRoomState(JSON.parse(ev.data));
      } catch {}
    });

    es.addEventListener('skill_used', (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        if (payload.state) applyRoomState(payload.state);
        if (payload.announcement) showCastBanner(payload.announcement);
      } catch {}
    });

    es.addEventListener('tunnel', (ev) => {
      try {
        applyTunnelInfo(JSON.parse(ev.data));
      } catch {}
    });

    es.onerror = () => {
      $('hdr-conn-dot').classList.remove('online');
      $('hdr-conn-dot').classList.add('offline');
      $('hdr-conn-dot').title = '断线重连中…';
      startFallbackPoll();
    };
  }

  // Auto-resync immediately when a mobile user unlocks their phone or switches back from WeChat
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && appState.mode === 'online' && appState.session && appState.room) {
      syncRoomSnapshot().catch(() => {});
      if (!appState.eventSource || appState.eventSource.readyState === EventSource.CLOSED) {
        connectSSE();
      }
    }
  });
  window.addEventListener('online', () => {
    if (appState.mode === 'online' && appState.session && appState.room) {
      syncRoomSnapshot().catch(() => {});
      connectSSE();
    }
  });

  // ==================== Core Room Rendering ====================
  function getMePlayer() {
    if (!appState.room || !appState.room.me) return null;
    return appState.room.players.find((p) => p.id === appState.room.me.id) || null;
  }

  function applyRoomState(nextState) {
    const prevRound = appState.room?.round;
    const prevStatus = appState.room?.status;
    appState.room = nextState;

    if (nextState.tunnel) {
      appState.tunnel = nextState.tunnel;
      if (nextState.tunnel.status === 'running' && nextState.tunnel.url) {
        appState.inviteChannel = 'public';
      }
    }

    if (prevStatus && prevStatus !== nextState.status) {
      appState.flippedCards.clear();
      appState.confirmingCardId = null;
      appState.vanishingCards.clear();
    }

    if (prevRound != null && nextState.round > prevRound) {
      playSfx('round');
      showToast(`已进入第 ${nextState.round} 轮，本轮技能使用上限已重置为 0/2`);
    }

    const me = getMePlayer();
    if (me) {
      const activeIds = new Set(me.cards.filter((c) => !c.used).map((c) => c.cardId));
      for (const cid of Array.from(appState.flippedCards)) {
        if (!activeIds.has(cid) && !appState.vanishingCards.has(cid)) {
          appState.flippedCards.delete(cid);
        }
      }
      if (appState.confirmingCardId && !activeIds.has(appState.confirmingCardId)) {
        appState.confirmingCardId = null;
      }
    }

    renderRoom();
  }

  function renderRoom() {
    const room = appState.room;
    if (!room) return;
    const me = getMePlayer();
    const isHost = Boolean(room.me?.isHost);
    const setId = room.settings?.skillSet || 'balanced_20';

    $('hdr-room-code').textContent = appState.mode === 'passplay' ? '传阅' : room.code;
    $('btn-open-qr').classList.toggle('hidden', appState.mode === 'passplay');

    const setPill = $('hdr-skillset-pill');
    setPill.textContent = setId === 'classic_12' ? '经典 12 技' : '乱斗 20 技';
    setPill.classList.remove('hidden');

    if (room.status === 'lobby') {
      $('hdr-round-pill').classList.add('hidden');
      $('panel-lobby').classList.remove('hidden');
      $('panel-table').classList.add('hidden');
      renderLobby(room, me, isHost);
    } else {
      $('hdr-round-pill').classList.remove('hidden');
      $('hdr-round-num').textContent = room.round;
      $('panel-lobby').classList.add('hidden');
      $('panel-table').classList.remove('hidden');
      renderTable(room, me, isHost);
    }
  }

  function renderLobby(room, me, isHost) {
    $('lobby-player-count').textContent = room.players.length;
    renderInvitePanels();

    $('lobby-players-list').innerHTML = room.players
      .map((p, idx) => {
        const isMe = me && p.id === me.id;
        return `
          <div class="lobby-player-item ${isMe ? 'is-me' : ''}">
            <div class="player-ident">
              <span class="seat-badge">${p.seat}</span>
              <strong>${escapeHtml(p.name)}</strong>
              ${p.heroName ? `<span class="hero-tag">${escapeHtml(p.heroName)}</span>` : ''}
              ${p.isFirst ? '<span class="first-tag">先手</span>' : ''}
              ${p.isHost ? '<span class="host-tag">房主</span>' : ''}
              ${isMe ? '<span class="muted">(我)</span>' : ''}
            </div>
            <div class="seat-ops">
              ${
                isHost && room.players.length > 1
                  ? `<button type="button" class="mini-op-btn" data-reorder-id="${escapeHtml(p.id)}" data-dir="up" ${idx === 0 ? 'disabled' : ''} title="座次上移">↑</button>
                     <button type="button" class="mini-op-btn" data-reorder-id="${escapeHtml(p.id)}" data-dir="down" ${idx === room.players.length - 1 ? 'disabled' : ''} title="座次下移">↓</button>`
                  : ''
              }
              ${
                isHost && !p.isHost
                  ? `<button type="button" class="btn btn-ghost btn-xs" data-kick-id="${escapeHtml(p.id)}">移出</button>`
                  : `<span class="muted">${p.connected ? '在线' : '离线'}</span>`
              }
            </div>
          </div>
        `;
      })
      .join('');

    $('host-lobby-controls').classList.toggle('hidden', !isHost);
    $('guest-lobby-wait').classList.toggle('hidden', isHost);

    if (isHost) {
      const setId = room.settings.skillSet || 'balanced_20';
      $('lobby-skill-set').value = setId;
      $('lobby-deal-mode').value = room.settings.dealMode || 'independent';
      $('lobby-anyone-next-round').checked = room.settings.allowAnyoneNextRound !== false;
      $('lobby-cards-count').value = String(room.settings.cardsPerPlayer || 4);
      $('lobby-max-use').value = String(room.settings.maxUsePerRound || 2);

      const banned = new Set(room.settings.disabledSkills || []);
      const setSkills = getSkillSetData(setId).skills || [];
      $('lobby-ban-summary').textContent =
        banned.size > 0 ? `（已禁用 ${banned.size} 个）` : '（当前全启用）';
      $('lobby-ban-chips').innerHTML = setSkills
        .map(
          (sk) =>
            `<button type="button" class="ban-chip ${banned.has(sk.id) ? 'is-banned' : ''}" data-ban-skill="${escapeHtml(sk.id)}">${escapeHtml(sk.name)}</button>`
        )
        .join('');
    }
  }

  function renderTable(room, me, isHost) {
    if (!me) return;

    // Pass-and-Play Seat Switcher
    const ppBar = $('passplay-switcher');
    if (appState.mode === 'passplay' && room.players.length > 1) {
      ppBar.classList.remove('hidden');
      $('passplay-seats').innerHTML = room.players
        .map(
          (p) =>
            `<button type="button" class="seat-switch-btn ${p.id === me.id ? 'active' : ''}" data-switch-seat="${escapeHtml(p.id)}">
              <span>${p.seat}号</span>
              <strong>${escapeHtml(p.name)}</strong>
              <span class="muted">(${p.remainingCount}/4)</span>
            </button>`
        )
        .join('');
    } else {
      ppBar.classList.add('hidden');
    }

    const activeCards = me.cards.filter((c) => !c.used || appState.vanishingCards.has(c.cardId));
    const remainingTrueCount = me.cards.filter((c) => !c.used).length;
    const totalPerPlayer = me.totalCards || room.settings.cardsPerPlayer || 4;
    const maxUse = room.settings.maxUsePerRound || 2;
    const quotaReached = me.usedThisRound >= maxUse;

    // Winner Banner (FFA last survivor)
    const winnerEl = $('winner-banner');
    if (room.winner) {
      $('winner-title').textContent = `🏆 吃鸡加冕：${room.winner.name}${room.winner.heroName ? `（${room.winner.heroName}）` : ''} 赢得本局！`;
      $('winner-sub').textContent = `历经 ${room.round} 轮乱斗角逐，笑到最后！`;
      $('btn-winner-restart').classList.toggle('hidden', !isHost);
      winnerEl.classList.remove('hidden');
    } else {
      winnerEl.classList.add('hidden');
    }

    // Active Ongoing Effects Strip
    const effects = room.activeEffects || [];
    const effectsStrip = $('effects-strip');
    if (effects.length > 0) {
      effectsStrip.classList.remove('hidden');
      $('effects-list').innerHTML = effects
        .map((eff) => {
          const turnBadge =
            eff.scope === 'rounds'
              ? `<span class="metric-pill">剩 <strong>${eff.remainingTurns}</strong> 回合</span>`
              : '';
          const stepBtns =
            eff.scope === 'rounds'
              ? `<button type="button" class="btn btn-ghost btn-xs" data-eff-id="${escapeHtml(eff.id)}" data-eff-act="delta" data-eff-delta="-1">-1回合</button>
                 <button type="button" class="btn btn-ghost btn-xs" data-eff-id="${escapeHtml(eff.id)}" data-eff-act="delta" data-eff-delta="1">+1</button>`
              : '';
          return `
            <div class="effect-pill">
              <div class="effect-pill-main">
                <span class="cat-tag ${escapeHtml(eff.categoryId || 'utility')}">【${escapeHtml(eff.skillName)}】</span>
                <strong>${escapeHtml(eff.playerName)}</strong>
                ${turnBadge}
                <span class="muted">${escapeHtml(eff.hint)}</span>
              </div>
              <div class="effect-pill-actions">
                ${stepBtns}
                <button type="button" class="btn btn-danger-outline btn-xs" data-eff-id="${escapeHtml(eff.id)}" data-eff-act="dismiss">结束</button>
              </div>
            </div>
          `;
        })
        .join('');
    } else {
      effectsStrip.classList.add('hidden');
    }

    $('me-name-display').textContent = me.name;
    const heroEl = $('me-hero-display');
    if (me.heroName) {
      heroEl.textContent = me.heroName;
      heroEl.classList.remove('hidden');
    } else {
      heroEl.classList.add('hidden');
    }

    const remEl = $('me-remaining-count');
    remEl.textContent = remainingTrueCount;
    if (remEl.parentElement) {
      remEl.parentElement.innerHTML = `剩余限定技 <strong id="me-remaining-count">${remainingTrueCount}</strong>/${totalPerPlayer}`;
    }
    const usedEl = $('me-used-round');
    if (usedEl && usedEl.parentElement) {
      usedEl.parentElement.innerHTML = `本轮已用 <strong id="me-used-round">${me.usedThisRound}</strong>/${maxUse}`;
    }
    $('me-round-quota-pill').classList.toggle('quota-full', quotaReached);
    $('me-hp-text').textContent = `${me.hp}/${me.maxHp}`;

    const canNextRound = isHost || room.settings.allowAnyoneNextRound !== false;
    $('btn-next-round').classList.toggle('hidden', !canNextRound);
    $('btn-restart-game').classList.toggle('hidden', !isHost);
    $('btn-flip-all-down').disabled = appState.flippedCards.size === 0;

    renderMyCards(activeCards, quotaReached, maxUse);
    renderTablePlayers(room, me, isHost);
    renderBattleLogs(room);
  }

  function renderMyCards(activeCards, quotaReached, maxUse) {
    const grid = $('my-cards-grid');
    const empty = $('my-cards-empty');

    if (activeCards.length === 0) {
      grid.innerHTML = '';
      grid.classList.add('hidden');
      empty.classList.remove('hidden');
      return;
    }

    grid.classList.remove('hidden');
    empty.classList.add('hidden');

    const existingMap = new Map();
    Array.from(grid.children).forEach((el) => {
      existingMap.set(el.dataset.cardId, el);
    });

    const wantedIds = new Set(activeCards.map((c) => c.cardId));
    for (const [cid, el] of existingMap.entries()) {
      if (!wantedIds.has(cid)) {
        el.remove();
        existingMap.delete(cid);
      }
    }

    activeCards.forEach((card) => {
      let slotEl = existingMap.get(card.cardId);
      const isFlipped = appState.flippedCards.has(card.cardId);
      const isConfirming = appState.confirmingCardId === card.cardId;
      const isVanishing = appState.vanishingCards.has(card.cardId);
      const cat = getCategoryInfo(card.skill.category);

      if (!slotEl) {
        const newTagHtml =
          card.skill.badge === '新增' || card.skill.badge === '新奇'
            ? `<span class="card-badge-pill">${card.skill.badge === '新奇' ? '奇' : '新'}</span>`
            : '';
        slotEl = document.createElement('div');
        slotEl.className = 'card-slot';
        slotEl.dataset.cardId = card.cardId;
        slotEl.innerHTML = `
          <div class="skill-card-3d" data-card-id="${escapeHtml(card.cardId)}">
            <div class="card-face card-back" data-action="flip-up" data-card-id="${escapeHtml(card.cardId)}">
              <div class="card-back-inner">
                <span class="card-back-corner corner-tl"></span>
                <span class="card-back-corner corner-tr"></span>
                <span class="card-back-corner corner-bl"></span>
                <span class="card-back-corner corner-br"></span>
                <div class="card-back-emblem">
                  <span class="card-back-char">秘</span>
                  <span class="card-back-sub">限定技</span>
                </div>
                <div class="card-back-slot-label">暗置奇谋 · 卷${['一', '二', '三', '四'][card.slotIndex] || card.slotIndex + 1}</div>
                <div class="card-back-hint">点击翻正查看 / 使用</div>
              </div>
            </div>

            <div class="card-face card-front" data-cat="${escapeHtml(card.skill.category)}">
              <div class="card-front-header">
                <div class="card-cat-wrap">
                  <span class="card-seal-mini">${escapeHtml(cat.seal)}</span>
                  <span class="card-cat-name">${escapeHtml(cat.name)}</span>
                </div>
                <span class="card-timing-badge">${escapeHtml(card.skill.timing)}</span>
              </div>
              <div class="card-front-body">
                <div class="card-skill-title-row">
                  <h3 class="card-skill-name">${escapeHtml(card.skill.name)}${newTagHtml}</h3>
                  <span class="card-limited-tag">限定 · 一次</span>
                </div>
                <p class="card-skill-desc">${highlightSkillDesc(card.skill.description)}</p>
              </div>
              <div class="card-front-footer">
                <button type="button" class="btn-card-hide" data-action="flip-down" data-card-id="${escapeHtml(card.cardId)}">盖回背面</button>
                <button type="button" class="btn-card-use" data-action="ask-use" data-card-id="${escapeHtml(card.cardId)}">发动此技</button>
              </div>
              <div class="card-confirm-overlay hidden">
                <h4>发动【${escapeHtml(card.skill.name)}】？</h4>
                <p>将向全场好友公屏播报此技能，随后该卡牌将永久消失。</p>
                <div class="confirm-btn-row">
                  <button type="button" class="btn btn-ghost btn-sm" data-action="cancel-use" data-card-id="${escapeHtml(card.cardId)}">先不用</button>
                  <button type="button" class="btn btn-primary btn-sm" data-action="confirm-use" data-card-id="${escapeHtml(card.cardId)}">确认发动</button>
                </div>
              </div>
            </div>
          </div>
        `;
        grid.appendChild(slotEl);
      }

      slotEl.classList.toggle('vanishing', isVanishing);
      const card3d = slotEl.querySelector('.skill-card-3d');
      card3d.classList.toggle('is-flipped', isFlipped);

      const useBtn = slotEl.querySelector('.btn-card-use');
      useBtn.disabled = quotaReached || isVanishing;
      useBtn.textContent = quotaReached ? `本轮已满(${maxUse}/${maxUse})` : '发动此技';

      const confirmBox = slotEl.querySelector('.card-confirm-overlay');
      confirmBox.classList.toggle('hidden', !isConfirming || !isFlipped || isVanishing);
    });
  }

  function computeOfflineDistance(players, fromId, toId) {
    if (fromId === toId) return 0;
    const alive = players.filter((p) => p.alive);
    const a = alive.findIndex((p) => p.id === fromId);
    const b = alive.findIndex((p) => p.id === toId);
    if (a === -1 || b === -1) return null;
    const diff = Math.abs(a - b);
    return Math.min(diff, alive.length - diff) + 1;
  }

  function renderTablePlayers(room, me, isHost) {
    const aliveNum = room.players.filter((p) => p.alive).length;
    $('table-player-count').textContent = `${aliveNum}/${room.players.length} 存活`;
    const maxUse = room.settings.maxUsePerRound || 2;

    $('table-players-list').innerHTML = room.players
      .map((p) => {
        const isMe = me && p.id === me.id;
        const dist =
          appState.mode === 'passplay'
            ? computeOfflineDistance(room.players, me.id, p.id)
            : p.distanceFromMe;
        const distBadge =
          !isMe && p.alive && me.alive && dist != null
            ? `<span class="dist-badge" title="按当前存活座次计算 + 全局距离 +1">距你 ${dist}</span>`
            : '';
        const miniBacks = Array.from({ length: p.remainingCount })
          .map(() => '<span class="mini-card-back" title="暗置限定技">秘</span>')
          .join('');
        const usedChips = p.cards
          .filter((c) => c.used && c.skill)
          .map(
            (c) =>
              `<button type="button" class="mini-used-chip" data-inspect-player="${escapeHtml(p.id)}" data-inspect-card="${escapeHtml(c.cardId)}">已用·${escapeHtml(c.skill.name)}</button>`
          )
          .join('');
        const canToggleAlive = isMe || isHost || appState.mode === 'passplay';
        const aliveToggleBtn = canToggleAlive
          ? `<button type="button" class="mini-used-chip" data-toggle-alive="${escapeHtml(p.id)}" data-next-alive="${p.alive ? '0' : '1'}">${p.alive ? '标阵亡' : '复活'}</button>`
          : '';

        return `
          <div class="player-tile ${isMe ? 'is-me' : ''} ${!p.alive ? 'is-dead' : ''}">
            <div class="player-tile-top">
              <div class="player-tile-name">
                <span class="seat-badge">${p.seat}</span>
                <span>${escapeHtml(p.name)}</span>
                ${p.heroName ? `<span class="hero-tag">${escapeHtml(p.heroName)}</span>` : ''}
                ${p.isFirst ? '<span class="first-tag">先手</span>' : ''}
                ${!p.alive ? '<span class="dead-tag">阵亡</span>' : ''}
                ${isMe ? '<span class="muted">(当前)</span>' : ''}
              </div>
              <div class="seat-ops">
                ${distBadge}
                <span class="muted">♥ ${p.hp}/${p.maxHp}</span>
              </div>
            </div>
            <div class="player-tile-meta">
              <span>剩余：<strong>${p.remainingCount}</strong>/${p.totalCards}</span>
              <span>本轮：<strong>${p.usedThisRound}</strong>/${maxUse}</span>
              ${aliveToggleBtn}
            </div>
            <div class="mini-cards-row">
              ${miniBacks || '<span class="muted">暗置技能已全用完</span>'}
            </div>
            ${usedChips ? `<div class="mini-cards-row">${usedChips}</div>` : ''}
          </div>
        `;
      })
      .join('');
  }

  function renderBattleLogs(room) {
    const list = $('battle-log-list');
    const logs = (room.logs || []).slice().reverse();
    if (logs.length === 0) {
      list.innerHTML = '<div class="muted">暂无战报记录</div>';
      return;
    }

    list.innerHTML = logs
      .map((item) => {
        if (item.type === 'skill') {
          return `
            <div class="log-item log-skill" data-log-card="${escapeHtml(item.cardId || '')}" data-log-player="${escapeHtml(item.playerId || '')}" data-log-skill="${escapeHtml(item.skillId || '')}">
              <div class="log-head">
                <div>
                  <span class="cat-tag ${escapeHtml(item.categoryId || 'attack')}">${escapeHtml(item.categoryName || '限定')}</span>
                  <strong>${escapeHtml(item.text)}</strong>
                </div>
                <span class="log-time">第${item.round}轮 · ${formatTime(item.timestamp)}</span>
              </div>
              <p class="log-desc">${highlightSkillDesc(item.description || '')}</p>
            </div>
          `;
        }
        if (item.type === 'round') {
          return `<div class="log-item log-round">${escapeHtml(item.text)}</div>`;
        }
        return `
          <div class="log-item">
            <div class="log-head">
              <span>${escapeHtml(item.text)}</span>
              <span class="log-time">${formatTime(item.timestamp)}</span>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function openSkillDetailModal({ playerId, cardId, skillId }) {
    const room = appState.room;
    if (!room) return;
    const me = getMePlayer();
    const isHost = Boolean(room.me?.isHost);
    const targetPlayer = room.players.find((p) => p.id === playerId);
    const targetCard = targetPlayer?.cards.find((c) => c.cardId === cardId);
    const activeSet = getSkillSetData(room.settings?.skillSet);
    const skill =
      targetCard?.skill ||
      activeSet.skills.find((s) => s.id === skillId);
    if (!skill) return;

    const cat = getCategoryInfo(skill.category);
    $('detail-skill-title').textContent = `【${skill.name}】`;
    $('detail-skill-meta').innerHTML = `
      <span class="cat-tag ${escapeHtml(skill.category)}">${escapeHtml(cat.name)}</span>
      <span class="metric-pill">时机：${escapeHtml(skill.timing)}</span>
      ${targetPlayer ? `<span class="metric-pill">发动者：${escapeHtml(targetPlayer.name)}</span>` : ''}
      ${targetCard?.usedRound ? `<span class="metric-pill">第 ${targetCard.usedRound} 轮发动</span>` : ''}
    `;
    $('detail-skill-desc').innerHTML = highlightSkillDesc(skill.description);

    const actionsEl = $('detail-skill-actions');
    const canUndo =
      targetCard &&
      targetCard.used &&
      (appState.mode === 'passplay' || isHost || (me && targetPlayer && me.id === targetPlayer.id));
    actionsEl.innerHTML = canUndo
      ? `<button type="button" class="btn btn-danger-outline btn-sm" id="btn-undo-skill-modal">误触撤回（恢复为暗置卡）</button>`
      : '';

    if (canUndo) {
      $('btn-undo-skill-modal').onclick = async () => {
        try {
          await performUndoCard(targetPlayer.id, targetCard.cardId);
          closeModal('modal-skill-detail');
        } catch (err) {
          showToast(err.message, true);
        }
      };
    }

    openModal('modal-skill-detail');
  }

  // ==================== Actions ====================
  async function performUseCard(cardId) {
    if (appState.vanishingCards.has(cardId)) return;
    appState.confirmingCardId = null;
    appState.vanishingCards.add(cardId);
    renderRoom();

    if (appState.mode === 'passplay') {
      const me = getMePlayer();
      const card = me.cards.find((c) => c.cardId === cardId);
      if (!card || card.used) {
        appState.vanishingCards.delete(cardId);
        return;
      }
      if (me.usedThisRound >= appState.room.settings.maxUsePerRound) {
        appState.vanishingCards.delete(cardId);
        showToast('本轮已达使用上限 2/2，请点击「进入下一轮」', true);
        renderRoom();
        return;
      }
      const cat = getCategoryInfo(card.skill.category);
      const announcement = {
        id: String(Date.now()),
        playerId: me.id,
        playerName: me.name,
        heroName: me.heroName,
        cardId: card.cardId,
        skill: card.skill,
        category: cat,
        round: appState.room.round,
        usedThisRound: me.usedThisRound + 1,
        timestamp: Date.now(),
      };
      showCastBanner(announcement);
      setTimeout(() => {
        card.used = true;
        card.usedRound = appState.room.round;
        me.usedThisRound += 1;
        me.remainingCount = me.cards.filter((c) => !c.used).length;
        const effTpl = OFFLINE_EFFECT_HINTS[card.skill.id];
        if (effTpl) {
          appState.room.activeEffects = appState.room.activeEffects || [];
          appState.room.activeEffects.push({
            id: `eff_${Date.now()}`,
            cardId: card.cardId,
            playerId: me.id,
            playerName: me.name,
            skillId: card.skill.id,
            skillName: card.skill.name,
            categoryId: card.skill.category,
            scope: effTpl.scope,
            remainingTurns: effTpl.turns,
            hint: effTpl.hint,
          });
        }
        appState.room.logs.push({
          id: String(Date.now()),
          type: 'skill',
          round: appState.room.round,
          timestamp: Date.now(),
          playerId: me.id,
          playerName: me.name,
          cardId: card.cardId,
          skillId: card.skill.id,
          categoryId: card.skill.category,
          categoryName: cat.name,
          text: `${me.name}${me.heroName ? `(${me.heroName})` : ''} 发动了${cat.name}【${card.skill.name}】`,
          description: card.skill.description,
        });
        appState.vanishingCards.delete(cardId);
        appState.flippedCards.delete(cardId);
        renderRoom();
      }, 680);
      return;
    }

    try {
      const { code, playerId, playerToken } = appState.session;
      const resp = await api(`/api/rooms/${encodeURIComponent(code)}/use-card`, {
        method: 'POST',
        body: JSON.stringify({ playerId, playerToken, cardId }),
      });
      if (resp.announcement) showCastBanner(resp.announcement);
      setTimeout(() => {
        appState.vanishingCards.delete(cardId);
        appState.flippedCards.delete(cardId);
        if (resp.state) applyRoomState(resp.state);
        else renderRoom();
      }, 680);
    } catch (err) {
      appState.vanishingCards.delete(cardId);
      showToast(err.message, true);
      renderRoom();
    }
  }

  async function performUndoCard(targetPlayerId, cardId) {
    if (appState.mode === 'passplay') {
      const target = appState.room.players.find((p) => p.id === targetPlayerId);
      const card = target?.cards.find((c) => c.cardId === cardId);
      if (card && card.used) {
        const sameRound = card.usedRound === appState.room.round;
        card.used = false;
        card.usedRound = null;
        if (sameRound && target.usedThisRound > 0) target.usedThisRound -= 1;
        target.remainingCount = target.cards.filter((c) => !c.used).length;
        appState.room.logs.push({
          id: String(Date.now()),
          type: 'system',
          round: appState.room.round,
          timestamp: Date.now(),
          text: `已撤回 ${target.name} 的【${card.skill.name}】，恢复为暗置状态。`,
        });
        renderRoom();
        showToast('已恢复该限定技为暗置状态');
      }
      return;
    }

    const { code, playerId, playerToken } = appState.session;
    const resp = await api(`/api/rooms/${encodeURIComponent(code)}/undo-card`, {
      method: 'POST',
      body: JSON.stringify({ playerId, playerToken, targetPlayerId, cardId }),
    });
    if (resp.state) applyRoomState(resp.state);
    showToast('已撤回并恢复为暗置卡牌');
  }

  async function performNextRound() {
    if (appState.mode === 'passplay') {
      appState.room.round += 1;
      appState.room.players.forEach((p) => {
        p.usedThisRound = 0;
      });
      appState.room.activeEffects = (appState.room.activeEffects || []).filter((e) => e.scope !== 'turn');
      appState.room.logs.push({
        id: String(Date.now()),
        type: 'round',
        round: appState.room.round,
        timestamp: Date.now(),
        text: `—— 进入第 ${appState.room.round} 轮（全员本轮技能次数已重置为 0/2）——`,
      });
      playSfx('round');
      renderRoom();
      showToast(`已进入第 ${appState.room.round} 轮`);
      return;
    }

    const { code, playerId, playerToken } = appState.session;
    const resp = await api(`/api/rooms/${encodeURIComponent(code)}/next-round`, {
      method: 'POST',
      body: JSON.stringify({ playerId, playerToken }),
    });
    if (resp.state) applyRoomState(resp.state);
  }

  async function performStartOrRestart() {
    if (appState.mode === 'passplay') {
      const names = appState.room.players.map((p) => p.name);
      startPassPlayGame(names, appState.room.settings.skillSet);
      showToast('已为全员重新随机抽取 4 个暗置限定技');
      return;
    }

    const { code, playerId, playerToken } = appState.session;
    const resp = await api(`/api/rooms/${encodeURIComponent(code)}/start`, {
      method: 'POST',
      body: JSON.stringify({ playerId, playerToken }),
    });
    appState.flippedCards.clear();
    appState.confirmingCardId = null;
    appState.vanishingCards.clear();
    if (resp.state) applyRoomState(resp.state);
    playSfx('round');
    showToast('全员发牌完成！卡牌默认背朝上，点击可翻正查看');
  }

  const OFFLINE_EFFECT_HINTS = {
    haoen: { scope: 'rounds', turns: 2, hint: '每名其他角色回合内首次使用非基本牌（锦囊/装备共限1次）时，发动者摸 1 牌' },
    jinchan: { scope: 'round', turns: 1, hint: '武将牌上扣置有「蝉」（免被观望/弃置/获得），发动者下回合开始收回' },
    bengcu: { scope: 'round', turns: 1, hint: '目标所有非锁定技失效，直到发动者下回合开始' },
    zhengsu: { scope: 'turn', turns: 1, hint: '回合结束时若未造成伤害，发动者失去 1 点体力' },
    liejun: { scope: 'turn', turns: 1, hint: '本回合对指定目标距离恒为 1，可额外出一张【杀】' },
    pozhen: { scope: 'turn', turns: 1, hint: '本回合目标防具失效，发动者对其下次伤害 +1' },
    shefu: { scope: 'turn', turns: 1, hint: '本回合伤害来源不能再指定发动者为牌的目标' },
    dianling: { scope: 'turn', turns: 1, hint: '即将进行额外回合（该额外回合内禁止使用特殊限定技）' },
  };

  function updateOfflineWinner() {
    if (appState.mode !== 'passplay' || !appState.room) return;
    const alive = appState.room.players.filter((p) => p.alive);
    appState.room.winner =
      appState.room.players.length >= 2 && alive.length === 1
        ? { id: alive[0].id, name: alive[0].name, heroName: alive[0].heroName }
        : null;
  }

  async function performEffectAction(effectId, action, delta) {
    if (appState.mode === 'passplay') {
      const list = appState.room.activeEffects || [];
      const idx = list.findIndex((e) => e.id === effectId);
      if (idx === -1) return;
      if (action === 'dismiss') {
        list.splice(idx, 1);
      } else if (action === 'delta') {
        list[idx].remainingTurns = Math.max(0, (list[idx].remainingTurns || 1) + Number(delta || -1));
        if (list[idx].remainingTurns === 0) list.splice(idx, 1);
      }
      renderRoom();
      return;
    }

    const { code, playerId, playerToken } = appState.session;
    const resp = await api(`/api/rooms/${encodeURIComponent(code)}/effects/update`, {
      method: 'POST',
      body: JSON.stringify({ playerId, playerToken, effectId, action, delta }),
    });
    if (resp.state) applyRoomState(resp.state);
  }

  async function performRandomFirst() {
    if (appState.mode === 'passplay') {
      const pool = appState.room.players.filter((p) => p.alive);
      const list = pool.length ? pool : appState.room.players;
      const picked = list[Math.floor(Math.random() * list.length)];
      appState.room.players.forEach((p) => {
        p.isFirst = p.id === picked.id;
      });
      appState.room.logs.push({
        id: String(Date.now()),
        type: 'round',
        round: appState.room.round,
        timestamp: Date.now(),
        text: `【抽签定先手】本局先手角色：${picked.seat}号位 ${picked.name}！`,
      });
      playSfx('round');
      renderRoom();
      showToast(`抽签结果：${picked.seat}号位 ${picked.name} 先手！`);
      return;
    }

    const { code, playerId, playerToken } = appState.session;
    const resp = await api(`/api/rooms/${encodeURIComponent(code)}/random-first`, {
      method: 'POST',
      body: JSON.stringify({ playerId, playerToken }),
    });
    if (resp.state) applyRoomState(resp.state);
    playSfx('round');
    if (resp.firstPlayer) showToast(`抽签结果：${resp.firstPlayer} 先手！`);
  }

  async function performProfileUpdate(patch) {
    if (appState.mode === 'passplay') {
      const target = patch.targetPlayerId
        ? appState.room.players.find((p) => p.id === patch.targetPlayerId) || getMePlayer()
        : getMePlayer();
      if (patch.name) target.name = patch.name;
      if (typeof patch.heroName === 'string') target.heroName = patch.heroName;
      if (typeof patch.maxHp === 'number') {
        target.maxHp = Math.max(1, Math.min(12, patch.maxHp));
        if (target.hp > target.maxHp) target.hp = target.maxHp;
      }
      if (typeof patch.hp === 'number') {
        target.hp = Math.max(0, Math.min(target.maxHp, patch.hp));
        target.alive = target.hp > 0;
      }
      if (typeof patch.alive === 'boolean') {
        target.alive = patch.alive;
        if (!target.alive) target.hp = 0;
        else if (target.hp === 0) target.hp = 1;
      }
      updateOfflineWinner();
      renderRoom();
      return;
    }

    const { code, playerId, playerToken } = appState.session;
    const resp = await api(`/api/rooms/${encodeURIComponent(code)}/profile`, {
      method: 'POST',
      body: JSON.stringify({ playerId, playerToken, ...patch }),
    });
    if (resp.state) applyRoomState(resp.state);
  }

  // ==================== Offline Multi-Player Pass-and-Play Mode ====================
  function drawOfflineHand(skillSetId) {
    const all = getSkillSetData(skillSetId).skills.slice();
    for (let attempt = 0; attempt < 200; attempt++) {
      for (let i = all.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [all[i], all[j]] = [all[j], all[i]];
      }
      const chosen = [];
      const catCount = {};
      for (const s of all) {
        if (chosen.length >= 4) break;
        if ((catCount[s.category] || 0) >= 2) continue;
        chosen.push(s);
        catCount[s.category] = (catCount[s.category] || 0) + 1;
      }
      if (chosen.length === 4) return chosen;
    }
    return all.slice(0, 4);
  }

  function renderPassPlayNameInputs(count) {
    const grid = $('pp-names-grid');
    const existing = Array.from(grid.querySelectorAll('input')).map((i) => i.value);
    const defaults = ['一号位', '二号位', '三号位', '四号位', '五号位', '六号位', '七号位', '八号位'];
    grid.innerHTML = Array.from({ length: count })
      .map(
        (_, i) =>
          `<input type="text" maxlength="14" value="${escapeHtml(existing[i] || defaults[i] || `玩家${i + 1}`)}" required />`
      )
      .join('');
  }

  function startPassPlayGame(playerNames, skillSetId) {
    appState.mode = 'passplay';
    disconnectSSE();
    appState.flippedCards.clear();
    appState.confirmingCardId = null;
    appState.vanishingCards.clear();

    const setData = getSkillSetData(skillSetId);
    const players = playerNames.map((rawName, idx) => {
      const pid = `pp_${idx + 1}`;
      const hand = drawOfflineHand(setData.id);
      return {
        id: pid,
        name: rawName.trim() || `玩家${idx + 1}`,
        heroName: '',
        seat: idx + 1,
        hp: 5,
        maxHp: 5,
        alive: true,
        isHost: idx === 0,
        connected: true,
        usedThisRound: 0,
        totalCards: 4,
        remainingCount: 4,
        usedCount: 0,
        cards: hand.map((sk, sIdx) => ({
          cardId: `${pid}_${Date.now()}_${sIdx}`,
          slotIndex: sIdx,
          used: false,
          usedRound: null,
          skill: sk,
        })),
      };
    });

    appState.room = {
      code: 'LOCAL',
      status: 'playing',
      round: 1,
      hostId: players[0].id,
      settings: {
        skillSet: setData.id,
        cardsPerPlayer: 4,
        maxPerCategory: 2,
        maxUsePerRound: 2,
        dealMode: 'independent',
        allowAnyoneNextRound: true,
      },
      me: { id: players[0].id, name: players[0].name, isHost: true },
      players,
      activeEffects: [],
      winner: null,
      logs: [
        {
          id: 'pp_init',
          type: 'round',
          round: 1,
          timestamp: Date.now(),
          text: `【离线传阅 · ${setData.name}】已为 ${players.length} 名玩家各发放 4 个暗置限定技，切换座位时将自动全盖防窥。`,
        },
      ],
    };

    showView('view-room');
    renderRoom();
  }

  // ==================== Event Bindings ====================
  function bindEvents() {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.tab;
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
        $('form-create').classList.toggle('active', target === 'create');
        $('form-join').classList.toggle('active', target === 'join');
      });
    });

    $('form-create').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('create-name').value.trim();
      const heroName = $('create-hero').value.trim();
      const dealMode = $('create-deal-mode').value;
      const skillSet = $('create-skill-set').value;
      if (!name) return showToast('请先输入你的昵称', true);

      try {
        saveLastNickname(name);
        const resp = await api('/api/rooms', {
          method: 'POST',
          body: JSON.stringify({ name, heroName, settings: { dealMode, skillSet } }),
        });
        appState.mode = 'online';
        saveSession({ code: resp.code, playerId: resp.playerId, playerToken: resp.playerToken });
        applyRoomState(resp.state);
        showView('view-room');
        connectSSE();
        showToast(`房间 ${resp.code} 创建成功！可扫码直连或一键开启公网链接`);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('form-join').addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = $('join-code').value.trim().toUpperCase();
      const name = $('join-name').value.trim();
      const heroName = $('join-hero').value.trim();
      if (!code || !name) return showToast('请填写房间号与昵称', true);

      try {
        saveLastNickname(name);
        const resp = await api(`/api/rooms/${encodeURIComponent(code)}/join`, {
          method: 'POST',
          body: JSON.stringify({ name, heroName }),
        });
        appState.mode = 'online';
        saveSession({ code: resp.code, playerId: resp.playerId, playerToken: resp.playerToken });
        applyRoomState(resp.state);
        showView('view-room');
        connectSSE();
        showToast(`已成功加入房间 ${resp.code}`);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('btn-resume').addEventListener('click', async () => {
      const saved = loadSavedSession();
      if (!saved) return;
      try {
        const resp = await api(
          `/api/rooms/${encodeURIComponent(saved.code)}/state?playerId=${encodeURIComponent(saved.playerId)}&token=${encodeURIComponent(saved.playerToken)}`
        );
        appState.mode = 'online';
        appState.session = saved;
        applyRoomState(resp.state);
        showView('view-room');
        connectSSE();
      } catch {
        showToast('上次房间已结束或失效，请重新创建或加入', true);
        saveSession(null);
        $('resume-box').classList.add('hidden');
      }
    });

    $('btn-clear-resume').addEventListener('click', () => {
      saveSession(null);
      $('resume-box').classList.add('hidden');
    });

    // Pass-and-Play Setup Modal
    $('btn-passplay-setup').addEventListener('click', () => {
      const count = Number($('pp-count').value) || 4;
      renderPassPlayNameInputs(count);
      openModal('modal-passplay');
    });
    $('pp-count').addEventListener('change', (e) => {
      renderPassPlayNameInputs(Number(e.target.value) || 4);
    });
    $('form-passplay').addEventListener('submit', (e) => {
      e.preventDefault();
      const names = Array.from($('pp-names-grid').querySelectorAll('input')).map((i) => i.value.trim());
      const skillSet = $('pp-skill-set').value;
      closeModal('modal-passplay');
      startPassPlayGame(names, skillSet);
    });

    // Pass-and-Play Seat Switch (auto-hides all open cards!)
    $('passplay-seats').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-switch-seat]');
      if (!btn || appState.mode !== 'passplay') return;
      const targetId = btn.dataset.switchSeat;
      const target = appState.room.players.find((p) => p.id === targetId);
      if (!target || target.id === appState.room.me.id) return;
      appState.flippedCards.clear();
      appState.confirmingCardId = null;
      appState.room.me = { id: target.id, name: target.name, isHost: true };
      playSfx('hide');
      renderRoom();
      showToast(`已切换至【${target.name}】，手牌已自动全盖防窥`);
    });

    $('btn-leave-room').addEventListener('click', () => {
      disconnectSSE();
      appState.room = null;
      appState.flippedCards.clear();
      appState.confirmingCardId = null;
      showView('view-landing');
      checkResumeBox();
    });

    $('btn-open-codex-home').addEventListener('click', () => {
      appState.codexSet = $('create-skill-set').value || 'balanced_20';
      appState.codexFilter = 'all';
      renderCodex();
      openModal('modal-codex');
    });
    $('btn-open-codex').addEventListener('click', () => {
      appState.codexSet = appState.room?.settings?.skillSet || 'balanced_20';
      appState.codexFilter = 'all';
      renderCodex();
      openModal('modal-codex');
    });
    $('btn-open-rules').addEventListener('click', () => {
      renderRulesModal();
      openModal('modal-rules');
    });
    $('btn-open-qr').addEventListener('click', () => {
      renderInvitePanels();
      openModal('modal-qr');
    });
    $('btn-toggle-sound').addEventListener('click', () => {
      appState.soundEnabled = !appState.soundEnabled;
      localStorage.setItem(SOUND_KEY, appState.soundEnabled ? '1' : '0');
      updateSoundIcon();
      showToast(appState.soundEnabled ? '已开启音效' : '已静音');
    });

    $('btn-close-banner').addEventListener('click', () => {
      $('cast-banner').classList.add('hidden');
    });

    // Public Tunnel & Invite Controls
    $('btn-lobby-tunnel').addEventListener('click', () => {
      const running = appState.tunnel?.status === 'running';
      togglePublicTunnel(!running);
    });
    $('btn-modal-start-tunnel').addEventListener('click', () => togglePublicTunnel(true));
    $('btn-modal-stop-tunnel').addEventListener('click', () => togglePublicTunnel(false));

    $('btn-chan-public').addEventListener('click', () => {
      appState.inviteChannel = 'public';
      renderInvitePanels();
    });
    $('btn-chan-lan').addEventListener('click', () => {
      appState.inviteChannel = 'lan';
      renderInvitePanels();
    });

    $('btn-copy-lobby-url').addEventListener('click', () => {
      if (!appState.room) return;
      const running = appState.tunnel?.status === 'running' && Boolean(appState.tunnel?.url);
      copyText(getActiveJoinUrl(appState.room.code, running ? 'public' : 'lan'));
    });
    $('btn-copy-modal-url').addEventListener('click', () => {
      if (!appState.room) return;
      copyText(getActiveJoinUrl(appState.room.code));
    });

    $('modal-ip-switcher').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ip]');
      if (!btn) return;
      appState.selectedIp = btn.dataset.ip;
      renderInvitePanels();
    });

    // Lobby Settings
    const updateHostSettings = async (patch) => {
      if (appState.mode !== 'online' || !appState.session) return;
      try {
        const { code, playerId, playerToken } = appState.session;
        const resp = await api(`/api/rooms/${encodeURIComponent(code)}/settings`, {
          method: 'POST',
          body: JSON.stringify({ playerId, playerToken, ...patch }),
        });
        if (resp.state) applyRoomState(resp.state);
      } catch (err) {
        showToast(err.message, true);
      }
    };

    $('lobby-skill-set').addEventListener('change', (e) => updateHostSettings({ skillSet: e.target.value }));
    $('lobby-deal-mode').addEventListener('change', (e) => updateHostSettings({ dealMode: e.target.value }));
    $('lobby-cards-count').addEventListener('change', (e) =>
      updateHostSettings({ cardsPerPlayer: Number(e.target.value) || 4 })
    );
    $('lobby-max-use').addEventListener('change', (e) =>
      updateHostSettings({ maxUsePerRound: Number(e.target.value) || 2 })
    );
    $('lobby-anyone-next-round').addEventListener('change', (e) =>
      updateHostSettings({ allowAnyoneNextRound: e.target.checked })
    );

    $('lobby-ban-chips').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ban-skill]');
      if (!btn || !appState.room) return;
      const skId = btn.dataset.banSkill;
      const cur = new Set(appState.room.settings.disabledSkills || []);
      if (cur.has(skId)) cur.delete(skId);
      else cur.add(skId);
      updateHostSettings({ disabledSkills: Array.from(cur) });
    });

    $('lobby-players-list').addEventListener('click', async (e) => {
      const reorderBtn = e.target.closest('[data-reorder-id]');
      if (reorderBtn && appState.session) {
        try {
          const { code, playerId, playerToken } = appState.session;
          const resp = await api(`/api/rooms/${encodeURIComponent(code)}/reorder`, {
            method: 'POST',
            body: JSON.stringify({
              playerId,
              playerToken,
              targetPlayerId: reorderBtn.dataset.reorderId,
              direction: reorderBtn.dataset.dir,
            }),
          });
          if (resp.state) applyRoomState(resp.state);
        } catch (err) {
          showToast(err.message, true);
        }
        return;
      }
      const btn = e.target.closest('[data-kick-id]');
      if (!btn || !appState.session) return;
      try {
        const { code, playerId, playerToken } = appState.session;
        const resp = await api(`/api/rooms/${encodeURIComponent(code)}/kick`, {
          method: 'POST',
          body: JSON.stringify({ playerId, playerToken, targetPlayerId: btn.dataset.kickId }),
        });
        if (resp.state) applyRoomState(resp.state);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('btn-random-first-lobby').addEventListener('click', () => {
      performRandomFirst().catch((err) => showToast(err.message, true));
    });
    $('btn-random-first-table').addEventListener('click', () => {
      performRandomFirst().catch((err) => showToast(err.message, true));
    });
    $('btn-winner-restart').addEventListener('click', () => {
      performStartOrRestart().catch((err) => showToast(err.message, true));
    });

    $('effects-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-eff-id]');
      if (!btn) return;
      performEffectAction(
        btn.dataset.effId,
        btn.dataset.effAct,
        btn.dataset.effDelta ? Number(btn.dataset.effDelta) : undefined
      ).catch((err) => showToast(err.message, true));
    });

    $('btn-start-game').addEventListener('click', () => {
      performStartOrRestart().catch((err) => showToast(err.message, true));
    });

    // Table controls
    $('btn-flip-all-down').addEventListener('click', () => {
      if (appState.flippedCards.size === 0) return;
      appState.flippedCards.clear();
      appState.confirmingCardId = null;
      playSfx('hide');
      renderRoom();
    });

    $('btn-next-round').addEventListener('click', () => {
      performNextRound().catch((err) => showToast(err.message, true));
    });

    $('btn-restart-game').addEventListener('click', () => {
      const ok = window.confirm('确定开启新一局？全员将重新随机抽取 4 个暗置限定技，轮次归为第 1 轮。');
      if (!ok) return;
      performStartOrRestart().catch((err) => showToast(err.message, true));
    });

    // HP controls
    $('btn-hp-minus').addEventListener('click', () => {
      const me = getMePlayer();
      if (!me || me.hp <= 0) return;
      performProfileUpdate({ hp: me.hp - 1 }).catch((err) => showToast(err.message, true));
    });
    $('btn-hp-plus').addEventListener('click', () => {
      const me = getMePlayer();
      if (!me || me.hp >= me.maxHp) return;
      performProfileUpdate({ hp: me.hp + 1 }).catch((err) => showToast(err.message, true));
    });

    const openProfileEditor = () => {
      const me = getMePlayer();
      if (!me) return;
      $('prof-name').value = me.name;
      $('prof-hero').value = me.heroName || '';
      $('prof-maxhp').value = me.maxHp;
      openModal('modal-profile');
    };
    $('btn-edit-me-lobby').addEventListener('click', openProfileEditor);
    $('btn-edit-me-table').addEventListener('click', openProfileEditor);
    $('btn-maxhp-edit').addEventListener('click', openProfileEditor);

    $('form-profile').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('prof-name').value.trim();
      const heroName = $('prof-hero').value.trim();
      const maxHp = Number($('prof-maxhp').value) || 5;
      if (!name) return;
      try {
        saveLastNickname(name);
        await performProfileUpdate({ name, heroName, maxHp });
        closeModal('modal-profile');
        showToast('个人信息已更新');
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Cards interaction
    $('my-cards-grid').addEventListener('click', (e) => {
      const actionEl = e.target.closest('[data-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.action;
      const cardId = actionEl.dataset.cardId;
      if (!cardId || appState.vanishingCards.has(cardId)) return;

      if (action === 'flip-up') {
        appState.flippedCards.add(cardId);
        appState.confirmingCardId = null;
        playSfx('flip');
        renderRoom();
      } else if (action === 'flip-down') {
        appState.flippedCards.delete(cardId);
        if (appState.confirmingCardId === cardId) appState.confirmingCardId = null;
        playSfx('hide');
        renderRoom();
      } else if (action === 'ask-use') {
        appState.confirmingCardId = cardId;
        renderRoom();
      } else if (action === 'cancel-use') {
        appState.confirmingCardId = null;
        renderRoom();
      } else if (action === 'confirm-use') {
        performUseCard(cardId);
      }
    });

    // Inspect used skills & toggle alive status
    $('table-players-list').addEventListener('click', (e) => {
      const aliveBtn = e.target.closest('[data-toggle-alive]');
      if (aliveBtn) {
        const targetId = aliveBtn.dataset.toggleAlive;
        const nextAlive = aliveBtn.dataset.nextAlive === '1';
        performProfileUpdate({ targetPlayerId: targetId, alive: nextAlive }).catch((err) =>
          showToast(err.message, true)
        );
        return;
      }
      const chip = e.target.closest('[data-inspect-card]');
      if (!chip) return;
      openSkillDetailModal({
        playerId: chip.dataset.inspectPlayer,
        cardId: chip.dataset.inspectCard,
      });
    });

    $('battle-log-list').addEventListener('click', (e) => {
      const logItem = e.target.closest('.log-skill');
      if (!logItem) return;
      openSkillDetailModal({
        playerId: logItem.dataset.logPlayer,
        cardId: logItem.dataset.logCard,
        skillId: logItem.dataset.logSkill,
      });
    });

    // Codex switch & filter
    $('codex-set-switch').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-set]');
      if (!btn) return;
      appState.codexSet = btn.dataset.set;
      renderCodex();
    });
    $('codex-filter').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cat]');
      if (!btn) return;
      appState.codexFilter = btn.dataset.cat;
      renderCodex();
    });

    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeModal(backdrop.id);
      });
    });
  }

  function checkResumeBox() {
    const saved = loadSavedSession();
    const box = $('resume-box');
    if (saved && saved.code) {
      $('resume-label').textContent = `房间 ${saved.code}`;
      box.classList.remove('hidden');
    } else {
      box.classList.add('hidden');
    }
  }

  // ==================== Init ====================
  async function init() {
    updateSoundIcon();
    bindEvents();

    // Pre-fill remembered nickname
    const lastNick = loadLastNickname();
    if (lastNick) {
      $('create-name').value = lastNick;
      $('join-name').value = lastNick;
    }

    try {
      const info = await api('/api/info');
      appState.serverInfo = info;
      appState.selectedIp = info.primaryIp;
      if (info.tunnel) {
        appState.tunnel = info.tunnel;
        if (info.tunnel.status === 'running' && info.tunnel.url) {
          appState.inviteChannel = 'public';
        }
      }
      if (isCloudDeployment()) {
        $('lan-hint-bar').innerHTML =
          '<span>已连接 <strong>云端永久牌桌</strong> · 4G/5G/任意 Wi-Fi 通用，无需电脑即可手机直连开局</span>';
        $('lan-hint-bar').classList.remove('hidden');
      } else if (info.lanUrl) {
        $('lan-url-text').textContent = info.lanUrl;
        $('lan-hint-bar').classList.remove('hidden');
      }
    } catch {
      showToast('无法连接联机服务，可使用「单机 / 多人传阅模式」', true);
    }

    const params = new URLSearchParams(window.location.search);
    const roomParam = (params.get('room') || '').trim().toUpperCase();
    if (roomParam) {
      document.querySelectorAll('.tab-btn').forEach((b) =>
        b.classList.toggle('active', b.dataset.tab === 'join')
      );
      $('form-create').classList.remove('active');
      $('form-join').classList.add('active');
      $('join-code').value = roomParam;
      $('qr-detected-code').textContent = `#${roomParam}`;
      $('qr-detected-banner').classList.remove('hidden');

      const saved = loadSavedSession();
      if (saved && saved.code === roomParam) {
        try {
          const resp = await api(
            `/api/rooms/${encodeURIComponent(saved.code)}/state?playerId=${encodeURIComponent(saved.playerId)}&token=${encodeURIComponent(saved.playerToken)}`
          );
          appState.mode = 'online';
          appState.session = saved;
          applyRoomState(resp.state);
          showView('view-room');
          connectSSE();
          return;
        } catch {
          saveSession(null);
        }
      }
      setTimeout(() => $('join-name').focus(), 120);
    }

    checkResumeBox();
  }

  init();
})();
