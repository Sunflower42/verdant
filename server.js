const express = require('express');
const path = require('path');
const rateLimit = require('express-rate-limit');
const { initDb, get, all, run } = require('./db');
const auth = require('./auth');
const sync = require('./sync');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Rate limiting
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, message: { error: 'Too many attempts, try again later' } });
const identifyLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: { error: 'Too many identification attempts, try again later' } });

// ===== AUTH ROUTES =====

app.post('/api/v1/auth/signup', authLimiter, async (req, res) => {
  try {
    const { email, password, displayName, emoji } = req.body;
    if (!email || !password || !displayName) {
      return res.status(400).json({ error: 'Email, password, and name are required' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    const existing = get('SELECT id FROM users WHERE email = ?', [email.toLowerCase()]);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }
    const hash = await auth.hashPassword(password);
    const userId = auth.generateId();
    const userEmoji = emoji || '🌱';
    run('INSERT INTO users (id, email, password_hash, display_name, emoji) VALUES (?, ?, ?, ?, ?)',
      [userId, email.toLowerCase(), hash, displayName, userEmoji]);
    run('INSERT INTO user_settings (user_id) VALUES (?)', [userId]);

    const session = auth.createSession(userId);
    res.json({
      user: { id: userId, email: email.toLowerCase(), displayName, emoji: userEmoji },
      sessionToken: session.token,
      expiresAt: session.expiresAt
    });
  } catch (e) {
    console.error('Signup error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/v1/auth/login', authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }
    const user = get('SELECT * FROM users WHERE email = ?', [email.toLowerCase()]);
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    const valid = await auth.verifyPassword(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    const session = auth.createSession(user.id);
    const households = all(
      `SELECT h.*, m.role FROM households h
       JOIN memberships m ON m.household_id = h.id
       WHERE m.user_id = ?`, [user.id]
    );
    res.json({
      user: { id: user.id, email: user.email, displayName: user.display_name, emoji: user.emoji },
      sessionToken: session.token,
      expiresAt: session.expiresAt,
      households
    });
  } catch (e) {
    console.error('Login error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/v1/auth/logout', auth.authMiddleware, (req, res) => {
  auth.deleteSession(req.sessionToken);
  res.json({ ok: true });
});

app.get('/api/v1/auth/me', auth.authMiddleware, (req, res) => {
  const households = all(
    `SELECT h.*, m.role, m.caregiver_id FROM households h
     JOIN memberships m ON m.household_id = h.id
     WHERE m.user_id = ?`, [req.user.id]
  );
  const settings = get('SELECT * FROM user_settings WHERE user_id = ?', [req.user.id]);
  res.json({
    user: req.user,
    households,
    settings: settings ? {
      weekStart: settings.week_start,
      browserNotifications: !!settings.browser_notifications,
      vacationStart: settings.vacation_start,
      vacationEnd: settings.vacation_end
    } : {}
  });
});

// ===== HOUSEHOLD ROUTES =====

app.post('/api/v1/households', auth.authMiddleware, (req, res) => {
  try {
    const { name } = req.body;
    const hhName = name || 'My Home';
    const hhId = auth.generateId();
    const inviteCode = auth.generateInviteCode();
    run('INSERT INTO households (id, name, invite_code) VALUES (?, ?, ?)',
      [hhId, hhName, inviteCode]);

    // Create caregiver profile for creator
    const cgId = auth.generateId();
    run('INSERT INTO caregivers (id, household_id, name, emoji, user_id) VALUES (?, ?, ?, ?, ?)',
      [cgId, hhId, req.user.display_name, req.user.emoji, req.user.id]);

    // Create membership
    run('INSERT INTO memberships (user_id, household_id, role, caregiver_id) VALUES (?, ?, ?, ?)',
      [req.user.id, hhId, 'owner', cgId]);

    // Create default home
    const homeId = auth.generateId();
    run('INSERT INTO homes (id, household_id, name, is_default) VALUES (?, ?, ?, 1)',
      [homeId, hhId, 'My Home']);

    res.json({
      household: { id: hhId, name: hhName, inviteCode },
      caregiverId: cgId,
      homeId
    });
  } catch (e) {
    console.error('Create household error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/v1/households/:hid', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const household = get('SELECT * FROM households WHERE id = ?', [req.householdId]);
  const members = all(
    `SELECT u.id, u.display_name, u.emoji, m.role, m.caregiver_id, m.joined_at
     FROM users u JOIN memberships m ON m.user_id = u.id
     WHERE m.household_id = ?`, [req.householdId]
  );
  const caregivers = all('SELECT * FROM caregivers WHERE household_id = ?', [req.householdId]);
  res.json({ household, members, caregivers });
});

app.post('/api/v1/households/join', auth.authMiddleware, (req, res) => {
  try {
    const { inviteCode, claimCaregiverId } = req.body;
    if (!inviteCode) {
      return res.status(400).json({ error: 'Invite code is required' });
    }
    const household = get('SELECT * FROM households WHERE invite_code = ?', [inviteCode.toUpperCase()]);
    if (!household) {
      return res.status(404).json({ error: 'Invalid invite code' });
    }
    const existing = get('SELECT * FROM memberships WHERE user_id = ? AND household_id = ?',
      [req.user.id, household.id]);
    if (existing) {
      return res.status(409).json({ error: 'You are already a member of this household' });
    }

    let cgId;
    if (claimCaregiverId) {
      // Link to an existing unlinked caregiver
      const cg = get('SELECT * FROM caregivers WHERE id = ? AND household_id = ? AND user_id IS NULL',
        [claimCaregiverId, household.id]);
      if (cg) {
        run('UPDATE caregivers SET user_id = ?, name = ?, emoji = ? WHERE id = ?',
          [req.user.id, req.user.display_name, req.user.emoji, cg.id]);
        cgId = cg.id;
      }
    }

    if (!cgId) {
      // Create a new caregiver profile
      cgId = auth.generateId();
      run('INSERT INTO caregivers (id, household_id, name, emoji, user_id) VALUES (?, ?, ?, ?, ?)',
        [cgId, household.id, req.user.display_name, req.user.emoji, req.user.id]);
    }

    run('INSERT INTO memberships (user_id, household_id, role, caregiver_id) VALUES (?, ?, ?, ?)',
      [req.user.id, household.id, 'member', cgId]);

    sync.logSync(household.id, 'caregiver', cgId, 'create',
      { name: req.user.display_name, emoji: req.user.emoji }, req.user.id);

    const members = all(
      `SELECT u.id, u.display_name, u.emoji, m.role FROM users u
       JOIN memberships m ON m.user_id = u.id WHERE m.household_id = ?`, [household.id]
    );

    // Get unlinked caregivers for claiming UI
    const unlinkedCaregivers = all(
      'SELECT id, name, emoji FROM caregivers WHERE household_id = ? AND user_id IS NULL',
      [household.id]
    );

    res.json({
      household: { id: household.id, name: household.name },
      caregiverId: cgId,
      members,
      unlinkedCaregivers
    });
  } catch (e) {
    console.error('Join error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/v1/households/:hid/invite-code/regenerate', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  if (req.membership.role !== 'owner') {
    return res.status(403).json({ error: 'Only the household owner can regenerate invite codes' });
  }
  const newCode = auth.generateInviteCode();
  run('UPDATE households SET invite_code = ? WHERE id = ?', [newCode, req.householdId]);
  res.json({ inviteCode: newCode });
});

app.get('/api/v1/households/:hid/members', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const members = all(
    `SELECT u.id, u.display_name, u.emoji, m.role, m.caregiver_id, m.joined_at
     FROM users u JOIN memberships m ON m.user_id = u.id
     WHERE m.household_id = ?`, [req.householdId]
  );
  res.json({ members });
});

app.delete('/api/v1/households/:hid/members/:userId', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const targetId = req.params.userId;
  if (targetId !== req.user.id && req.membership.role !== 'owner') {
    return res.status(403).json({ error: 'Only the owner can remove other members' });
  }
  run('DELETE FROM memberships WHERE user_id = ? AND household_id = ?', [targetId, req.householdId]);
  res.json({ ok: true });
});

// ===== SHARED DATA CRUD =====

// Plants
app.get('/api/v1/households/:hid/plants', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const plants = all('SELECT * FROM plants WHERE household_id = ?', [req.householdId]);
  res.json({ plants: plants.map(formatPlant) });
});

app.post('/api/v1/households/:hid/plants', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const { id, libraryId, nickname, location, homeId, caregiverId, lastWatered, lastFertilized, addedDate, notes } = req.body;
  const plantId = id || auth.generateId();
  run(`INSERT INTO plants (id, household_id, library_id, nickname, location, home_id, caregiver_id, last_watered, last_fertilized, added_date, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [plantId, req.householdId, libraryId || null, nickname || null, location || null, homeId || null, caregiverId || null, lastWatered || null, lastFertilized || null, addedDate || new Date().toISOString(), notes || null]);
  const seq = sync.logSync(req.householdId, 'plant', plantId, 'create', req.body, req.user.id);
  res.json({ id: plantId, seq });
});

app.put('/api/v1/households/:hid/plants/:id', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const plant = get('SELECT * FROM plants WHERE id = ? AND household_id = ?', [req.params.id, req.householdId]);
  if (!plant) return res.status(404).json({ error: 'Plant not found' });
  const fields = req.body;
  const sets = [];
  const vals = [];
  const colMap = { libraryId: 'library_id', nickname: 'nickname', location: 'location', homeId: 'home_id', caregiverId: 'caregiver_id', lastWatered: 'last_watered', lastFertilized: 'last_fertilized', notes: 'notes' };
  for (const [k, col] of Object.entries(colMap)) {
    if (k in fields) { sets.push(`${col} = ?`); vals.push(fields[k]); }
  }
  if (sets.length === 0) return res.json({ ok: true });
  sets.push('updated_at = datetime(\'now\')');
  vals.push(req.params.id, req.householdId);
  run(`UPDATE plants SET ${sets.join(', ')} WHERE id = ? AND household_id = ?`, vals);
  const seq = sync.logSync(req.householdId, 'plant', req.params.id, 'update', fields, req.user.id);
  res.json({ ok: true, seq });
});

app.delete('/api/v1/households/:hid/plants/:id', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  run('DELETE FROM events WHERE plant_id = ? AND household_id = ?', [req.params.id, req.householdId]);
  run('DELETE FROM plants WHERE id = ? AND household_id = ?', [req.params.id, req.householdId]);
  const seq = sync.logSync(req.householdId, 'plant', req.params.id, 'delete', null, req.user.id);
  res.json({ ok: true, seq });
});

// Events
app.get('/api/v1/households/:hid/events', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  let sql = 'SELECT * FROM events WHERE household_id = ?';
  const params = [req.householdId];
  if (req.query.plantId) { sql += ' AND plant_id = ?'; params.push(req.query.plantId); }
  if (req.query.since) { sql += ' AND date >= ?'; params.push(req.query.since); }
  sql += ' ORDER BY date DESC LIMIT 500';
  const events = all(sql, params);
  res.json({ events: events.map(formatEvent) });
});

app.post('/api/v1/households/:hid/events', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const { id, plantId, type, date, performedBy } = req.body;
  const eventId = id || auth.generateId();
  const performer = performedBy || req.membership.caregiver_id;
  run('INSERT INTO events (id, household_id, plant_id, type, date, performed_by) VALUES (?, ?, ?, ?, ?, ?)',
    [eventId, req.householdId, plantId, type, date, performer]);
  const seq = sync.logSync(req.householdId, 'event', eventId, 'create',
    { plantId, type, date, performedBy: performer }, req.user.id);
  res.json({ id: eventId, seq });
});

// Homes
app.get('/api/v1/households/:hid/homes', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const homes = all('SELECT * FROM homes WHERE household_id = ?', [req.householdId]);
  res.json({ homes: homes.map(formatHome) });
});

app.post('/api/v1/households/:hid/homes', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const { id, name, isDefault, country, region, city, hemisphere, latBand, altitude } = req.body;
  const homeId = id || auth.generateId();
  run(`INSERT INTO homes (id, household_id, name, is_default, country, region, city, hemisphere, lat_band, altitude)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [homeId, req.householdId, name, isDefault ? 1 : 0, country, region, city, hemisphere, latBand, altitude]);
  const seq = sync.logSync(req.householdId, 'home', homeId, 'create', req.body, req.user.id);
  res.json({ id: homeId, seq });
});

app.put('/api/v1/households/:hid/homes/:id', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const fields = req.body;
  const sets = [];
  const vals = [];
  const colMap = { name: 'name', isDefault: 'is_default', country: 'country', region: 'region', city: 'city', hemisphere: 'hemisphere', latBand: 'lat_band', altitude: 'altitude' };
  for (const [k, col] of Object.entries(colMap)) {
    if (k in fields) { sets.push(`${col} = ?`); vals.push(k === 'isDefault' ? (fields[k] ? 1 : 0) : fields[k]); }
  }
  if (sets.length === 0) return res.json({ ok: true });
  sets.push('updated_at = datetime(\'now\')');
  vals.push(req.params.id, req.householdId);
  run(`UPDATE homes SET ${sets.join(', ')} WHERE id = ? AND household_id = ?`, vals);
  const seq = sync.logSync(req.householdId, 'home', req.params.id, 'update', fields, req.user.id);
  res.json({ ok: true, seq });
});

app.delete('/api/v1/households/:hid/homes/:id', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  run('DELETE FROM homes WHERE id = ? AND household_id = ?', [req.params.id, req.householdId]);
  const seq = sync.logSync(req.householdId, 'home', req.params.id, 'delete', null, req.user.id);
  res.json({ ok: true, seq });
});

// Caregivers
app.get('/api/v1/households/:hid/caregivers', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const caregivers = all('SELECT * FROM caregivers WHERE household_id = ?', [req.householdId]);
  res.json({ caregivers: caregivers.map(c => ({ id: c.id, name: c.name, emoji: c.emoji, userId: c.user_id })) });
});

app.post('/api/v1/households/:hid/caregivers', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const { id, name, emoji } = req.body;
  const cgId = id || auth.generateId();
  run('INSERT INTO caregivers (id, household_id, name, emoji) VALUES (?, ?, ?, ?)',
    [cgId, req.householdId, name, emoji || '🌱']);
  const seq = sync.logSync(req.householdId, 'caregiver', cgId, 'create', req.body, req.user.id);
  res.json({ id: cgId, seq });
});

app.put('/api/v1/households/:hid/caregivers/:id', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const fields = req.body;
  const sets = [];
  const vals = [];
  if ('name' in fields) { sets.push('name = ?'); vals.push(fields.name); }
  if ('emoji' in fields) { sets.push('emoji = ?'); vals.push(fields.emoji); }
  if (sets.length === 0) return res.json({ ok: true });
  vals.push(req.params.id, req.householdId);
  run(`UPDATE caregivers SET ${sets.join(', ')} WHERE id = ? AND household_id = ?`, vals);
  const seq = sync.logSync(req.householdId, 'caregiver', req.params.id, 'update', fields, req.user.id);
  res.json({ ok: true, seq });
});

app.delete('/api/v1/households/:hid/caregivers/:id', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  run('DELETE FROM caregivers WHERE id = ? AND household_id = ?', [req.params.id, req.householdId]);
  const seq = sync.logSync(req.householdId, 'caregiver', req.params.id, 'delete', null, req.user.id);
  res.json({ ok: true, seq });
});

