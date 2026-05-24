require('dotenv').config();
const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const session = require('express-session');
const pty = require('node-pty');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const speakeasy = require('speakeasy');
const QRCode = require('qrcode');
const FileSessionStore = require('./file-session-store');

// --- Config ---
const HOST = process.env.HOST || '127.0.0.1';
const PORT = parseInt(process.env.PORT || '8765', 10);
let PASSWORD = process.env.WEB_TERMINAL_PASSWORD;
const WORKSPACE_ROOT = process.env.WEB_TERMINAL_WORKSPACE_ROOT || path.join(os.homedir(), 'projects');
const SESSION_SECRET = process.env.WEB_TERMINAL_SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SHELL = process.env.WEB_TERMINAL_SHELL || process.env.SHELL || '/bin/bash';
const IDLE_TIMEOUT = 2 * 60 * 60 * 1000; // 2 hours

// --- Validation ---
if (!PASSWORD) {
  console.error('ERROR: WEB_TERMINAL_PASSWORD environment variable is required');
  process.exit(1);
}

const resolvedWorkspaceRoot = path.resolve(WORKSPACE_ROOT);
if (!fs.existsSync(resolvedWorkspaceRoot)) {
  console.error(`ERROR: Workspace root does not exist: ${resolvedWorkspaceRoot}`);
  process.exit(1);
}
if (!fs.statSync(resolvedWorkspaceRoot).isDirectory()) {
  console.error(`ERROR: Workspace root is not a directory: ${resolvedWorkspaceRoot}`);
  process.exit(1);
}

// --- TOTP Secret Management ---
const TOTP_SECRET_FILE = path.join(__dirname, 'data', 'totp-secret.json');
const RECOVERY_CODES_FILE = path.join(__dirname, 'data', 'recovery-codes.json');
const TOTP_ISSUER = 'WebClaudeTerminal';

function loadTotpSecret() {
  try {
    if (fs.existsSync(TOTP_SECRET_FILE)) {
      const data = JSON.parse(fs.readFileSync(TOTP_SECRET_FILE, 'utf8'));
      return data.secret || null;
    }
  } catch (e) { /* ignore */ }
  return null;
}

function saveTotpSecret(secret) {
  fs.writeFileSync(TOTP_SECRET_FILE, JSON.stringify({ secret, createdAt: new Date().toISOString() }));
}

function deleteTotpSecret() {
  try { fs.unlinkSync(TOTP_SECRET_FILE); } catch (e) { /* ignore */ }
}

function isTotpEnabled() {
  return !!loadTotpSecret();
}

// --- Recovery Codes Management ---
function generateRecoveryCodes(count = 8) {
  const codes = [];
  for (let i = 0; i < count; i++) {
    // Generate 8-character alphanumeric code (uppercase + digits)
    const code = crypto.randomBytes(4).toString('hex').toUpperCase();
    codes.push(code.slice(0, 4) + '-' + code.slice(4));
  }
  return codes;
}

function loadRecoveryCodes() {
  try {
    if (fs.existsSync(RECOVERY_CODES_FILE)) {
      return JSON.parse(fs.readFileSync(RECOVERY_CODES_FILE, 'utf8'));
    }
  } catch (e) { /* ignore */ }
  return { codes: [], usedAt: {} };
}

function saveRecoveryCodes(data) {
  fs.mkdirSync(path.dirname(RECOVERY_CODES_FILE), { recursive: true });
  fs.writeFileSync(RECOVERY_CODES_FILE, JSON.stringify(data, null, 2));
}

function useRecoveryCode(code) {
  const data = loadRecoveryCodes();
  const normalizedCode = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const formattedCode = normalizedCode.slice(0, 4) + '-' + normalizedCode.slice(4);

  const idx = data.codes.indexOf(formattedCode);
  if (idx === -1) return false;

  // Mark as used
  data.codes.splice(idx, 1);
  data.usedAt[formattedCode] = new Date().toISOString();
  saveRecoveryCodes(data);
  return true;
}

function deleteRecoveryCodes() {
  try { fs.unlinkSync(RECOVERY_CODES_FILE); } catch (e) { /* ignore */ }
}

