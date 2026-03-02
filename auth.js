const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { get, run, all } = require('./db');

function generateId() {
  return crypto.randomBytes(8).toString('hex');
}

function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

function generateInviteCode() {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

async function hashPassword(password) {
  return bcrypt.hashSync(password, 10);
}

async function verifyPassword(password, hash) {
  return bcrypt.compareSync(password, hash);
}

function createSession(userId) {
  const id = generateSessionToken();
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  run(
    'INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)',
    [id, userId, expiresAt]
  );
  return { token: id, expiresAt };
}

function validateSession(token) {
  const session = get(
    'SELECT * FROM sessions WHERE id = ? AND expires_at > datetime(\'now\')',
    [token]
  );
  if (!session) return null;
  run('UPDATE sessions SET last_active = datetime(\'now\') WHERE id = ?', [token]);
  return session;
}

function deleteSession(token) {
  run('DELETE FROM sessions WHERE id = ?', [token]);
}

function cleanExpiredSessions() {
  run('DELETE FROM sessions WHERE expires_at < datetime(\'now\')');
}

// Express middleware
function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  let token;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7);
  } else if (req.query.token) {
    token = req.query.token;
  } else {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const session = validateSession(token);
  if (!session) {
    return res.status(401).json({ error: 'Invalid or expired session' });
  }
  const user = get('SELECT id, email, display_name, emoji, created_at FROM users WHERE id = ?', [session.user_id]);
  if (!user) {
    return res.status(401).json({ error: 'User not found' });
  }
  req.user = user;
  req.sessionToken = token;
  next();
}

function householdMiddleware(req, res, next) {
  const hid = req.params.hid;
  const membership = get(
    'SELECT * FROM memberships WHERE user_id = ? AND household_id = ?',
    [req.user.id, hid]
  );
  if (!membership) {
    return res.status(403).json({ error: 'Not a member of this household' });
  }
  req.membership = membership;
  req.householdId = hid;
  next();
}

module.exports = {
  generateId,
  generateSessionToken,
  generateInviteCode,
  hashPassword,
  verifyPassword,
  createSession,
  validateSession,
  deleteSession,
  cleanExpiredSessions,
  authMiddleware,
  householdMiddleware
};
