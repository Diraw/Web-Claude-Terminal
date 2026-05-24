const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const Session = require('express-session').Session;
const Cookie = require('express-session').Cookie;

class FileSessionStore extends EventEmitter {
  constructor(dir, options = {}) {
    super();
    this.dir = dir;
    this._ttl = options.ttl || 7 * 24 * 60 * 60; // 7 days in seconds
    this.gcInterval = options.gcInterval || 60 * 60 * 1000; // 1 hour
    fs.mkdirSync(dir, { recursive: true });
    this._startGC();
  }

  createSession(req, sess) {
    const expires = sess.cookie.expires;
    const origMaxAge = sess.cookie.originalMaxAge;
    sess.cookie = new Cookie(sess.cookie);
    if (typeof expires === 'string') {
      sess.cookie.expires = new Date(expires);
    }
    sess.cookie.originalMaxAge = origMaxAge;
    req.session = new Session(req, sess);
    return req.session;
  }

  _path(sid) {
    return path.join(this.dir, `${sid}.json`);
  }

  get(sid, cb) {
    const p = this._path(sid);
    fs.readFile(p, 'utf8', (err, data) => {
      if (err) return cb(null, null);
      try {
        const sess = JSON.parse(data);
        if (sess._expires && Date.now() > sess._expires) {
          fs.unlink(p, () => {});
          return cb(null, null);
        }
        cb(null, sess);
      } catch (e) {
        cb(null, null);
      }
    });
  }

  set(sid, sess, cb) {
    const data = {
      ...sess,
      _expires: Date.now() + this._ttl * 1000
    };
    const p = this._path(sid);
    try {
      const json = JSON.stringify(data);
      fs.writeFile(p, json, (err) => {
        if (err) console.error('Session save error:', err.message);
        cb && cb(err);
      });
    } catch (e) {
      console.error('Session serialize error:', e.message);
      cb && cb(e);
    }
  }

  destroy(sid, cb) {
    fs.unlink(this._path(sid), (err) => {
      cb && cb(err && err.code !== 'ENOENT' ? err : null);
    });
  }

  touch(sid, sess, cb) {
    this.set(sid, sess, cb);
  }

  _startGC() {
    this._gcTimer = setInterval(() => {
      const now = Date.now();
      fs.readdir(this.dir, (err, files) => {
        if (err) return;
        for (const f of files) {
          if (!f.endsWith('.json')) continue;
          const p = path.join(this.dir, f);
          fs.readFile(p, 'utf8', (err, data) => {
            if (err) return;
            try {
              const sess = JSON.parse(data);
              if (sess._expires && now > sess._expires) {
                fs.unlink(p, () => {});
              }
            } catch (e) {
              fs.unlink(p, () => {});
            }
          });
        }
      });
    }, this.gcInterval);
    this._gcTimer.unref();
  }
}

module.exports = FileSessionStore;