// --- Settings Management ---
const SETTINGS_FILE = path.join(__dirname, 'data', 'settings.json');

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    }
  } catch (e) { /* ignore */ }
  return { claudeContinue: true };
}

function saveSettings(settings) {
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}

let appSettings = loadSettings();

// --- Express Setup ---
const app = express();
app.set('trust proxy', 1); // Trust Nginx proxy for real client IP
const server = http.createServer(app);

const sessionStore = new FileSessionStore(path.join(__dirname, 'data', 'sessions'), {
  ttl: 7 * 24 * 60 * 60 // 7 days
});

const sessionMiddleware = session({
  store: sessionStore,
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: 'auto', // Secure on HTTPS, but still works for local HTTP development
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000
  },
  name: 'wct_sid'
});

app.use(sessionMiddleware);
app.use(express.json({ limit: '1mb' }));

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws: wss:");
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

// Request timeout for API routes (30 seconds)
app.use('/api', (req, res, next) => {
  req.setTimeout(30000, () => {
    if (!res.headersSent) {
      res.status(408).json({ error: 'Request timeout' });
    }
  });
  next();
});
app.use('/vendor/xterm', express.static(path.join(__dirname, 'node_modules/@xterm/xterm')));
app.use('/vendor/addon-fit', express.static(path.join(__dirname, 'node_modules/@xterm/addon-fit')));
app.use('/vendor/addon-webgl', express.static(path.join(__dirname, 'node_modules/@xterm/addon-webgl')));

// Root redirect: go to projects if logged in, otherwise login
app.get('/', (req, res) => {
  if (req.session && req.session.authenticated) {
    return res.redirect('/projects.html');
  }
  res.redirect('/login.html');
});

// --- Auth Middleware ---
function requireAuth(req, res, next) {
  if (req.session && req.session.authenticated) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
  return res.redirect('/login.html');
}

// Protect HTML pages (login.html is public)
app.get('/projects.html', requireAuth, (req, res, next) => next());
app.get('/terminal.html', requireAuth, (req, res, next) => next());
app.get('/settings.html', requireAuth, (req, res, next) => next());

// --- PTY Manager ---
class PTYManager {
  constructor() {
    // "sessionId:projectPath" -> Map<tab, PTYInstance>
    this.projects = new Map();
    this.idleTimers = new Map();
  }

  _projectKey(sessionId, projectPath) {
    return `${sessionId}:${projectPath}`;
  }