// ===== USER SETTINGS =====

app.get('/api/v1/me/settings', auth.authMiddleware, (req, res) => {
  const s = get('SELECT * FROM user_settings WHERE user_id = ?', [req.user.id]);
  res.json({
    weekStart: s ? s.week_start : 0,
    browserNotifications: s ? !!s.browser_notifications : false,
    vacationStart: s ? s.vacation_start : null,
    vacationEnd: s ? s.vacation_end : null
  });
});

app.put('/api/v1/me/settings', auth.authMiddleware, (req, res) => {
  const fields = req.body;
  const sets = [];
  const vals = [];
  if ('weekStart' in fields) { sets.push('week_start = ?'); vals.push(fields.weekStart); }
  if ('browserNotifications' in fields) { sets.push('browser_notifications = ?'); vals.push(fields.browserNotifications ? 1 : 0); }
  if ('vacationStart' in fields) { sets.push('vacation_start = ?'); vals.push(fields.vacationStart); }
  if ('vacationEnd' in fields) { sets.push('vacation_end = ?'); vals.push(fields.vacationEnd); }
  if (sets.length) {
    vals.push(req.user.id);
    run(`UPDATE user_settings SET ${sets.join(', ')} WHERE user_id = ?`, vals);
  }
  res.json({ ok: true });
});

