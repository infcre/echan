// The page-side overlay: mounts the same renderer the Electron app uses into a corner box, keeps
// her position and scale in localStorage, and gives her a right-click menu and settings dialog.
// Loaded by an injected <script> from the echan-web plugin.
(function () {
  if (window.__echanOverlay) return;

  var BASE = { width: 360, height: 570 };
  var MARGIN = 16;
  var EDGE_SNAP = 4;
  var STORE = 'echan-web:v1';
  var SCALE_MIN = 0.5;
  var SCALE_MAX = 1.5;
  var SIZE_PRESETS = [0.5, 0.75, 1, 1.25, 1.5];
  var VOWELS = ['o', 'a', 'e', 'i', 'u'];
  var INTERACTION_KINDS = ['pat', 'shy', 'surprised'];
  var DEFAULT_SETTINGS = {
    voice: {
      enabled: false,
      backendUrl: 'http://127.0.0.1:8199/v1/audio/speech',
      apiKey: '',
      model: '',
      voice: 'echan',
      responseFormat: 'pcm',
      speed: null,
      referenceAudio: '',
      referenceText: '',
      extra: '',
    },
    fallback: { enabled: true, vowel: 'o', pitchHz: 220, rate: 6, volume: 0.5 },
    alerts: {
      ask: { enabled: true, mode: 'auto', text: 'おじさん、確認してほしいことがあるよ', file: '' },
      done: { enabled: true, mode: 'auto', text: 'おじさん、おわったよ', file: '' },
    },
    interactions: {
      pat: { text: 'Hehe... that feels nice.', file: 'interactions/pat.wav' },
      shy: { text: "H-hey! Don't poke me like that!", file: 'interactions/shy.wav' },
      surprised: { text: 'Wah! You startled me!', file: 'interactions/surprised.wav' },
    },
  };

  var root = null;
  var menu = null;
  var submenu = null;
  var submenuKind = null;
  var dot = null;
  var modal = null;
  var loading = false;
  var cueList = [];
  /** @type {any[]} */
  var voiceFiles = [];
  var ui = { bubble: true, mute: false, muteAlerts: false, hidden: false };
  var settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  var speakingNow = false;
  var avatarPaused = false;

  var legacyAnchors = false;
  var state = read();

  function read() {
    try {
      var raw = JSON.parse(localStorage.getItem(STORE) || '{}');
      legacyAnchors =
        Number.isFinite(raw.left) &&
        Number.isFinite(raw.top) &&
        raw.anchorX === undefined &&
        raw.anchorY === undefined;
      return {
        left: Number.isFinite(raw.left) ? raw.left : null,
        top: Number.isFinite(raw.top) ? raw.top : null,
        scale: clamp(Number(raw.scale) || 1, SCALE_MIN, SCALE_MAX),
        hidden: raw.hidden === true,
        anchorX: raw.anchorX === 'left' || raw.anchorX === 'right' ? raw.anchorX : null,
        anchorY: raw.anchorY === 'top' || raw.anchorY === 'bottom' ? raw.anchorY : null,
      };
    } catch {
      legacyAnchors = false;
      return { left: null, top: null, scale: 1, hidden: false, anchorX: null, anchorY: null };
    }
  }
  function save() {
    try {
      localStorage.setItem(STORE, JSON.stringify(state));
    } catch {
      // storage may be disabled; the overlay still works for this page load
    }
  }
  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }
  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }
  function host() {
    return window.echanHost;
  }
  function cueName(cue) {
    return typeof cue === 'string' ? cue : cue && cue.name ? cue.name : '';
  }
  function cueDescription(cue) {
    return cue && cue.description ? cue.description : '';
  }

  function box() {
    return {
      width: Math.round(BASE.width * state.scale),
      height: Math.round(BASE.height * state.scale),
    };
  }

  function geometry() {
    if (!root) return;
    var size = box();
    var maxLeft = Math.max(0, window.innerWidth - size.width);
    var maxTop = Math.max(0, window.innerHeight - size.height);
    if (state.left === null || state.top === null) {
      state.left = window.innerWidth - size.width - MARGIN;
      state.top = window.innerHeight - size.height - MARGIN;
      state.anchorX = null;
      state.anchorY = null;
    }
    state.left = clamp(state.left, 0, maxLeft);
    state.top = clamp(state.top, 0, maxTop);
    if (legacyAnchors) {
      state.anchorX =
        state.left <= EDGE_SNAP ? 'left' : state.left >= maxLeft - EDGE_SNAP ? 'right' : null;
      state.anchorY =
        state.top <= EDGE_SNAP ? 'top' : state.top >= maxTop - EDGE_SNAP ? 'bottom' : null;
      legacyAnchors = false;
      save();
    }
    if (state.anchorX === 'left') state.left = 0;
    else if (state.anchorX === 'right') state.left = maxLeft;
    if (state.anchorY === 'top') state.top = 0;
    else if (state.anchorY === 'bottom') state.top = maxTop;
    root.style.left = state.left + 'px';
    root.style.top = state.top + 'px';
    root.style.width = size.width + 'px';
    root.style.height = size.height + 'px';
    window.dispatchEvent(new Event('echan:resize'));
  }

  function snapEdges() {
    var size = box();
    var maxLeft = Math.max(0, window.innerWidth - size.width);
    var maxTop = Math.max(0, window.innerHeight - size.height);
    state.left = clamp(state.left, 0, maxLeft);
    state.top = clamp(state.top, 0, maxTop);
    state.anchorX =
      state.left <= EDGE_SNAP ? 'left' : state.left >= maxLeft - EDGE_SNAP ? 'right' : null;
    state.anchorY =
      state.top <= EDGE_SNAP ? 'top' : state.top >= maxTop - EDGE_SNAP ? 'bottom' : null;
    geometry();
  }

  function style() {
    if (document.getElementById('echan-web-style')) return;
    var link = document.createElement('link');
    link.id = 'echan-web-style';
    link.rel = 'stylesheet';
    link.href = '/echan/client/overlay.css';
    document.head.appendChild(link);
  }

  function load() {
    if (loading) return;
    loading = true;
    import('/echan/client/host.js')
      .then(function () {
        return import('/echan/app/renderer/renderer.js');
      })
      .catch(function (error) {
        console.error('echan-web:', error);
      });
  }

  function mount() {
    if (root || state.hidden) return;
    root = document.createElement('div');
    root.id = 'echan-root';
    root.innerHTML =
      '<div id="bubble" hidden></div><canvas id="stage"></canvas><p id="error" hidden></p>';
    document.body.appendChild(root);
    geometry();
    load();
  }

  function showDot() {
    if (dot || !state.hidden) return;
    dot = document.createElement('button');
    dot.id = 'echan-dot';
    dot.textContent = 'E';
    dot.title = '显示 E-chan';
    dot.setAttribute('aria-label', '显示 E-chan');
    dot.addEventListener('click', function () {
      state.hidden = false;
      save();
      dot.remove();
      dot = null;
      if (root) root.style.display = '';
      else mount();
      setUi({ hidden: false });
    });
    document.body.appendChild(dot);
  }

  function setUi(patch) {
    ui = Object.assign({}, ui, patch);
    fetch('/echan/api/ui', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ui),
    }).catch(function () {});
  }

  function runCommand(command) {
    fetch('/echan/api/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: command }),
    }).catch(function () {});
  }

  // --- menu ---

  function closeSubmenu() {
    if (submenu) submenu.remove();
    submenu = null;
    submenuKind = null;
  }

  function closeMenu() {
    closeSubmenu();
    if (menu) menu.remove();
    menu = null;
  }

  function makeButton(label, content, className) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'echan-item' + (className ? ' ' + className : '');
    button.setAttribute('role', 'menuitem');
    if (content) button.innerHTML = content;
    else button.textContent = label;
    return button;
  }

  function submenuTrigger(kind, label) {
    var button = makeButton(
      '',
      '<span>' + label + '</span><span class="echan-arrow">›</span>',
      'echan-sub-trigger'
    );
    button.setAttribute('aria-haspopup', 'true');
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      if (submenuKind === kind && submenu) return;
      openSubmenu(kind, button);
    });
    button.addEventListener('mouseenter', function () {
      if (submenuKind !== kind) openSubmenu(kind, button);
    });
    return button;
  }

  function menuToggle(label, on, action) {
    var button = makeButton(
      '',
      '<span>' + label + '</span><span class="echan-check">' + (on ? '✓' : '') + '</span>',
      'echan-toggle' + (on ? ' is-on' : '')
    );
    button.setAttribute('aria-checked', on ? 'true' : 'false');
    button.addEventListener('click', function () {
      closeMenu();
      action();
    });
    return button;
  }

  function openMenu(x, y) {
    closeMenu();
    menu = document.createElement('div');
    menu.id = 'echan-menu';
    menu.className = 'echan-menu';
    menu.setAttribute('role', 'menu');

    var head = document.createElement('div');
    head.className = 'echan-menu-head';
    head.innerHTML =
      '<span class="echan-menu-title">E-chan</span><span class="echan-menu-sub">' +
      (speakingNow ? '正在说话…' : 'Live2D 助手') +
      '</span>';
    menu.appendChild(head);

    var section = function () {
      var el = document.createElement('div');
      el.className = 'echan-menu-section';
      menu.appendChild(el);
      return el;
    };

    var actions = section();
    actions.appendChild(submenuTrigger('cues', '动作与表情'));

    var toggles = section();
    toggles.appendChild(
      menuToggle('气泡', ui.bubble, function () {
        setUi({ bubble: !ui.bubble });
      })
    );
    toggles.appendChild(
      menuToggle('语音', settings.voice && settings.voice.enabled, function () {
        var next = clone(settings);
        next.voice.enabled = !next.voice.enabled;
        host()
          .saveSettings(next)
          .then(function (saved) {
            settings = saved;
          })
          .catch(function (error) {
            console.error('echan-web:', error);
            openMenu(x, y);
          });
      })
    );
    toggles.appendChild(
      menuToggle('静音总结朗读', ui.mute, function () {
        setUi({ mute: !ui.mute });
      })
    );
    toggles.appendChild(
      menuToggle('静音提示音', ui.muteAlerts, function () {
        setUi({ muteAlerts: !ui.muteAlerts });
      })
    );
    var stop = makeButton('停止朗读', null, speakingNow ? '' : 'is-disabled');
    stop.addEventListener('click', function () {
      host().stopSpeaking();
      closeMenu();
    });
    toggles.appendChild(stop);

    var view = section();
    view.appendChild(submenuTrigger('size', '大小'));
    var resetView = makeButton('', '<span>回到右下角</span><span class="echan-hint">重置</span>');
    resetView.addEventListener('click', function () {
      state.left = null;
      state.top = null;
      state.scale = 1;
      state.anchorX = null;
      state.anchorY = null;
      geometry();
      save();
      closeMenu();
    });
    view.appendChild(resetView);

    var system = section();
    var openSettings = makeButton(
      '',
      '<span>设置…</span><span class="echan-hint">语音与外观</span>'
    );
    openSettings.addEventListener('click', function () {
      closeMenu();
      openSettingsModal();
    });
    system.appendChild(openSettings);
    var hide = makeButton('隐藏 E-chan', null, 'echan-danger');
    hide.addEventListener('click', function () {
      state.hidden = true;
      save();
      if (root) root.style.display = 'none';
      setUi({ hidden: true });
      closeMenu();
      showDot();
    });
    system.appendChild(hide);

    document.body.appendChild(menu);
    var rect = menu.getBoundingClientRect();
    var left = Number.isFinite(x) ? x : window.innerWidth - rect.width - MARGIN;
    var top = Number.isFinite(y) ? y : window.innerHeight - rect.height - MARGIN;
    left = clamp(left, 8, Math.max(8, window.innerWidth - rect.width - 8));
    top = clamp(top, 8, Math.max(8, window.innerHeight - rect.height - 8));
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
  }

  function openSubmenu(kind, anchor) {
    closeSubmenu();
    submenuKind = kind;
    submenu = document.createElement('div');
    submenu.className = 'echan-submenu';
    submenu.setAttribute('role', 'menu');

    if (kind === 'cues') {
      var title = document.createElement('div');
      title.className = 'echan-submenu-title';
      title.textContent = '动作与表情';
      submenu.appendChild(title);
      if (!cueList.length) {
        var empty = document.createElement('div');
        empty.className = 'echan-empty';
        empty.textContent = '尚未加载动作列表';
        submenu.appendChild(empty);
      } else {
        var grid = document.createElement('div');
        grid.className = 'echan-cue-grid';
        cueList.forEach(function (cue) {
          var name = cueName(cue);
          if (!name) return;
          var button = document.createElement('button');
          button.type = 'button';
          button.className = 'echan-cue';
          button.dataset.cue = name;
          var desc = cueDescription(cue);
          button.title = desc || name;
          button.innerHTML =
            '<span class="echan-cue-name">' +
            escapeHtml(name) +
            '</span>' +
            (desc ? '<span class="echan-cue-desc">' + escapeHtml(desc) + '</span>' : '');
          button.addEventListener('click', function () {
            runCommand({ cue: name });
            closeMenu();
          });
          grid.appendChild(button);
        });
        submenu.appendChild(grid);
      }
    } else if (kind === 'size') {
      var sizeTitle = document.createElement('div');
      sizeTitle.className = 'echan-submenu-title';
      sizeTitle.textContent = '显示大小';
      submenu.appendChild(sizeTitle);
      SIZE_PRESETS.forEach(function (value) {
        var active = Math.abs(state.scale - value) < 0.01;
        var button = makeButton(
          '',
          '<span>' +
            Math.round(value * 100) +
            '%</span><span class="echan-check">' +
            (active ? '✓' : '') +
            '</span>',
          'echan-toggle' + (active ? ' is-on' : '')
        );
        button.addEventListener('click', function () {
          state.scale = value;
          save();
          geometry();
          closeMenu();
        });
        submenu.appendChild(button);
      });
    }

    document.body.appendChild(submenu);
    var anchorRect = anchor.getBoundingClientRect();
    var rect = submenu.getBoundingClientRect();
    var left = anchorRect.left - rect.width - 6;
    if (left < 8) left = anchorRect.right + 6;
    left = clamp(left, 8, Math.max(8, window.innerWidth - rect.width - 8));
    var top = clamp(anchorRect.top - 6, 8, Math.max(8, window.innerHeight - rect.height - 8));
    submenu.style.left = Math.round(left) + 'px';
    submenu.style.top = Math.round(top) + 'px';
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // --- settings dialog ---

  function field(label, input, hint) {
    var row = document.createElement('label');
    row.className = 'echan-field';
    var title = document.createElement('span');
    title.className = 'echan-field-label';
    title.textContent = label;
    row.appendChild(title);
    row.appendChild(input);
    if (hint) {
      var note = document.createElement('small');
      note.className = 'echan-field-hint';
      note.textContent = hint;
      row.appendChild(note);
    }
    return row;
  }

  function inputField(type, name, options) {
    var input = document.createElement('input');
    input.type = type;
    input.name = name;
    input.className = 'echan-input';
    if (options) {
      if (options.placeholder) input.placeholder = options.placeholder;
      if (options.min !== undefined) input.min = options.min;
      if (options.max !== undefined) input.max = options.max;
      if (options.step !== undefined) input.step = options.step;
      if (options.list) input.setAttribute('list', options.list);
      if (options.autocomplete === false) input.autocomplete = 'off';
    }
    return input;
  }

  function selectField(name, values, labels) {
    var select = document.createElement('select');
    select.name = name;
    select.className = 'echan-input';
    values.forEach(function (value, index) {
      var option = document.createElement('option');
      option.value = value;
      option.textContent = labels ? labels[index] : value;
      select.appendChild(option);
    });
    return select;
  }

  function checkboxField(label, name, hint) {
    var row = document.createElement('label');
    row.className = 'echan-check-field';
    var input = document.createElement('input');
    input.type = 'checkbox';
    input.name = name;
    var span = document.createElement('span');
    span.textContent = label;
    row.appendChild(input);
    row.appendChild(span);
    if (hint) {
      var note = document.createElement('small');
      note.className = 'echan-field-hint';
      note.textContent = hint;
      row.appendChild(note);
    }
    return { row: row, input: input };
  }

  function sectionHeader(title, note) {
    var wrap = document.createElement('div');
    wrap.className = 'echan-settings-section';
    var h = document.createElement('h4');
    h.textContent = title;
    wrap.appendChild(h);
    if (note) {
      var p = document.createElement('p');
      p.className = 'echan-section-note';
      p.textContent = note;
      wrap.appendChild(p);
    }
    return wrap;
  }

  function pauseAvatar() {
    var player = window.__echan && window.__echan.player;
    if (!player || avatarPaused) return;
    avatarPaused = true;
    try {
      if (player.stop) player.stop();
    } catch {
      // ignore
    }
  }

  function resumeAvatar() {
    if (!avatarPaused) return;
    avatarPaused = false;
    var player = window.__echan && window.__echan.player;
    try {
      if (player && player.start) player.start();
    } catch {
      // ignore
    }
  }

  function closeSettingsModal() {
    if (modal) modal.remove();
    modal = null;
    resumeAvatar();
  }

  function openSettingsModal() {
    closeSettingsModal();
    pauseAvatar();
    modal = document.createElement('div');
    modal.className = 'echan-modal-backdrop';
    modal.addEventListener('pointerdown', function (event) {
      if (event.target === modal) closeSettingsModal();
    });

    var dialog = document.createElement('div');
    dialog.className = 'echan-settings';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', 'E-chan 设置');
    modal.appendChild(dialog);

    var header = document.createElement('div');
    header.className = 'echan-settings-head';
    var heading = document.createElement('h3');
    heading.textContent = 'E-chan 设置';
    header.appendChild(heading);
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'echan-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.addEventListener('click', closeSettingsModal);
    header.appendChild(closeBtn);
    dialog.appendChild(header);

    var body = document.createElement('div');
    body.className = 'echan-settings-body';
    dialog.appendChild(body);

    var form = document.createElement('form');
    form.addEventListener('submit', function (event) {
      event.preventDefault();
    });
    body.appendChild(form);

    var voice = settings.voice || DEFAULT_SETTINGS.voice;
    var fallback = settings.fallback || DEFAULT_SETTINGS.fallback;
    var alerts = settings.alerts || DEFAULT_SETTINGS.alerts;
    var askAlert = alerts.ask || DEFAULT_SETTINGS.alerts.ask;
    var doneAlert = alerts.done || DEFAULT_SETTINGS.alerts.done;
    var interactions = settings.interactions || DEFAULT_SETTINGS.interactions;

    // Voice section
    var voiceSec = sectionHeader(
      '语音播报',
      '回复完成时使用 OpenAI 兼容的 /v1/audio/speech 接口朗读；密钥保存在本机数据目录。'
    );
    form.appendChild(voiceSec);
    var enabled = checkboxField('回复完成时自动朗读', 'enabled');
    enabled.input.checked = voice.enabled === true;
    voiceSec.appendChild(enabled.row);
    var backend = inputField('text', 'backendUrl', {
      placeholder: 'http://127.0.0.1:8199/v1/audio/speech',
      autocomplete: false,
    });
    backend.value = voice.backendUrl || '';
    voiceSec.appendChild(
      field(
        '服务地址',
        backend,
        '可只填基础地址，例如 http://127.0.0.1:8199；会自动补全 /v1/audio/speech。'
      )
    );

    var pair = document.createElement('div');
    pair.className = 'echan-field-grid';
    var apiKey = inputField('password', 'apiKey', { placeholder: '可选', autocomplete: false });
    apiKey.value = voice.apiKey || '';
    pair.appendChild(field('API Key', apiKey));
    var model = inputField('text', 'model', { placeholder: '可选，如 tts-1', autocomplete: false });
    model.value = voice.model || '';
    pair.appendChild(field('模型', model));
    voiceSec.appendChild(pair);

    var pair2 = document.createElement('div');
    pair2.className = 'echan-field-grid';
    var voiceInput = inputField('text', 'voice', {
      placeholder: 'echan',
      list: 'echan-voice-list',
      autocomplete: false,
    });
    voiceInput.value = voice.voice || '';
    var datalist = document.createElement('datalist');
    datalist.id = 'echan-voice-list';
    voiceInput.appendChild(datalist);
    pair2.appendChild(field('音色 / Voice', voiceInput));
    var format = selectField(
      'responseFormat',
      ['pcm', 'wav', 'mp3'],
      ['PCM（speech.cpp）', 'WAV', 'MP3']
    );
    format.value = voice.responseFormat || 'pcm';
    pair2.appendChild(field('响应格式', format));
    voiceSec.appendChild(pair2);

    var pair3 = document.createElement('div');
    pair3.className = 'echan-field-grid';
    var speed = inputField('number', 'speed', {
      min: 0.25,
      max: 4,
      step: 0.05,
      placeholder: '1.0',
    });
    speed.value = voice.speed === null || voice.speed === undefined ? '' : String(voice.speed);
    pair3.appendChild(field('语速', speed, '0.25–4，留空使用后端默认'));
    voiceSec.appendChild(pair3);

    // Clone section
    var cloneSec = sectionHeader(
      '声音克隆（参考音频）',
      '填写磁盘上的参考音频与对应文本；请求会附带 reference_audio、reference_wav_base64 与 reference_text 字段（另可在高级字段里传 prompt_text）。'
    );
    form.appendChild(cloneSec);
    var refRow = document.createElement('div');
    refRow.className = 'echan-inline';
    var refAudio = inputField('text', 'referenceAudio', {
      placeholder: '例如 /home/me/samples/voice.wav 或 voices/my.wav',
      autocomplete: false,
    });
    refAudio.value = voice.referenceAudio || '';
    refRow.appendChild(refAudio);
    var checkBtn = document.createElement('button');
    checkBtn.type = 'button';
    checkBtn.className = 'echan-btn';
    checkBtn.textContent = '检查';
    var checkStatus = document.createElement('span');
    checkStatus.className = 'echan-check-status';
    checkBtn.addEventListener('click', function () {
      checkStatus.textContent = '检查中…';
      host()
        .checkPath(refAudio.value.trim())
        .then(function (result) {
          if (!result || !result.ok) {
            checkStatus.textContent = (result && result.error) || '路径无效';
            checkStatus.className = 'echan-check-status is-error';
          } else if (!result.exists) {
            checkStatus.textContent = '文件不存在';
            checkStatus.className = 'echan-check-status is-error';
          } else if (!result.isFile) {
            checkStatus.textContent = '不是文件';
            checkStatus.className = 'echan-check-status is-error';
          } else {
            checkStatus.textContent = '✓ 已找到（' + formatBytes(result.size) + '）';
            checkStatus.className = 'echan-check-status is-ok';
          }
          checkStatus.title = result && result.path ? result.path : '';
        })
        .catch(function () {
          checkStatus.textContent = '检查失败';
          checkStatus.className = 'echan-check-status is-error';
        });
    });
    refRow.appendChild(checkBtn);
    cloneSec.appendChild(field('参考音频路径', refRow));
    cloneSec.appendChild(checkStatus);

    var refText = inputField('text', 'referenceText', {
      placeholder: '可选：参考音频对应的原文',
      autocomplete: false,
    });
    refText.value = voice.referenceText || '';
    cloneSec.appendChild(field('参考文本', refText));

    var voicesBox = document.createElement('div');
    voicesBox.className = 'echan-voices';
    voicesBox.textContent = '已导入声音：加载中…';
    cloneSec.appendChild(voicesBox);

    var details = document.createElement('details');
    details.className = 'echan-advanced';
    var summary = document.createElement('summary');
    summary.textContent = '高级选项';
    details.appendChild(summary);
    var extra = document.createElement('textarea');
    extra.name = 'extra';
    extra.className = 'echan-input echan-textarea';
    extra.rows = 2;
    extra.placeholder = '{"instructions":"..."}';
    extra.value = voice.extra || '';
    details.appendChild(field('附加请求字段（JSON）', extra));
    cloneSec.appendChild(details);

    // Fallback section
    var fallbackSec = sectionHeader(
      '降级合成',
      '音频后端未配置或不可用时，用元音占位音代替朗读，保持气口和口型；若保存了 TTS 元音样本则优先使用，否则用本地振荡合成。'
    );
    form.appendChild(fallbackSec);
    var fallbackEnabled = checkboxField('后端失败时使用元音降级音', 'fallbackEnabled');
    fallbackEnabled.input.checked = fallback.enabled !== false;
    fallbackSec.appendChild(fallbackEnabled.row);

    var pairF = document.createElement('div');
    pairF.className = 'echan-field-grid';
    var vowelSelect = selectField('vowel', VOWELS, VOWELS);
    vowelSelect.value = fallback.vowel || 'o';
    pairF.appendChild(field('元音', vowelSelect));
    var pitch = inputField('number', 'pitchHz', { min: 80, max: 800, step: 10 });
    pitch.value = String(fallback.pitchHz || 220);
    pairF.appendChild(field('基频（Hz）', pitch));
    fallbackSec.appendChild(pairF);

    var pairF2 = document.createElement('div');
    pairF2.className = 'echan-field-grid';
    var rate = inputField('number', 'rate', { min: 1, max: 20, step: 1 });
    rate.value = String(fallback.rate || 6);
    pairF2.appendChild(field('语速（字符/秒）', rate));
    var volume = inputField('range', 'volume', { min: 0, max: 1, step: 0.05 });
    volume.value = String(fallback.volume === undefined ? 0.5 : fallback.volume);
    var volumeValue = document.createElement('span');
    volumeValue.className = 'echan-range-value';
    volumeValue.textContent = Math.round(Number(volume.value) * 100) + '%';
    volume.addEventListener('input', function () {
      volumeValue.textContent = Math.round(Number(volume.value) * 100) + '%';
    });
    var volumeWrap = document.createElement('div');
    volumeWrap.className = 'echan-range';
    volumeWrap.appendChild(volume);
    volumeWrap.appendChild(volumeValue);
    pairF2.appendChild(field('音量', volumeWrap));
    fallbackSec.appendChild(pairF2);

    var vowelTtsRow = document.createElement('div');
    vowelTtsRow.className = 'echan-inline';
    var vowelGenBtn = document.createElement('button');
    vowelGenBtn.type = 'button';
    vowelGenBtn.className = 'echan-btn';
    vowelGenBtn.textContent = '用 TTS 合成元音并保存';
    vowelGenBtn.title =
      '用当前语音后端合成 o/a/e/i/u 元音样本并保存到 fallback/vowels/；降级播放将优先使用它们';
    var vowelTestBtn = document.createElement('button');
    vowelTestBtn.type = 'button';
    vowelTestBtn.className = 'echan-btn';
    vowelTestBtn.textContent = '试听降级音';
    vowelTtsRow.appendChild(vowelGenBtn);
    vowelTtsRow.appendChild(vowelTestBtn);
    fallbackSec.appendChild(field('TTS 元音样本', vowelTtsRow));
    var vowelTtsStatus = document.createElement('div');
    vowelTtsStatus.className = 'echan-test-status';
    fallbackSec.appendChild(vowelTtsStatus);

    vowelGenBtn.addEventListener('click', function () {
      var snapshot = collectForm();
      if (!snapshot.voice.backendUrl) {
        vowelTtsStatus.textContent = '请先在「语音播报」填写音频后端地址';
        vowelTtsStatus.className = 'echan-test-status is-error';
        return;
      }
      var vowelSettings = JSON.parse(JSON.stringify(snapshot));
      vowelSettings.voice.responseFormat = 'wav';
      vowelGenBtn.disabled = true;
      vowelTestBtn.disabled = true;
      var index = 0;
      function next() {
        if (index >= VOWELS.length) {
          vowelGenBtn.disabled = false;
          vowelTestBtn.disabled = false;
          vowelTtsStatus.textContent =
            '✓ 已保存 5 个元音样本到 fallback/vowels/（降级播放将优先使用）';
          vowelTtsStatus.className = 'echan-test-status is-ok';
          return;
        }
        var v = VOWELS[index];
        index += 1;
        vowelTtsStatus.textContent = '生成中 ' + index + '/' + VOWELS.length + '（' + v + '）…';
        vowelTtsStatus.className = 'echan-test-status';
        host()
          .generateAudio(v, 'fallback/vowels/' + v + '.wav', vowelSettings)
          .then(next)
          .catch(function (error) {
            vowelGenBtn.disabled = false;
            vowelTestBtn.disabled = false;
            vowelTtsStatus.textContent =
              '生成失败（' + v + '）：' + (error && error.message ? error.message : error);
            vowelTtsStatus.className = 'echan-test-status is-error';
          });
      }
      next();
    });

    vowelTestBtn.addEventListener('click', function () {
      var snapshot = collectForm();
      vowelTtsStatus.textContent = '播放中…';
      vowelTtsStatus.className = 'echan-test-status';
      vowelTestBtn.disabled = true;
      host()
        .speak('测试降级元音', {
          test: true,
          placeholder: true,
          settings: snapshot,
          bubble: false,
        })
        .then(function (result) {
          vowelTestBtn.disabled = false;
          if (!result || !result.ok) {
            vowelTtsStatus.textContent = '试听失败：' + ((result && result.error) || '未知错误');
            vowelTtsStatus.className = 'echan-test-status is-error';
          } else if (result.fallbackSource === 'tts-sample') {
            vowelTtsStatus.textContent = '已用 TTS 元音样本播放降级音';
            vowelTtsStatus.className = 'echan-test-status is-ok';
          } else {
            vowelTtsStatus.textContent = '已用本地振荡合成播放降级音（尚未保存 TTS 元音样本）';
            vowelTtsStatus.className = 'echan-test-status is-warn';
          }
        })
        .catch(function (error) {
          vowelTestBtn.disabled = false;
          vowelTtsStatus.textContent =
            '试听失败：' + (error && error.message ? error.message : error);
          vowelTtsStatus.className = 'echan-test-status is-error';
        });
    });

    // Alert prompts section
    var alertSec = sectionHeader(
      '提示音（需要回答 / 任务结束）',
      '需要用户回答（审批或提问）与任务结束时播放短提示。auto：走语音后端（失败时用降级音）；placeholder：始终用元音占位音；file：播放自备音频文件。'
    );
    form.appendChild(alertSec);
    var alertRefs = {};
    [
      { kind: 'ask', label: '需要用户回答时', value: askAlert },
      { kind: 'done', label: '任务结束时', value: doneAlert },
    ].forEach(function (item) {
      var box = document.createElement('div');
      box.className = 'echan-alert-block';
      var check = checkboxField('启用：' + item.label, item.kind + 'Enabled');
      check.input.checked = item.value.enabled !== false;
      box.appendChild(check.row);
      var grid = document.createElement('div');
      grid.className = 'echan-field-grid';
      var mode = selectField(
        item.kind + 'Mode',
        ['auto', 'placeholder', 'file'],
        ['自动（语音后端，失败降级）', '占位元音', '自备音频文件']
      );
      mode.value = item.value.mode || 'auto';
      grid.appendChild(field('方式', mode));
      box.appendChild(grid);
      var row = document.createElement('div');
      row.className = 'echan-inline';
      var text = inputField('text', item.kind + 'Text', { autocomplete: false });
      text.value = item.value.text || '';
      row.appendChild(text);
      var testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'echan-btn';
      testBtn.textContent = '试听';
      var statusEl = document.createElement('div');
      statusEl.className = 'echan-test-status';
      testBtn.addEventListener('click', function () {
        var snapshot = collectForm();
        statusEl.textContent = '播放中…';
        statusEl.className = 'echan-test-status';
        testBtn.disabled = true;
        host()
          .playAlert(item.kind, { test: true, settings: snapshot })
          .then(function (result) {
            testBtn.disabled = false;
            var alertMode = snapshot.alerts[item.kind].mode;
            if (!result || !result.ok) {
              statusEl.textContent = '试听失败：' + ((result && result.error) || '未知错误');
              statusEl.className = 'echan-test-status is-error';
            } else if (result.degraded) {
              statusEl.textContent =
                (alertMode === 'file'
                  ? '已用占位音播放（自备音频不可用：'
                  : '已用占位音播放（后端不可用：') +
                (result.backendError || '未知原因') +
                '）';
              statusEl.className = 'echan-test-status is-warn';
            } else if (alertMode === 'placeholder') {
              statusEl.textContent = '已用占位音播放';
              statusEl.className = 'echan-test-status is-ok';
            } else if (alertMode === 'file') {
              statusEl.textContent = '已播放自备音频';
              statusEl.className = 'echan-test-status is-ok';
            } else {
              statusEl.textContent = '已通过语音后端播放';
              statusEl.className = 'echan-test-status is-ok';
            }
          })
          .catch(function (error) {
            testBtn.disabled = false;
            statusEl.textContent = '试听失败：' + (error && error.message ? error.message : error);
            statusEl.className = 'echan-test-status is-error';
          });
      });
      row.appendChild(testBtn);
      box.appendChild(field('提示文本', row));

      var fileRow = document.createElement('div');
      fileRow.className = 'echan-inline';
      var fileInput = inputField('text', item.kind + 'File', {
        placeholder: 'prompts/' + item.kind + '.wav',
        autocomplete: false,
      });
      fileInput.value = item.value.file || '';
      fileRow.appendChild(fileInput);
      var checkFileBtn = document.createElement('button');
      checkFileBtn.type = 'button';
      checkFileBtn.className = 'echan-btn';
      checkFileBtn.textContent = '检查';
      var fileStatus = document.createElement('div');
      fileStatus.className = 'echan-check-status';
      checkFileBtn.addEventListener('click', function () {
        fileStatus.textContent = '检查中…';
        fileStatus.className = 'echan-check-status';
        host()
          .checkPath(fileInput.value.trim())
          .then(function (result) {
            if (!result || !result.ok) {
              fileStatus.textContent = (result && result.error) || '路径无效';
              fileStatus.className = 'echan-check-status is-error';
            } else if (!result.exists) {
              fileStatus.textContent = '文件不存在';
              fileStatus.className = 'echan-check-status is-error';
            } else if (!result.isFile) {
              fileStatus.textContent = '不是文件';
              fileStatus.className = 'echan-check-status is-error';
            } else {
              fileStatus.textContent = '✓ 已找到（' + formatBytes(result.size) + '）';
              fileStatus.className = 'echan-check-status is-ok';
            }
            fileStatus.title = result && result.path ? result.path : '';
          })
          .catch(function () {
            fileStatus.textContent = '检查失败';
            fileStatus.className = 'echan-check-status is-error';
          });
      });
      fileRow.appendChild(checkFileBtn);
      var genBtn = document.createElement('button');
      genBtn.type = 'button';
      genBtn.className = 'echan-btn';
      genBtn.textContent = '生成并保存';
      genBtn.title = '用当前 TTS 后端合成提示文本并保存到该路径';
      genBtn.addEventListener('click', function () {
        var snapshot = collectForm();
        var out = fileInput.value.trim() || 'prompts/' + item.kind + '.wav';
        fileInput.value = out;
        fileStatus.textContent = '生成中…';
        fileStatus.className = 'echan-check-status';
        genBtn.disabled = true;
        host()
          .generateAudio(text.value, out, snapshot)
          .then(function (data) {
            genBtn.disabled = false;
            fileStatus.textContent =
              '✓ 已生成：' + data.path + '（' + formatBytes(data.bytes) + '）';
            fileStatus.className = 'echan-check-status is-ok';
            mode.value = 'file';
          })
          .catch(function (error) {
            genBtn.disabled = false;
            fileStatus.textContent =
              '生成失败：' + (error && error.message ? error.message : error);
            fileStatus.className = 'echan-check-status is-error';
          });
      });
      fileRow.appendChild(genBtn);
      box.appendChild(field('自备音频文件', fileRow));
      box.appendChild(fileStatus);
      box.appendChild(statusEl);
      alertSec.appendChild(box);
      alertRefs[item.kind] = { enabled: check.input, mode: mode, text: text, file: fileInput };
    });

    // Interaction reactions section
    var interactionSec = sectionHeader(
      '互动反应（点击猫娘）',
      '单击头部、单击身体、双击时的气泡与预生成音频；点击时只播放已保存文件，不现场合成。正在朗读时点击会先停止当前朗读，互动音频播放期间新的自动朗读会等它播完。'
    );
    form.appendChild(interactionSec);
    var interactionRefs = {};
    var interactionLabels = {
      pat: '单击头部（摸头）',
      shy: '单击身体',
      surprised: '双击',
    };
    INTERACTION_KINDS.forEach(function (kind) {
      var item = (interactions && interactions[kind]) || DEFAULT_SETTINGS.interactions[kind];
      var box = document.createElement('div');
      box.className = 'echan-alert-block';
      var text = inputField('text', kind + 'InteractionText', { autocomplete: false });
      text.value = item.text || '';
      box.appendChild(field(interactionLabels[kind] + ' 气泡文本', text));

      var fileRow = document.createElement('div');
      fileRow.className = 'echan-inline';
      var fileInput = inputField('text', kind + 'InteractionFile', {
        placeholder: 'interactions/' + kind + '.wav',
        autocomplete: false,
      });
      fileInput.value = item.file || 'interactions/' + kind + '.wav';
      fileRow.appendChild(fileInput);
      var genBtn = document.createElement('button');
      genBtn.type = 'button';
      genBtn.className = 'echan-btn';
      genBtn.textContent = '生成并保存';
      genBtn.title = '用当前 TTS 后端合成上面的气泡文本并保存为预生成互动音频';
      var testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'echan-btn';
      testBtn.textContent = '试听';
      var statusEl = document.createElement('div');
      statusEl.className = 'echan-test-status';

      genBtn.addEventListener('click', function () {
        var snapshot = collectForm();
        if (!snapshot.voice.backendUrl) {
          statusEl.textContent = '请先在「语音播报」填写音频后端地址';
          statusEl.className = 'echan-test-status is-error';
          return;
        }
        var genSettings = JSON.parse(JSON.stringify(snapshot));
        genSettings.voice.responseFormat = 'wav';
        var out = fileInput.value.trim() || 'interactions/' + kind + '.wav';
        fileInput.value = out;
        statusEl.textContent = '生成中…';
        statusEl.className = 'echan-test-status';
        genBtn.disabled = true;
        testBtn.disabled = true;
        host()
          .generateAudio(text.value, out, genSettings)
          .then(function (data) {
            genBtn.disabled = false;
            testBtn.disabled = false;
            fileInput.value = data.path;
            statusEl.textContent =
              '✓ 已预生成并保存：' + data.path + '（' + formatBytes(data.bytes) + '）';
            statusEl.className = 'echan-test-status is-ok';
          })
          .catch(function (error) {
            testBtn.disabled = false;
            genBtn.disabled = false;
            statusEl.textContent = '生成失败：' + (error && error.message ? error.message : error);
            statusEl.className = 'echan-test-status is-error';
          });
      });

      testBtn.addEventListener('click', function () {
        var snapshot = collectForm();
        statusEl.textContent = '播放中…';
        statusEl.className = 'echan-test-status';
        testBtn.disabled = true;
        host()
          .playInteraction(kind, { test: true, settings: snapshot })
          .then(function (result) {
            testBtn.disabled = false;
            if (result && result.bubbleOnly) {
              statusEl.textContent = '已显示气泡，但音频不可用：' + (result.error || '未知原因');
              statusEl.className = 'echan-test-status is-warn';
            } else if (!result || !result.ok) {
              statusEl.textContent = '试听失败：' + ((result && result.error) || '未知错误');
              statusEl.className = 'echan-test-status is-error';
            } else {
              statusEl.textContent = '已播放预生成互动音频并显示气泡';
              statusEl.className = 'echan-test-status is-ok';
            }
          })
          .catch(function (error) {
            testBtn.disabled = false;
            statusEl.textContent = '试听失败：' + (error && error.message ? error.message : error);
            statusEl.className = 'echan-test-status is-error';
          });
      });

      fileRow.appendChild(genBtn);
      fileRow.appendChild(testBtn);
      box.appendChild(field('预生成音频文件', fileRow));
      box.appendChild(statusEl);
      interactionSec.appendChild(box);
      interactionRefs[kind] = { text: text, file: fileInput };
    });

    // Test section
    var testSec = sectionHeader('试听', '先用当前表单里的设置测试，保存前也能试听。');
    form.appendChild(testSec);
    var testRow = document.createElement('div');
    testRow.className = 'echan-inline';
    var testText = inputField('text', 'testText', { autocomplete: false });
    testText.value = 'おじさん、テスト全部通ったよ。えらいでしょ？';
    testRow.appendChild(testText);
    var testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'echan-btn';
    testBtn.textContent = '试听';
    var testStatus = document.createElement('div');
    testStatus.className = 'echan-test-status';
    testBtn.addEventListener('click', function () {
      var snapshot = collectForm();
      testStatus.textContent = '合成中…';
      testStatus.className = 'echan-test-status';
      testBtn.disabled = true;
      host()
        .speak(testText.value, { test: true, settings: snapshot, bubble: true })
        .then(function (result) {
          testBtn.disabled = false;
          if (!result || !result.ok) {
            testStatus.textContent = '试听失败：' + ((result && result.error) || '未知错误');
            testStatus.className = 'echan-test-status is-error';
          } else if (result.degraded) {
            testStatus.textContent =
              '已播放降级元音（后端不可用：' + (result.backendError || '未知原因') + '）';
            testStatus.className = 'echan-test-status is-warn';
          } else {
            testStatus.textContent = '已发送到音频后端播放';
            testStatus.className = 'echan-test-status is-ok';
          }
        })
        .catch(function (error) {
          testBtn.disabled = false;
          testStatus.textContent = '试听失败：' + (error && error.message ? error.message : error);
          testStatus.className = 'echan-test-status is-error';
        });
    });
    testRow.appendChild(testBtn);
    testSec.appendChild(field('试听文本', testRow));
    testSec.appendChild(testStatus);

    var saveRow = document.createElement('div');
    saveRow.className = 'echan-inline';
    var savePath = inputField('text', 'saveAudioPath', {
      placeholder: 'prompts/placeholder.wav',
      autocomplete: false,
    });
    savePath.value = 'prompts/placeholder.wav';
    saveRow.appendChild(savePath);
    var saveGenBtn = document.createElement('button');
    saveGenBtn.type = 'button';
    saveGenBtn.className = 'echan-btn';
    saveGenBtn.textContent = '用 TTS 合成并保存';
    var saveStatus = document.createElement('div');
    saveStatus.className = 'echan-test-status';
    saveGenBtn.addEventListener('click', function () {
      var snapshot = collectForm();
      var out = savePath.value.trim() || 'prompts/placeholder.wav';
      savePath.value = out;
      saveStatus.textContent = '生成中…';
      saveStatus.className = 'echan-test-status';
      saveGenBtn.disabled = true;
      host()
        .generateAudio(testText.value, out, snapshot)
        .then(function (data) {
          saveGenBtn.disabled = false;
          saveStatus.textContent = '✓ 已生成：' + data.path + '（' + formatBytes(data.bytes) + '）';
          saveStatus.className = 'echan-test-status is-ok';
        })
        .catch(function (error) {
          saveGenBtn.disabled = false;
          saveStatus.textContent = '生成失败：' + (error && error.message ? error.message : error);
          saveStatus.className = 'echan-test-status is-error';
        });
    });
    saveRow.appendChild(saveGenBtn);
    testSec.appendChild(field('保存为占位音频（WAV）', saveRow));
    testSec.appendChild(saveStatus);

    // Footer
    var footer = document.createElement('div');
    footer.className = 'echan-settings-foot';
    var status = document.createElement('span');
    status.className = 'echan-settings-status';
    var resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'echan-btn';
    resetBtn.textContent = '恢复默认';
    resetBtn.addEventListener('click', function () {
      fillForm(
        DEFAULT_SETTINGS.voice,
        DEFAULT_SETTINGS.fallback,
        DEFAULT_SETTINGS.alerts,
        DEFAULT_SETTINGS.interactions
      );
    });
    var spacer = document.createElement('span');
    spacer.className = 'echan-spacer';
    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'echan-btn';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', closeSettingsModal);
    var saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'echan-btn echan-btn-primary';
    saveBtn.textContent = '保存';
    saveBtn.addEventListener('click', function () {
      var next = collectForm();
      status.textContent = '保存中…';
      status.className = 'echan-settings-status';
      saveBtn.disabled = true;
      host()
        .saveSettings(next)
        .then(function (saved) {
          settings = saved;
          saveBtn.disabled = false;
          closeSettingsModal();
        })
        .catch(function (error) {
          saveBtn.disabled = false;
          status.textContent = error && error.message ? error.message : String(error);
          status.className = 'echan-settings-status is-error';
        });
    });
    footer.appendChild(status);
    footer.appendChild(resetBtn);
    footer.appendChild(spacer);
    footer.appendChild(cancelBtn);
    footer.appendChild(saveBtn);
    dialog.appendChild(footer);

    var inputs = {
      enabled: enabled.input,
      backendUrl: backend,
      apiKey: apiKey,
      model: model,
      voice: voiceInput,
      responseFormat: format,
      speed: speed,
      referenceAudio: refAudio,
      referenceText: refText,
      extra: extra,
      fallbackEnabled: fallbackEnabled.input,
      vowel: vowelSelect,
      pitchHz: pitch,
      rate: rate,
      volume: volume,
      askEnabled: alertRefs.ask.enabled,
      askMode: alertRefs.ask.mode,
      askText: alertRefs.ask.text,
      askFile: alertRefs.ask.file,
      doneEnabled: alertRefs.done.enabled,
      doneMode: alertRefs.done.mode,
      doneText: alertRefs.done.text,
      doneFile: alertRefs.done.file,
      patInteractionText: interactionRefs.pat.text,
      patInteractionFile: interactionRefs.pat.file,
      shyInteractionText: interactionRefs.shy.text,
      shyInteractionFile: interactionRefs.shy.file,
      surprisedInteractionText: interactionRefs.surprised.text,
      surprisedInteractionFile: interactionRefs.surprised.file,
    };

    function fillForm(v, fb, al, inter) {
      inputs.enabled.checked = v.enabled === true;
      inputs.backendUrl.value = v.backendUrl || '';
      inputs.apiKey.value = v.apiKey || '';
      inputs.model.value = v.model || '';
      inputs.voice.value = v.voice || '';
      inputs.responseFormat.value = v.responseFormat || 'pcm';
      inputs.speed.value = v.speed === null || v.speed === undefined ? '' : String(v.speed);
      inputs.referenceAudio.value = v.referenceAudio || '';
      inputs.referenceText.value = v.referenceText || '';
      inputs.extra.value = v.extra || '';
      inputs.fallbackEnabled.checked = fb.enabled !== false;
      inputs.vowel.value = fb.vowel || 'o';
      inputs.pitchHz.value = String(fb.pitchHz || 220);
      inputs.rate.value = String(fb.rate || 6);
      inputs.volume.value = String(fb.volume === undefined ? 0.5 : fb.volume);
      volumeValue.textContent = Math.round(Number(inputs.volume.value) * 100) + '%';
      var ask = (al && al.ask) || DEFAULT_SETTINGS.alerts.ask;
      var done = (al && al.done) || DEFAULT_SETTINGS.alerts.done;
      inputs.askEnabled.checked = ask.enabled !== false;
      inputs.askMode.value = ask.mode || 'auto';
      inputs.askText.value = ask.text || '';
      inputs.askFile.value = ask.file || '';
      inputs.doneEnabled.checked = done.enabled !== false;
      inputs.doneMode.value = done.mode || 'auto';
      inputs.doneText.value = done.text || '';
      inputs.doneFile.value = done.file || '';
      var interaction = inter || DEFAULT_SETTINGS.interactions;
      var pat = (interaction && interaction.pat) || DEFAULT_SETTINGS.interactions.pat;
      var shy = (interaction && interaction.shy) || DEFAULT_SETTINGS.interactions.shy;
      var surprised =
        (interaction && interaction.surprised) || DEFAULT_SETTINGS.interactions.surprised;
      inputs.patInteractionText.value = pat.text || '';
      inputs.patInteractionFile.value = pat.file || '';
      inputs.shyInteractionText.value = shy.text || '';
      inputs.shyInteractionFile.value = shy.file || '';
      inputs.surprisedInteractionText.value = surprised.text || '';
      inputs.surprisedInteractionFile.value = surprised.file || '';
      checkStatus.textContent = '';
    }

    function collectForm() {
      var speedText = inputs.speed.value.trim();
      var speedNumber = Number(speedText);
      return {
        voice: {
          enabled: inputs.enabled.checked,
          backendUrl: inputs.backendUrl.value.trim(),
          apiKey: inputs.apiKey.value.trim(),
          model: inputs.model.value.trim(),
          voice: inputs.voice.value.trim() || 'echan',
          responseFormat: inputs.responseFormat.value,
          speed: speedText === '' || !Number.isFinite(speedNumber) ? null : speedNumber,
          referenceAudio: inputs.referenceAudio.value.trim(),
          referenceText: inputs.referenceText.value.trim(),
          extra: inputs.extra.value.trim(),
        },
        fallback: {
          enabled: inputs.fallbackEnabled.checked,
          vowel: inputs.vowel.value,
          pitchHz: Number(inputs.pitchHz.value) || 220,
          rate: Number(inputs.rate.value) || 6,
          volume: Number(inputs.volume.value),
        },
        alerts: {
          ask: {
            enabled: inputs.askEnabled.checked,
            mode: inputs.askMode.value,
            text: inputs.askText.value.trim(),
            file: inputs.askFile.value.trim(),
          },
          done: {
            enabled: inputs.doneEnabled.checked,
            mode: inputs.doneMode.value,
            text: inputs.doneText.value.trim(),
            file: inputs.doneFile.value.trim(),
          },
        },
        interactions: {
          pat: {
            text: inputs.patInteractionText.value.trim(),
            file: inputs.patInteractionFile.value.trim(),
          },
          shy: {
            text: inputs.shyInteractionText.value.trim(),
            file: inputs.shyInteractionFile.value.trim(),
          },
          surprised: {
            text: inputs.surprisedInteractionText.value.trim(),
            file: inputs.surprisedInteractionFile.value.trim(),
          },
        },
      };
    }

    fillForm(voice, fallback, alerts, interactions);

    host()
      .listVoices()
      .then(function (voices) {
        voiceFiles = Array.isArray(voices) ? voices : [];
        datalist.innerHTML = '';
        voiceFiles.forEach(function (item) {
          var option = document.createElement('option');
          option.value = item.name;
          datalist.appendChild(option);
        });
        voicesBox.innerHTML = '';
        if (!voiceFiles.length) {
          voicesBox.textContent =
            '已导入声音：暂无（将 .voice.gguf 放到 echan 数据目录的 models/voices/）';
          return;
        }
        var label = document.createElement('span');
        label.textContent = '已导入声音：';
        voicesBox.appendChild(label);
        voiceFiles.forEach(function (item) {
          var button = document.createElement('button');
          button.type = 'button';
          button.className = 'echan-chip';
          button.textContent = item.name;
          button.title = item.path || item.name;
          button.addEventListener('click', function () {
            inputs.voice.value = item.name;
          });
          voicesBox.appendChild(button);
        });
      })
      .catch(function () {
        voicesBox.textContent = '已导入声音：读取失败';
      });

    document.body.appendChild(modal);
    var focusable = dialog.querySelector('input, select, textarea, button');
    if (focusable) focusable.focus();
  }

  function formatBytes(size) {
    var value = Number(size) || 0;
    if (value < 1024) return value + ' B';
    if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB';
    return (value / (1024 * 1024)).toFixed(1) + ' MB';
  }

  // --- global close handlers ---

  document.addEventListener(
    'pointerdown',
    function (event) {
      if (modal) {
        if (event.target === modal) closeSettingsModal();
        return;
      }
      if (!menu) return;
      var target = event.target;
      var insideMenu = menu.contains(target);
      var insideSubmenu = submenu && submenu.contains(target);
      if (!insideMenu && !insideSubmenu) {
        closeMenu();
      } else if (!insideSubmenu && !(target.closest && target.closest('.echan-sub-trigger'))) {
        closeSubmenu();
      }
    },
    true
  );

  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    if (modal) closeSettingsModal();
    else if (menu) closeMenu();
  });

  window.__echanOverlay = {
    over: function (over) {
      if (!root) return;
      root.style.pointerEvents = state.hidden ? 'none' : over ? 'auto' : 'none';
    },
    moveBy: function (dx, dy) {
      state.left = (state.left || 0) + dx;
      state.top = (state.top || 0) + dy;
      state.anchorX = null;
      state.anchorY = null;
      geometry();
      save();
    },
    dragEnd: function () {
      snapEdges();
      save();
    },
    scale: function (delta) {
      state.scale = clamp(state.scale + (delta > 0 ? -0.1 : 0.1), SCALE_MIN, SCALE_MAX);
      geometry();
      save();
    },
    menu: function (x, y) {
      openMenu(x, y);
    },
    ui: function (next) {
      ui = Object.assign({}, ui, next);
      if (menu) {
        var x = parseFloat(menu.style.left);
        var y = parseFloat(menu.style.top);
        openMenu(x, y);
      }
    },
    settings: function (next) {
      if (!next) return;
      settings = next;
      if (menu) {
        var x = parseFloat(menu.style.left);
        var y = parseFloat(menu.style.top);
        openMenu(x, y);
      }
    },
    speaking: function (next) {
      speakingNow = next === true;
      if (menu) {
        var x = parseFloat(menu.style.left);
        var y = parseFloat(menu.style.top);
        openMenu(x, y);
      }
    },
    ready: function (cues, next, nextSettings) {
      if (Array.isArray(cues)) cueList = cues;
      if (next) ui = Object.assign({}, ui, next);
      if (nextSettings) settings = nextSettings;
      if (root) root.classList.add('echan-ready');
    },
  };

  window.addEventListener('resize', function () {
    geometry();
    closeMenu();
  });

  function start() {
    style();
    if (state.hidden) showDot();
    else mount();
  }

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start);
})();