  getOrCreate(sessionId, projectPath, tab, cwd, cols, rows) {
    const key = this._projectKey(sessionId, projectPath);
    if (!this.projects.has(key)) {
      this.projects.set(key, new Map());
    }
    const tabMap = this.projects.get(key);

    // Return existing if alive
    if (tabMap.has(tab) && !tabMap.get(tab).exited) {
      return tabMap.get(tab);
    }

    // Track if this tab was ever created (for claude --continue)
    if (!this._createdTabs) this._createdTabs = new Set();
    const tabKey = `${sessionId}:${projectPath}:${tab}`;
    const isFirst = !this._createdTabs.has(tabKey);
    this._createdTabs.add(tabKey);
    saveCreatedTabs();

    // Spawn new PTY
    const command = tab === 'claude' ? 'claude' : SHELL;
    const useContinue = !isFirst && appSettings.claudeContinue;
    const args = (tab === 'claude' && useContinue) ? ['--continue'] : [];
    let ptyProcess;
    try {
      ptyProcess = pty.spawn(command, args, {
        name: 'xterm-256color',
        cols: cols || 80,
        rows: rows || 24,
        cwd: cwd,
        env: { ...process.env, TERM: 'xterm-256color' }
      });
    } catch (err) {
      console.error(`Failed to spawn PTY [${tab}]:`, err.message);
      return null;
    }

    const instance = {
      pty: ptyProcess,
      clients: new Set(),
      exited: false,
      exitCode: null
    };

    ptyProcess.onExit(({ exitCode, signal }) => {
      instance.exited = true;
      instance.exitCode = exitCode;
      // Notify connected clients
      for (const client of instance.clients) {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ type: 'exit', tab, code: exitCode }));
        }
      }
    });

    ptyProcess.onData((data) => {
      for (const client of instance.clients) {
        if (client.readyState === 1) {
          client.send(JSON.stringify({ type: 'output', tab, data }));
        }
      }
    });

    tabMap.set(tab, instance);
    this.resetIdleTimer(key);
    return instance;
  }

  resetIdleTimer(key) {
    if (this.idleTimers.has(key)) {
      clearTimeout(this.idleTimers.get(key));
    }
    const timer = setTimeout(() => {
      console.log(`Idle timeout for ${key}`);
      this.destroyProjectKey(key);
    }, IDLE_TIMEOUT);
    timer.unref();
    this.idleTimers.set(key, timer);
  }

  destroyPTY(sessionId, projectPath, tab) {
    const key = this._projectKey(sessionId, projectPath);
    const tabMap = this.projects.get(key);
    if (!tabMap || !tabMap.has(tab)) return;
    const inst = tabMap.get(tab);
    try { inst.pty.kill(); } catch (e) { /* ignore */ }
    inst.exited = true;
    tabMap.delete(tab);
  }

  destroyProjectKey(key) {
    const tabMap = this.projects.get(key);
    if (tabMap) {
      for (const [, inst] of tabMap) {
        try { inst.pty.kill(); } catch (e) { /* ignore */ }
        inst.exited = true;
      }
      this.projects.delete(key);
    }
    if (this.idleTimers.has(key)) {
      clearTimeout(this.idleTimers.get(key));
      this.idleTimers.delete(key);
    }
    // Clear created tabs for this project
    if (this._createdTabs) {
      for (const tabKey of this._createdTabs) {
        if (tabKey.startsWith(key + ':')) {
          this._createdTabs.delete(tabKey);
        }
      }
    }
  }

  destroySession(sessionId) {
    const prefix = sessionId + ':';
    for (const key of this.projects.keys()) {
      if (key.startsWith(prefix)) {
        this.destroyProjectKey(key);
      }
    }
  }

  destroyAll() {
    for (const key of this.projects.keys()) {
      this.destroyProjectKey(key);
    }
  }

  getActiveProjects(sessionId) {
    const prefix = sessionId + ':';
    const result = [];
    for (const [key, tabMap] of this.projects) {
      if (!key.startsWith(prefix)) continue;
      const projectPath = key.slice(prefix.length);
      const tabs = [];
      for (const [tab, inst] of tabMap) {
        if (!inst.exited) tabs.push(tab);
      }
      if (tabs.length > 0) {
        result.push({ projectPath, tabs });
      }
    }
    return result;
  }
}

const ptyManager = new PTYManager();

// Persist createdTabs to survive restarts
const CREATED_TABS_FILE = path.join(__dirname, 'data', 'created-tabs.json');

function loadCreatedTabs() {
  try {
    if (fs.existsSync(CREATED_TABS_FILE)) {
      const data = JSON.parse(fs.readFileSync(CREATED_TABS_FILE, 'utf8'));
      if (Array.isArray(data)) return new Set(data);
    }
  } catch (e) { /* ignore */ }
  return new Set();
}

function saveCreatedTabs() {
  try {
    fs.mkdirSync(path.dirname(CREATED_TABS_FILE), { recursive: true });
    fs.writeFileSync(CREATED_TABS_FILE, JSON.stringify([...ptyManager._createdTabs]));
  } catch (e) { /* ignore */ }
}

ptyManager._createdTabs = loadCreatedTabs();

// Periodic cleanup: remove stale sessions every 30 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, tabMap] of ptyManager.projects) {
    let allExited = true;
    for (const [, inst] of tabMap) {
      if (!inst.exited) { allExited = false; break; }
    }
    if (allExited) {
      console.log(`Cleaning up stale project ${key}`);
      ptyManager.destroyProjectKey(key);
    }
  }
  // Also clean up login rate limit entries older than lockout
  let rateChanged = false;
  for (const [ip, entry] of loginAttempts) {
    if (now - entry.firstAttempt > LOCKOUT_MS) {
      loginAttempts.delete(ip);
      rateChanged = true;
    }
  }
  if (rateChanged) saveRateLimits();
}, 30 * 60 * 1000).unref();

