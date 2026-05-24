// xterm.js global detection (handles different UMD export styles)
const TermClass = (typeof window.Terminal === 'function') ? window.Terminal
  : (window.Terminal && window.Terminal.Terminal) ? window.Terminal.Terminal
  : null;
const FitAddonClass = (window.FitAddon && window.FitAddon.FitAddon) ? window.FitAddon.FitAddon
  : (typeof window.FitAddon === 'function') ? window.FitAddon
  : null;

if (!TermClass) {
  alert('Failed to load xterm.js');
}

class WebTerminal {
  constructor() {
    this.ws = null;
    this.terminals = {};    // tab -> { term, fitAddon }
    this.activeTab = 'claude';
    this.attached = {};     // tab -> bool
    this.exited = {};       // tab -> bool
    this.lastInput = '';    // track last input for "Copy Input"
    this.inputBuffer = '';  // current line buffer before Enter
    this.reconnectDelay = 1000;
    this.maxReconnectDelay = 16000;
    this._resizeTimeout = null;
    this._lastSize = {};    // tab -> { cols, rows }
  }

  async init() {
    const params = new URLSearchParams(window.location.search);
    const projectPath = params.get('project');

    try {
      if (projectPath) {
        this.project = { name: decodeURIComponent(projectPath).split('/').pop(), path: decodeURIComponent(projectPath) };
      } else {
        const res = await fetch('/api/current-project');
        if (res.status === 401) { window.location.href = '/login.html'; return; }
        const data = await res.json();
        if (!data.project) { window.location.href = '/projects.html'; return; }
        this.project = data.project;
      }
    } catch (e) {
      window.location.href = '/login.html';
      return;
    }

    document.getElementById('projectName').textContent = this.project.name;
    document.getElementById('projectPath').textContent = this.project.path;

    this._createTerminal('claude');
    this._createTerminal('shell');

    this._setupTabs();
    this._setupButtons();
    this._setupSwitchBtn();
    this._setupPasteModal();
    this._setupTextInput();
    this._startInputSync();

    // Wait for layout + fonts, then open terminals and connect
    const start = () => {
      document.fonts.ready.then(() => {
        // Extra delay ensures layout is fully stable after page reload
        setTimeout(() => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              for (const item of this._pendingOpen) {
                const { tab, term, fitAddon, container } = item;
                term.open(container);
                term.textarea.setAttribute('inputmode', 'none');
                term.textarea.setAttribute('autocomplete', 'off');
                term.textarea.setAttribute('autocorrect', 'off');
                term.textarea.setAttribute('autocapitalize', 'off');
                this._setupTouchScroll(container, term);
                fitAddon.fit();
                // If container had zero dimensions, retry after a delay
                if (term.cols === 0 || term.rows === 0) {
                  setTimeout(() => { fitAddon.fit(); }, 200);
                }
              }
              this._pendingOpen = null;
              this._setupResize();
              this._connect();
              // Final safety net: re-fit after everything settles
              setTimeout(() => {
                this._fitAndResize('claude');
                this._fitAndResize('shell');
              }, 500);
            });
          });
        }, 100);
      });
    };
    if (document.readyState === 'complete') {
      start();
    } else {
      window.addEventListener('load', start);
    }
  }

  _createTerminal(tab) {
    const container = document.getElementById(`term-${tab}`);
    const term = new TermClass({
      cursorBlink: true,
      fontSize: 14,
      scrollback: 1000,
      fontFamily: "'JetBrainsMono Nerd Font', 'Cascadia Code', 'Fira Code', Menlo, Monaco, 'Courier New', monospace",
      theme: {
        background: '#1e1e2e',
        foreground: '#cdd6f4',
        cursor: '#f5e0dc',
        selectionBackground: '#585b7080',
        black: '#45475a',
        red: '#f38ba8',
        green: '#a6e3a1',
        yellow: '#f9e2af',
        blue: '#89b4fa',
        magenta: '#f5c2e7',
        cyan: '#94e2d5',
        white: '#bac2de',
        brightBlack: '#585b70',
        brightRed: '#f38ba8',
        brightGreen: '#a6e3a1',
        brightYellow: '#f9e2af',
        brightBlue: '#89b4fa',
        brightMagenta: '#f5c2e7',
        brightCyan: '#94e2d5',
        brightWhite: '#a6adc8'
      },
      allowProposedApi: true
    });

    const fitAddon = new FitAddonClass();
    term.loadAddon(fitAddon);
    // Defer open until layout is ready - stored for later
    this._pendingOpen = this._pendingOpen || [];
    this._pendingOpen.push({ tab, term, fitAddon, container });

    term.onData((data) => {
      for (const ch of data) {
        if (ch === '\r' || ch === '\n') {
          if (this.inputBuffer.length > 0) {
            this.lastInput = this.inputBuffer;
          }
          this.inputBuffer = '';
        } else if (ch === '\x7f') {
          this.inputBuffer = this.inputBuffer.slice(0, -1);
        } else if (ch >= ' ') {
          this.inputBuffer += ch;
        }
      }
      this._send({ type: 'input', tab, data });
    });

    this.terminals[tab] = { term, fitAddon };
    this.attached[tab] = false;
    this.exited[tab] = false;
    this._lastSize[tab] = null;
  }

  // Only fit locally - does NOT send resize to server
  _fitTerminal(tab) {
    const t = this.terminals[tab];
    if (!t) return;
    try { t.fitAddon.fit(); } catch (e) { /* ignore */ }
  }

  // Fit and send resize to server if size changed
  _fitAndResize(tab) {
    const t = this.terminals[tab];
    if (!t) return;
    const oldCols = t.term.cols;
    const oldRows = t.term.rows;
    try { t.fitAddon.fit(); } catch (e) { /* ignore */ }
    const newCols = t.term.cols;
    const newRows = t.term.rows;
    if (newCols !== oldCols || newRows !== oldRows) {
      this._sendResize(tab, newCols, newRows);
    }
  }

  _sendResize(tab, cols, rows) {
    const last = this._lastSize[tab];
    if (last && last.cols === cols && last.rows === rows) return;
    this._lastSize[tab] = { cols, rows };
    if (this.attached[tab] && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this._send({ type: 'resize', tab, cols, rows });
    }
  }

  // --- WebSocket ---

  _connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const projectParam = encodeURIComponent(this.project.path);
    this.ws = new WebSocket(`${proto}//${location.host}/ws/terminal?project=${projectParam}`);

    this.ws.addEventListener('open', () => {
      this.reconnectDelay = 1000;
      // Fit to get correct cols/rows, then attach
      this._fitTerminal('claude');
      this._fitTerminal('shell');
      if (!this.exited['claude']) this._attachTab('claude');
      if (!this.exited['shell']) this._attachTab('shell');
      // Delayed re-fit as safety net for cached page reloads
      setTimeout(() => {
        this._fitAndResize('claude');
        this._fitAndResize('shell');
      }, 300);
    });

    this.ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch (e) { return; }
      this._handleMessage(msg);
    });

    this.ws.addEventListener('close', () => {
      setTimeout(() => {
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay);
        this._connect();
      }, this.reconnectDelay);
    });

    this.ws.addEventListener('error', () => {});
  }

  _send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  _attachTab(tab) {
    const t = this.terminals[tab];
    if (!t) return;
    const cols = t.term.cols;
    const rows = t.term.rows;
    this._lastSize[tab] = { cols, rows };
    this._send({ type: 'attach', tab, cols, rows });
    this.attached[tab] = true;
    this.exited[tab] = false;
  }

  _handleMessage(msg) {
    const tab = msg.tab;
    const t = this.terminals[tab];
    if (!t) return;

    switch (msg.type) {
      case 'output':
        t.term.write(msg.data);
        break;
      case 'exit':
        this.exited[tab] = true;
        if (tab === this.activeTab) {
          this._showOverlay(`Session exited (code ${msg.code})`);
        }
        break;
      case 'error':
        showToast(msg.message || 'Error');
        break;
    }
  }

  // --- Tab switching ---

  _setupTabs() {
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.tab;
        if (tab === this.activeTab) return;
        this._switchTab(tab);
      });
    });
  }

  _switchTab(tab) {
    document.querySelector(`.tab-btn[data-tab="${this.activeTab}"]`).classList.remove('active');
    document.getElementById(`term-${this.activeTab}`).classList.remove('active');

    this.activeTab = tab;

    document.querySelector(`.tab-btn[data-tab="${tab}"]`).classList.add('active');
    document.getElementById(`term-${tab}`).classList.add('active');

    setTimeout(() => {
      this._fitAndResize(tab);
      if (this.exited[tab]) {
        this._showOverlay('Session exited');
      } else {
        this._hideOverlay();
      }
    }, 50);
  }

  // --- Overlay ---

  _showOverlay(msg) {
    document.getElementById('statusMsg').textContent = msg;
    document.getElementById('statusOverlay').classList.remove('hidden');
  }

  _hideOverlay() {
    document.getElementById('statusOverlay').classList.add('hidden');
  }

  // --- Buttons ---

  _setupButtons() {
    document.querySelectorAll('.btn-key').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        this._handleAction(btn.dataset.action);
      });
    });
  }

  _handleAction(action) {
    switch (action) {
      case 'paste': this._handlePaste(); break;
      case 'tab': this._send({ type: 'input', tab: this.activeTab, data: '\t' }); break;
      case 'enter': this._send({ type: 'input', tab: this.activeTab, data: '\r' }); break;
      case 'esc': this._send({ type: 'input', tab: this.activeTab, data: '\x1b' }); break;
      case 'ctrlc': this._send({ type: 'input', tab: this.activeTab, data: '\x03' }); break;
      case 'up': this._send({ type: 'input', tab: this.activeTab, data: '\x1b[A' }); break;
      case 'down': this._send({ type: 'input', tab: this.activeTab, data: '\x1b[B' }); break;
      case 'right': this._send({ type: 'input', tab: this.activeTab, data: '\x1b[C' }); this._forceSyncInput(); break;
      case 'left': this._send({ type: 'input', tab: this.activeTab, data: '\x1b[D' }); break;
      case 'pageUp': this._scrollPages(-1); break;
      case 'pageDown': this._scrollPages(1); break;
      case 'scrollTop': this._scrollTop(); break;
      case 'scrollBottom': this._scrollBottom(); break;
      case 'clear': this.terminals[this.activeTab].term.clear(); break;
      case 'copyOutput': this._copyOutput(); break;
      case 'copyInput': this._copyLastInput(); break;
    }
  }

  _startInputSync() {
    const input = document.getElementById('cmdInput');
    let lastText = '';
    setInterval(() => {
      if (document.activeElement === input) return;
      const cmd = this._getCurrentCmd();
      if (cmd !== lastText) {
        this._pollSyncing = true;
        input.value = cmd;
        this._pollSyncing = false;
        lastText = cmd;
      }
    }, 100);
  }

  async _handlePaste() {
    if (navigator.clipboard && navigator.clipboard.readText) {
      try {
        const text = await navigator.clipboard.readText();
        if (text) { this._send({ type: 'input', tab: this.activeTab, data: text }); return; }
      } catch (e) {}
    }
    document.getElementById('pasteModal').classList.remove('hidden');
    document.getElementById('pasteText').value = '';
    document.getElementById('pasteText').focus();
  }

  _setupPasteModal() {
    document.getElementById('pasteCancel').addEventListener('click', () => {
      document.getElementById('pasteModal').classList.add('hidden');
    });
    document.getElementById('pasteSend').addEventListener('click', () => {
      const text = document.getElementById('pasteText').value;
      if (text) this._send({ type: 'input', tab: this.activeTab, data: text });
      document.getElementById('pasteModal').classList.add('hidden');
    });
  }

  _copyOutput() {
    const t = this.terminals[this.activeTab];
    if (!t) return;
    const buffer = t.term.buffer.active;
    const lines = [];
    for (let i = 0; i < buffer.length; i++) {
      lines.push(buffer.getLine(i).translateToString(true));
    }
    this._copyToClipboard(lines.join('\n'));
  }

  _copyLastInput() {
    if (this.lastInput) { this._copyToClipboard(this.lastInput); }
    else { showToast('No input to copy'); }
  }

  _copyToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => showToast('Copied')).catch(() => showToast('Copy failed'));
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); showToast('Copied'); } catch (e) { showToast('Copy failed'); }
      document.body.removeChild(ta);
    }
  }

  // --- Resize ---

  _setupResize() {
    const observer = new ResizeObserver(() => {
      clearTimeout(this._resizeTimeout);
      this._resizeTimeout = setTimeout(() => {
        this._fitAndResize('claude');
        this._fitAndResize('shell');
      }, 200);
    });
    observer.observe(document.getElementById('terminalWrapper'));
  }

  // --- Switch Project ---

  _setupSwitchBtn() {
    document.getElementById('switchBtn').addEventListener('click', () => {
      window.location.href = '/projects.html';
    });
  }

  // --- Text Input ---

  _setupTextInput() {
    const input = document.getElementById('cmdInput');
    const sendBtn = document.getElementById('cmdSend');
    let baseText = '';
    let debounceTimer = null;
    this._pollSyncing = false;

    input.addEventListener('focus', () => { baseText = this._getCurrentCmd(); });

    input.addEventListener('input', () => {
      if (this._pollSyncing) return;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        const newText = input.value;
        const data = '\x7f'.repeat(baseText.length) + newText;
        this._send({ type: 'input', tab: this.activeTab, data });
        baseText = newText;
      }, 30);
    });

    const sendText = () => {
      const text = input.value;
      this.lastInput = text;
      this._send({ type: 'input', tab: this.activeTab, data: '\r' });
      input.value = '';
      baseText = '';
    };

    sendBtn.addEventListener('click', sendText);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); sendText(); }
    });
  }

  _forceSyncInput() {
    setTimeout(() => {
      const cmd = this._getCurrentCmd();
      this._pollSyncing = true;
      document.getElementById('cmdInput').value = cmd;
      this._pollSyncing = false;
    }, 100);
  }

  _getCurrentCmd() {
    const t = this.terminals[this.activeTab];
    if (!t) return '';
    const buffer = t.term.buffer.active;
    const line = buffer.getLine(buffer.cursorY);
    if (!line) return '';
    const cursorX = buffer.cursorX;
    let text = '';
    for (let i = 0; i < cursorX; i++) {
      text += line.getCell(i).getChars();
    }
    const markerIdx = Math.max(text.lastIndexOf('❯'), text.lastIndexOf('➜'));
    if (markerIdx >= 0) return text.substring(markerIdx + 1).trimStart();
    const promptIdx = Math.max(
      text.lastIndexOf('$ '), text.lastIndexOf('# '),
      text.lastIndexOf('> '), text.lastIndexOf('% ')
    );
    if (promptIdx >= 0) return text.substring(promptIdx + 2);
    return text;
  }

  // --- Scroll Helpers ---

  _getViewport() {
    const container = document.getElementById(`term-${this.activeTab}`);
    return container ? container.querySelector('.xterm-viewport') : null;
  }

  _scrollPages(dir) {
    const vp = this._getViewport();
    if (!vp) return;
    vp.scrollTop += dir * vp.clientHeight * 0.8;
  }

  _scrollTop() {
    const vp = this._getViewport();
    if (!vp) return;
    vp.scrollTop = 0;
  }

  _scrollBottom() {
    const vp = this._getViewport();
    if (!vp) return;
    vp.scrollTop = vp.scrollHeight;
  }

  // --- Touch Scroll for Mobile ---

  _setupTouchScroll(container, term) {
    let lastY = 0;
    const viewport = container.querySelector('.xterm-viewport');
    if (!viewport) return;

    container.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      lastY = e.touches[0].clientY;
    }, { passive: true });

    container.addEventListener('touchmove', (e) => {
      if (e.touches.length !== 1) return;
      const y = e.touches[0].clientY;
      const delta = lastY - y;
      lastY = y;
      viewport.scrollTop += delta;
    }, { passive: true });
  }
}

// --- Toast helper ---
let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2000);
}

// --- Init ---
const app = new WebTerminal();
app.init();

// Handle bfcache: reload page when restored from browser cache
window.addEventListener('pageshow', (e) => {
  if (e.persisted) {
    window.location.reload();
  }
});