app.put('/api/v1/me/profile', auth.authMiddleware, (req, res) => {
  const { displayName, emoji } = req.body;
  const sets = [];
  const vals = [];
  if (displayName) { sets.push('display_name = ?'); vals.push(displayName); }
  if (emoji) { sets.push('emoji = ?'); vals.push(emoji); }
  if (sets.length) {
    vals.push(req.user.id);
    run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, vals);
  }
  res.json({ ok: true });
});

// ===== SYNC ENDPOINTS =====

app.get('/api/v1/households/:hid/sync', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const since = parseInt(req.query.since) || 0;
  if (since === 0) {
    // Full state snapshot
    res.json(sync.getFullState(req.householdId));
  } else {
    const changes = sync.getChangesSince(req.householdId, since);
    const currentSeq = sync.getCurrentSeq(req.householdId);
    const hasMore = changes.length >= 500;
    res.json({ changes, currentSeq, hasMore });
  }
});

app.post('/api/v1/households/:hid/sync', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  const { mutations } = req.body;
  if (!mutations || !Array.isArray(mutations)) {
    return res.status(400).json({ error: 'mutations array required' });
  }

  const accepted = [];
  const rejected = [];

  for (const mut of mutations) {
    try {
      const { tempId, entityType, entityId, action, data } = mut;
      if (action === 'create') {
        const newId = data.id || auth.generateId();
        switch (entityType) {
          case 'plant':
            run(`INSERT OR IGNORE INTO plants (id, household_id, library_id, nickname, location, home_id, caregiver_id, last_watered, last_fertilized, added_date, notes)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [newId, req.householdId, data.libraryId, data.nickname, data.location, data.homeId, data.caregiverId, data.lastWatered, data.lastFertilized, data.addedDate || new Date().toISOString(), data.notes]);
            break;
          case 'event':
            run('INSERT OR IGNORE INTO events (id, household_id, plant_id, type, date, performed_by) VALUES (?, ?, ?, ?, ?, ?)',
              [newId, req.householdId, data.plantId, data.type, data.date, data.performedBy || req.membership.caregiver_id]);
            break;
          case 'home':
            run('INSERT OR IGNORE INTO homes (id, household_id, name, is_default, country, region, city, hemisphere, lat_band, altitude) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
              [newId, req.householdId, data.name, data.isDefault ? 1 : 0, data.country, data.region, data.city, data.hemisphere, data.latBand, data.altitude]);
            break;
          case 'caregiver':
            run('INSERT OR IGNORE INTO caregivers (id, household_id, name, emoji) VALUES (?, ?, ?, ?)',
              [newId, req.householdId, data.name, data.emoji || '🌱']);
            break;
        }
        const seq = sync.logSync(req.householdId, entityType, newId, 'create', data, req.user.id);
        accepted.push({ tempId, serverId: newId, seq });
      } else if (action === 'update') {
        // Apply field-level update
        switch (entityType) {
          case 'plant': {
            const colMap = { libraryId: 'library_id', nickname: 'nickname', location: 'location', homeId: 'home_id', caregiverId: 'caregiver_id', lastWatered: 'last_watered', lastFertilized: 'last_fertilized', notes: 'notes' };
            const sets = []; const vals = [];
            for (const [k, col] of Object.entries(colMap)) {
              if (k in data) { sets.push(`${col} = ?`); vals.push(data[k]); }
            }
            if (sets.length) {
              sets.push('updated_at = datetime(\'now\')');
              vals.push(entityId, req.householdId);
              run(`UPDATE plants SET ${sets.join(', ')} WHERE id = ? AND household_id = ?`, vals);
            }
            break;
          }
          case 'home': {
            const colMap = { name: 'name', isDefault: 'is_default', country: 'country', region: 'region', city: 'city', hemisphere: 'hemisphere', latBand: 'lat_band', altitude: 'altitude' };
            const sets = []; const vals = [];
            for (const [k, col] of Object.entries(colMap)) {
              if (k in data) { sets.push(`${col} = ?`); vals.push(k === 'isDefault' ? (data[k] ? 1 : 0) : data[k]); }
            }
            if (sets.length) {
              sets.push('updated_at = datetime(\'now\')');
              vals.push(entityId, req.householdId);
              run(`UPDATE homes SET ${sets.join(', ')} WHERE id = ? AND household_id = ?`, vals);
            }
            break;
          }
          case 'caregiver': {
            const sets = []; const vals = [];
            if ('name' in data) { sets.push('name = ?'); vals.push(data.name); }
            if ('emoji' in data) { sets.push('emoji = ?'); vals.push(data.emoji); }
            if (sets.length) {
              vals.push(entityId, req.householdId);
              run(`UPDATE caregivers SET ${sets.join(', ')} WHERE id = ? AND household_id = ?`, vals);
            }
            break;
          }
        }
        const seq = sync.logSync(req.householdId, entityType, entityId, 'update', data, req.user.id);
        accepted.push({ entityId, seq });
      } else if (action === 'delete') {
        switch (entityType) {
          case 'plant':
            run('DELETE FROM events WHERE plant_id = ? AND household_id = ?', [entityId, req.householdId]);
            run('DELETE FROM plants WHERE id = ? AND household_id = ?', [entityId, req.householdId]);
            break;
          case 'event':
            run('DELETE FROM events WHERE id = ? AND household_id = ?', [entityId, req.householdId]);
            break;
          case 'home':
            run('DELETE FROM homes WHERE id = ? AND household_id = ?', [entityId, req.householdId]);
            break;
          case 'caregiver':
            run('DELETE FROM caregivers WHERE id = ? AND household_id = ?', [entityId, req.householdId]);
            break;
        }
        const seq = sync.logSync(req.householdId, entityType, entityId, 'delete', null, req.user.id);
        accepted.push({ entityId, seq });
      }
    } catch (e) {
      rejected.push({ tempId: mut.tempId, entityId: mut.entityId, reason: e.message });
    }
  }

  res.json({ accepted, rejected, currentSeq: sync.getCurrentSeq(req.householdId) });
});

// SSE stream
app.get('/api/v1/households/:hid/stream', auth.authMiddleware, auth.householdMiddleware, (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });
  res.write('event: connected\ndata: {}\n\n');

  const client = sync.addSSEClient(req.householdId, req.user.id, res);

  // Heartbeat every 30s
  const heartbeat = setInterval(() => {
    try { res.write('event: ping\ndata: {}\n\n'); } catch (e) { clearInterval(heartbeat); }
  }, 30000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sync.removeSSEClient(req.householdId, client);
  });
});

// ===== MIGRATION ENDPOINT =====

app.post('/api/v1/migrate', auth.authMiddleware, (req, res) => {
  try {
    const { plants, events, homes, caregivers, settings, vacation } = req.body;

    // Create household
    const hhId = auth.generateId();
    const inviteCode = auth.generateInviteCode();
    const hhName = settings?.name ? `${settings.name}'s Home` : 'My Home';
    run('INSERT INTO households (id, name, invite_code) VALUES (?, ?, ?)',
      [hhId, hhName, inviteCode]);

    // Create caregiver for current user
    const userCgId = auth.generateId();
    run('INSERT INTO caregivers (id, household_id, name, emoji, user_id) VALUES (?, ?, ?, ?, ?)',
      [userCgId, hhId, req.user.display_name, req.user.emoji, req.user.id]);

    // Create membership
    run('INSERT INTO memberships (user_id, household_id, role, caregiver_id) VALUES (?, ?, ?, ?)',
      [req.user.id, hhId, 'owner', userCgId]);

    // ID mappings
    const idMap = { homes: {}, caregivers: {}, plants: {}, events: {} };

    // Migrate homes
    if (homes && homes.length) {
      for (const h of homes) {
        const newId = auth.generateId();
        idMap.homes[h.id] = newId;
        run(`INSERT INTO homes (id, household_id, name, is_default, country, region, city, hemisphere, lat_band, altitude)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [newId, hhId, h.name, h.isDefault ? 1 : 0, h.country || '', h.region || '', h.city || '', h.hemisphere || 'north', h.latBand || 'mid', h.altitude || 'low']);
      }
    } else {
      // Create default home
      const defId = auth.generateId();
      idMap.homes['default-home'] = defId;
      run('INSERT INTO homes (id, household_id, name, is_default, country, region, city, hemisphere, lat_band, altitude) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)',
        [defId, hhId, 'My Home', settings?.country || '', settings?.region || '', settings?.city || '', settings?.hemisphere || 'north', settings?.latBand || 'mid', settings?.altitude || 'low']);
    }

    // Migrate caregivers
    if (caregivers && caregivers.length) {
      for (const cg of caregivers) {
        // Check if this caregiver matches the current user's name
        const nameMatch = cg.name.toLowerCase() === req.user.display_name.toLowerCase();
        if (nameMatch) {
          idMap.caregivers[cg.id] = userCgId;
        } else {
          const newId = auth.generateId();
          idMap.caregivers[cg.id] = newId;
          run('INSERT INTO caregivers (id, household_id, name, emoji) VALUES (?, ?, ?, ?)',
            [newId, hhId, cg.name, cg.emoji || '🌱']);
        }
      }
    }

    // Migrate plants
    if (plants && plants.length) {
      for (const p of plants) {
        const newId = auth.generateId();
        idMap.plants[p.id] = newId;
        const homeId = p.homeId ? (idMap.homes[p.homeId] || null) : null;
        const cgId = p.caregiverId ? (idMap.caregivers[p.caregiverId] || null) : null;
        run(`INSERT INTO plants (id, household_id, library_id, nickname, location, home_id, caregiver_id, last_watered, last_fertilized, added_date, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [newId, hhId, p.libraryId, p.nickname, p.location, homeId, cgId, p.lastWatered, p.lastFertilized, p.addedDate || new Date().toISOString(), p.notes]);
      }
    }

    // Migrate events
    if (events && events.length) {
      for (const e of events) {
        const newId = auth.generateId();
        idMap.events[e.id] = newId;
        const plantId = idMap.plants[e.plantId] || e.plantId;
        run('INSERT INTO events (id, household_id, plant_id, type, date, performed_by) VALUES (?, ?, ?, ?, ?, ?)',
          [newId, hhId, plantId, e.type, e.date, userCgId]);
      }
    }

    // Migrate user settings
    if (settings) {
      run('UPDATE user_settings SET week_start = ?, browser_notifications = ? WHERE user_id = ?',
        [settings.weekStart || 0, settings.browserNotifications ? 1 : 0, req.user.id]);
    }
    if (vacation) {
      run('UPDATE user_settings SET vacation_start = ?, vacation_end = ? WHERE user_id = ?',
        [vacation.start, vacation.end, req.user.id]);
    }

    res.json({
      household: { id: hhId, name: hhName, inviteCode },
      caregiverId: userCgId,
      idMappings: idMap,
      currentSeq: 0
    });
  } catch (e) {
    console.error('Migration error:', e);
    res.status(500).json({ error: 'Migration failed: ' + e.message });
  }
});

// ===== PLANT IDENTIFICATION =====

app.post('/api/v1/identify-plant', auth.authMiddleware, identifyLimiter, async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(503).json({ error: 'Plant identification is not configured' });
  }
  const { image, mimeType } = req.body;
  if (!image || !mimeType) {
    return res.status(400).json({ error: 'Image and mimeType are required' });
  }
  const validTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
  if (!validTypes.includes(mimeType)) {
    return res.status(400).json({ error: 'Unsupported image type. Use JPEG, PNG, GIF, or WebP.' });
  }

  try {
    const payload = JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1024,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mimeType, data: image } },
          { type: 'text', text: `You are a plant identification expert. Analyze this image and identify the plant.

If this is NOT a photo of a plant, respond with exactly: {"isPlant": false}

If it IS a plant, respond with ONLY valid JSON (no markdown, no extra text):
{
  "isPlant": true,
  "commonName": "Common name of the plant",
  "scientificName": "Scientific binomial name",
  "alternativeNames": ["other common names"],
  "confidence": "high" | "medium" | "low",
  "reasoning": "Brief 1-2 sentence explanation of identifying features",
  "careQuickTip": "One quick care tip for this plant"
}` }
        ]
      }]
    });

    const result = await new Promise((resolve, reject) => {
      const https = require('https');
      const req = https.request({
        hostname: 'api.anthropic.com',
        path: '/v1/messages',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        }
      }, (resp) => {
        let data = '';
        resp.on('data', chunk => data += chunk);
        resp.on('end', () => {
          if (resp.statusCode !== 200) {
            reject(new Error(`Claude API returned ${resp.statusCode}: ${data}`));
          } else {
            resolve(JSON.parse(data));
          }
        });
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });

    const text = result.content?.[0]?.text || '';
    // Extract JSON from response (handle possible markdown wrapping)
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return res.status(422).json({ error: 'Could not parse identification result' });
    }
    const identification = JSON.parse(jsonMatch[0]);
    res.json({ identification });
  } catch (e) {
    console.error('Plant identification error:', e);
    res.status(500).json({ error: 'Failed to identify plant. Please try again.' });
  }
});

// ===== FORMAT HELPERS =====

function formatPlant(p) {
  return {
    id: p.id, libraryId: p.library_id, nickname: p.nickname, location: p.location,
    homeId: p.home_id, caregiverId: p.caregiver_id, lastWatered: p.last_watered,
    lastFertilized: p.last_fertilized, addedDate: p.added_date, notes: p.notes
  };
}

function formatEvent(e) {
  return { id: e.id, plantId: e.plant_id, type: e.type, date: e.date, performedBy: e.performed_by };
}

function formatHome(h) {
  return {
    id: h.id, name: h.name, isDefault: !!h.is_default, country: h.country,
    region: h.region, city: h.city, hemisphere: h.hemisphere,
    latBand: h.lat_band, altitude: h.altitude
  };
}

// ===== SERVE FRONTEND =====

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ===== START =====

async function start() {
  await initDb();

  // Clean expired sessions every hour
  setInterval(() => auth.cleanExpiredSessions(), 60 * 60 * 1000);

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`🌿 Verdant server running on http://localhost:${PORT}`);
  });
}

start().catch(console.error);