// --- Login rate limiting ---
const RATE_LIMIT_FILE = path.join(__dirname, 'data', 'rate-limits.json');
const loginAttempts = new Map(); // IP -> { count, firstAttempt }
const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 5 * 60 * 1000; // 5 minutes

function loadRateLimits() {
  try {
    if (fs.existsSync(RATE_LIMIT_FILE)) {
      const data = JSON.parse(fs.readFileSync(RATE_LIMIT_FILE, 'utf8'));
      const now = Date.now();
      for (const [ip, entry] of Object.entries(data)) {
        if (now - entry.firstAttempt < LOCKOUT_MS) {
          loginAttempts.set(ip, entry);
        }
      }
    }
  } catch (e) { /* ignore */ }
}

function saveRateLimits() {
  try {
    const data = {};
    for (const [ip, entry] of loginAttempts) {
      data[ip] = entry;
    }
    fs.mkdirSync(path.dirname(RATE_LIMIT_FILE), { recursive: true });
    fs.writeFileSync(RATE_LIMIT_FILE, JSON.stringify(data));
  } catch (e) { /* ignore */ }
}

loadRateLimits();

function checkRateLimit(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry) return true;
  if (Date.now() - entry.firstAttempt > LOCKOUT_MS) {
    loginAttempts.delete(ip);
    saveRateLimits();
    return true;
  }
  return entry.count < MAX_ATTEMPTS;
}

function recordAttempt(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry || Date.now() - entry.firstAttempt > LOCKOUT_MS) {
    loginAttempts.set(ip, { count: 1, firstAttempt: Date.now() });
  } else {
    entry.count++;
  }
  saveRateLimits();
}

// --- API Routes ---

app.post('/api/login', (req, res) => {
  const ip = req.ip;
  if (!checkRateLimit(ip)) {
    return res.status(429).json({ error: 'Too many attempts. Try again in 5 minutes.' });
  }
  const { password } = req.body;
  if (password === PASSWORD) {
    loginAttempts.delete(ip);
    saveRateLimits();
    // If TOTP is enabled, require TOTP verification first
    if (isTotpEnabled()) {
      req.session.passwordVerified = true;
      req.session.passwordVerifiedAt = Date.now();
      req.session.save((err) => {
        if (err) return res.status(500).json({ error: 'Session save failed' });
        res.json({ success: false, requiresTotp: true });
      });
    } else {
      req.session.authenticated = true;
      req.session.save((err) => {
        if (err) return res.status(500).json({ error: 'Session save failed' });
        res.json({ success: true });
      });
    }
  } else {
    recordAttempt(ip);
    res.status(401).json({ error: 'Invalid password' });
  }
});

// TOTP verification rate limiting (per session)
const TOTP_MAX_ATTEMPTS = 5;
const TOTP_LOCKOUT_MS = 5 * 60 * 1000;
const TOTP_VERIFY_TIMEOUT = 2 * 60 * 1000; // passwordVerified expires after 2 min

// Verify TOTP code during login
app.post('/api/totp/verify', (req, res) => {
  if (!req.session || !req.session.passwordVerified) {
    return res.status(401).json({ error: 'Password verification required first' });
  }

  // Check passwordVerified timeout
  if (req.session.passwordVerifiedAt && Date.now() - req.session.passwordVerifiedAt > TOTP_VERIFY_TIMEOUT) {
    req.session.passwordVerified = false;
    req.session.save(() => {});
    return res.status(401).json({ error: 'Verification expired. Please login again.' });
  }

  // Rate limit TOTP attempts per session
  const attempts = req.session.totpAttempts || 0;
  if (attempts >= TOTP_MAX_ATTEMPTS) {
    req.session.passwordVerified = false;
    req.session.totpAttempts = 0;
    req.session.save(() => {});
    return res.status(429).json({ error: 'Too many attempts. Please login again.' });
  }

  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'Missing code' });

  const secret = loadTotpSecret();
  if (!secret) {
    return res.status(500).json({ error: 'TOTP not configured' });
  }

  // Try TOTP verification first
  const verified = speakeasy.totp.verify({
    secret,
    encoding: 'base32',
    token: code
  });

  // If TOTP failed, try recovery code
  let usedRecoveryCode = false;
  let codeValid = verified;
  if (!verified) {
    codeValid = useRecoveryCode(code);
    usedRecoveryCode = codeValid;
  }

  if (codeValid) {
    req.session.authenticated = true;
    req.session.passwordVerified = false;
    req.session.totpAttempts = 0;
    req.session.save((err) => {
      if (err) return res.status(500).json({ error: 'Session save failed' });
      res.json({ success: true, usedRecoveryCode });
    });
  } else {
    req.session.totpAttempts = attempts + 1;
    req.session.save(() => {});
    res.status(401).json({ error: 'Invalid code' });
  }
});

// Get TOTP status (requires auth)
app.get('/api/totp/status', requireAuth, (req, res) => {
  res.json({ enabled: isTotpEnabled() });
});

// Setup TOTP - generate secret and QR code (requires auth)
app.post('/api/totp/setup', requireAuth, async (req, res) => {
  if (isTotpEnabled()) {
    return res.status(400).json({ error: 'TOTP already enabled' });
  }
  const secret = speakeasy.generateSecret({ name: TOTP_ISSUER, length: 20 });
  try {
    const qrDataUrl = await QRCode.toDataURL(secret.otpauth_url);
    // Store temporarily in session for confirmation
    req.session.pendingTotpSecret = secret.base32;
    req.session.save((err) => {
      if (err) return res.status(500).json({ error: 'Session save failed' });
      res.json({ qrDataUrl, secret: secret.base32 });
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to generate QR code' });
  }
});

// Confirm TOTP setup - verify code and save secret (requires auth)
app.post('/api/totp/confirm', requireAuth, (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'Missing code' });

  const secret = req.session.pendingTotpSecret;
  if (!secret) {
    return res.status(400).json({ error: 'No pending TOTP setup. Start setup first.' });
  }

  const verified = speakeasy.totp.verify({
    secret,
    encoding: 'base32',
    token: code
  });

  if (verified) {
    saveTotpSecret(secret);
    req.session.pendingTotpSecret = null;
    // Generate recovery codes for backup
    const recoveryCodes = generateRecoveryCodes(8);
    saveRecoveryCodes({ codes: recoveryCodes, usedAt: {} });
    req.session.save((err) => {
      if (err) return res.status(500).json({ error: 'Session save failed' });
      res.json({ success: true, recoveryCodes });
    });
  } else {
    res.status(401).json({ error: 'Invalid code' });
  }
});

// Disable TOTP - requires password and current TOTP code (requires auth)
app.post('/api/totp/disable', requireAuth, (req, res) => {
  const { password, code } = req.body;
  if (!password || !code) {
    return res.status(400).json({ error: 'Password and current TOTP code required' });
  }

  // Verify password
  if (password !== PASSWORD) {
    return res.status(401).json({ error: 'Invalid password' });
  }

  // Verify current TOTP code
  const secret = loadTotpSecret();
  if (!secret) {
    return res.status(400).json({ error: 'TOTP is not enabled' });
  }

  const verified = speakeasy.totp.verify({
    secret,
    encoding: 'base32',
    token: code
  });

  if (!verified) {
    return res.status(401).json({ error: 'Invalid TOTP code' });
  }

  // Disable TOTP and delete recovery codes
  deleteTotpSecret();
  deleteRecoveryCodes();
  res.json({ success: true });
});

// Get recovery codes status (requires auth)
app.get('/api/totp/codes', requireAuth, (req, res) => {
  if (!isTotpEnabled()) {
    return res.status(400).json({ error: 'TOTP not enabled' });
  }

  const data = loadRecoveryCodes();
  res.json({ remaining: data.codes.length, total: 8 });
});

app.post('/api/logout', (req, res) => {
  const sessionId = req.sessionID;
  ptyManager.destroySession(sessionId);
  req.session.destroy((err) => {
    if (err) return res.status(500).json({ error: 'Logout failed' });
    res.clearCookie('wct_sid');
    res.json({ success: true });
  });
});

app.get('/api/projects', requireAuth, (req, res) => {
  try {
    const entries = fs.readdirSync(resolvedWorkspaceRoot, { withFileTypes: true });
    const projects = entries
      .filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => {
        const fullPath = path.join(resolvedWorkspaceRoot, e.name);
        const isGit = fs.existsSync(path.join(fullPath, '.git'));
        const deletable = fs.existsSync(path.join(fullPath, '.wct-created'));
        let mtime = 0;
        try { mtime = fs.statSync(fullPath).mtimeMs; } catch (e) { /* ignore */ }
        return { name: e.name, path: fullPath, isGit, deletable, lastModified: mtime };
      })
      .sort((a, b) => b.lastModified - a.lastModified);
    res.json(projects);
  } catch (err) {
    console.error('Failed to list projects:', err.message);
    res.status(500).json({ error: 'Failed to list projects' });
  }
});

// Create a new project
app.post('/api/create-project', requireAuth, (req, res) => {
  const { name } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Missing project name' });

  // Only allow safe characters: letters, digits, hyphen, underscore, dot
  const safeName = name.trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(safeName)) {
    return res.status(400).json({ error: 'Invalid name. Use only letters, numbers, hyphen, underscore, dot.' });
  }

  const fullPath = path.resolve(path.join(resolvedWorkspaceRoot, safeName));
  if (!fullPath.startsWith(resolvedWorkspaceRoot + path.sep)) {
    return res.status(403).json({ error: 'Path outside workspace' });
  }
  if (fs.existsSync(fullPath)) {
    return res.status(409).json({ error: 'Project already exists' });
  }

  try {
    fs.mkdirSync(fullPath, { recursive: true });
    // Marker file to identify web-created projects
    fs.writeFileSync(path.join(fullPath, '.wct-created'), new Date().toISOString());
    res.json({ success: true, project: { name: safeName, path: fullPath } });
  } catch (err) {
    console.error('Failed to create project:', err.message);
    res.status(500).json({ error: 'Failed to create project' });
  }
});

// Delete a project (only web-created ones)
app.post('/api/delete-project', requireAuth, (req, res) => {
  const { projectPath } = req.body;
  if (!projectPath) return res.status(400).json({ error: 'Missing projectPath' });

  const resolved = path.resolve(projectPath);
  if (!resolved.startsWith(resolvedWorkspaceRoot + path.sep) && resolved !== resolvedWorkspaceRoot) {
    return res.status(403).json({ error: 'Path outside workspace' });
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return res.status(400).json({ error: 'Invalid project directory' });
  }

  // Check marker file
  const marker = path.join(resolved, '.wct-created');
  if (!fs.existsSync(marker)) {
    return res.status(403).json({ error: 'Only web-created projects can be deleted' });
  }

  // Safety: ensure the directory is directly under workspace root (not root itself)
  if (resolved === resolvedWorkspaceRoot) {
    return res.status(403).json({ error: 'Cannot delete workspace root' });
  }

  try {
    // Destroy PTYs if this project is currently selected by any session
    // (The session will be cleared when the user navigates back)
    fs.rmSync(resolved, { recursive: true, force: true });
    res.json({ success: true });
  } catch (err) {
    console.error('Failed to delete project:', err.message);
    res.status(500).json({ error: 'Failed to delete project' });
  }
});

app.post('/api/select-project', requireAuth, (req, res) => {
  const { projectPath } = req.body;
  if (!projectPath) return res.status(400).json({ error: 'Missing projectPath' });

  // Security: resolve and verify path is under workspace root
  const resolved = path.resolve(projectPath);
  if (!resolved.startsWith(resolvedWorkspaceRoot + path.sep) && resolved !== resolvedWorkspaceRoot) {
    return res.status(403).json({ error: 'Path outside workspace' });
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return res.status(400).json({ error: 'Invalid project directory' });
  }

  req.session.selectedProject = { name: path.basename(resolved), path: resolved };
  req.session.save((err) => {
    if (err) return res.status(500).json({ error: 'Session save failed' });
    res.json({ success: true, project: req.session.selectedProject });
  });
});

app.get('/api/current-project', requireAuth, (req, res) => {
  res.json({ project: req.session.selectedProject || null });
});

// Get active terminal sessions for current user
app.get('/api/active-sessions', requireAuth, (req, res) => {
  const active = ptyManager.getActiveProjects(req.sessionID);
  res.json({ sessions: active });
});

// --- Settings API ---
app.get('/api/settings', requireAuth, (req, res) => {
  res.json({ settings: { claudeContinue: appSettings.claudeContinue } });
});

app.post('/api/settings', requireAuth, (req, res) => {
  const { claudeContinue, currentPassword, newPassword } = req.body;

  // Update claudeContinue setting
  if (typeof claudeContinue === 'boolean') {
    appSettings.claudeContinue = claudeContinue;
    saveSettings(appSettings);
  }

  // Change password
  if (newPassword) {
    if (!currentPassword) {
      return res.status(400).json({ error: 'Current password required' });
    }
    if (currentPassword !== PASSWORD) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }
    // Update .env file
    const envPath = path.join(__dirname, '.env');
    let envContent = fs.readFileSync(envPath, 'utf8');
    envContent = envContent.replace(
      /^WEB_TERMINAL_PASSWORD=.*/m,
      `WEB_TERMINAL_PASSWORD=${newPassword}`
    );
    fs.writeFileSync(envPath, envContent);
    // Update in-memory password
    PASSWORD = newPassword;
  }

  res.json({ success: true });
});

// --- WebSocket ---

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  sessionMiddleware(request, {}, () => {
    if (!request.session || !request.session.authenticated) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    // Read project from URL query string
    const url = new URL(request.url, `http://${request.headers.host}`);
    const projectPath = url.searchParams.get('project');
    if (!projectPath) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    // Validate project path is under workspace root
    const resolved = path.resolve(projectPath);
    if (!resolved.startsWith(resolvedWorkspaceRoot + path.sep)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      ws._sessionId = request.sessionID;
      ws._project = { name: path.basename(resolved), path: resolved };
      wss.emit('connection', ws, request);
    });
  });
});

wss.on('connection', (ws) => {
  const sessionId = ws._sessionId;
  const project = ws._project;
  const projectKey = ptyManager._projectKey(sessionId, project.path);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }

    switch (msg.type) {
      case 'attach': {
        const tab = msg.tab;
        if (tab !== 'claude' && tab !== 'shell') return;
        const hadClients = tabMap => tabMap && tabMap.has(tab) && tabMap.get(tab).clients.size > 0;
        const key = ptyManager._projectKey(sessionId, project.path);
        const existingMap = ptyManager.projects.get(key);
        const wasRunning = existingMap && existingMap.has(tab) && !existingMap.get(tab).exited;

        const inst = ptyManager.getOrCreate(sessionId, project.path, tab, project.path, msg.cols, msg.rows);
        if (!inst) {
          ws.send(JSON.stringify({ type: 'error', message: `Failed to start ${tab}` }));
          return;
        }
        inst.clients.add(ws);
        if (inst.exited) {
          ws.send(JSON.stringify({ type: 'exit', tab, code: inst.exitCode }));
        } else if (wasRunning) {
          // PTY was already running - send Ctrl+L to refresh display
          inst.pty.write('\x0c');
        }
        break;
      }

      case 'input': {
        const tabMap = ptyManager.projects.get(projectKey);
        if (!tabMap) return;
        const inst = tabMap.get(msg.tab);
        if (inst && !inst.exited) {
          inst.pty.write(msg.data);
        }
        break;
      }

      case 'resize': {
        const tabMap = ptyManager.projects.get(projectKey);
        if (!tabMap) return;
        const inst = tabMap.get(msg.tab);
        if (inst && !inst.exited) {
          try { inst.pty.resize(msg.cols, msg.rows); } catch (e) { /* ignore */ }
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    const tabMap = ptyManager.projects.get(projectKey);
    if (tabMap) {
      for (const [, inst] of tabMap) {
        inst.clients.delete(ws);
      }
    }
  });
});

// --- Graceful Shutdown ---
function shutdown() {
  console.log('Shutting down...');
  saveCreatedTabs();
  ptyManager.destroyAll();
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// --- Start ---
server.listen(PORT, HOST, () => {
  if (!process.env.WEB_TERMINAL_SESSION_SECRET) {
    console.warn('WARNING: WEB_TERMINAL_SESSION_SECRET not set. Using auto-generated secret. Set it in production.');
  }
  console.log(`Web Claude Terminal listening on http://${HOST}:${PORT}`);
  console.log(`Workspace root: ${resolvedWorkspaceRoot}`);
});
