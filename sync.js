const { all, get, run } = require('./db');

// SSE connections by household
const sseClients = new Map(); // householdId -> Set of { res, userId }

function addSSEClient(householdId, userId, res) {
  if (!sseClients.has(householdId)) {
    sseClients.set(householdId, new Set());
  }
  const client = { res, userId };
  sseClients.get(householdId).add(client);
  return client;
}

function removeSSEClient(householdId, client) {
  const clients = sseClients.get(householdId);
  if (clients) {
    clients.delete(client);
    if (clients.size === 0) sseClients.delete(householdId);
  }
}

function broadcastToHousehold(householdId, data, excludeUserId) {
  const clients = sseClients.get(householdId);
  if (!clients) return;
  const payload = `event: sync\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) {
    if (client.userId !== excludeUserId) {
      try { client.res.write(payload); } catch (e) { /* client disconnected */ }
    }
  }
}

function logSync(householdId, entityType, entityId, action, patch, actorId) {
  run(
    'INSERT INTO sync_log (household_id, entity_type, entity_id, action, patch, actor_id) VALUES (?, ?, ?, ?, ?, ?)',
    [householdId, entityType, entityId, action, patch ? JSON.stringify(patch) : null, actorId]
  );
  const row = get('SELECT last_insert_rowid() as seq');
  const seq = row ? row.seq : 0;

  broadcastToHousehold(householdId, {
    seq, entityType, entityId, action, patch, actorId
  }, actorId);

  return seq;
}

function getChangesSince(householdId, sinceSeq) {
  return all(
    'SELECT seq, entity_type, entity_id, action, patch, actor_id, created_at FROM sync_log WHERE household_id = ? AND seq > ? ORDER BY seq ASC LIMIT 500',
    [householdId, sinceSeq]
  ).map(row => ({
    seq: row.seq,
    entityType: row.entity_type,
    entityId: row.entity_id,
    action: row.action,
    patch: row.patch ? JSON.parse(row.patch) : null,
    actorId: row.actor_id,
    createdAt: row.created_at
  }));
}

function getCurrentSeq(householdId) {
  const row = get('SELECT MAX(seq) as seq FROM sync_log WHERE household_id = ?', [householdId]);
  return row ? (row.seq || 0) : 0;
}

function getFullState(householdId) {
  const plants = all('SELECT * FROM plants WHERE household_id = ?', [householdId]);
  const events = all('SELECT * FROM events WHERE household_id = ?', [householdId]);
  const homes = all('SELECT * FROM homes WHERE household_id = ?', [householdId]);
  const caregivers = all('SELECT * FROM caregivers WHERE household_id = ?', [householdId]);
  const household = get('SELECT * FROM households WHERE id = ?', [householdId]);

  return {
    household,
    plants: plants.map(p => ({
      id: p.id, libraryId: p.library_id, nickname: p.nickname, location: p.location,
      homeId: p.home_id, caregiverId: p.caregiver_id, lastWatered: p.last_watered,
      lastFertilized: p.last_fertilized, addedDate: p.added_date, notes: p.notes
    })),
    events: events.map(e => ({
      id: e.id, plantId: e.plant_id, type: e.type, date: e.date, performedBy: e.performed_by
    })),
    homes: homes.map(h => ({
      id: h.id, name: h.name, isDefault: !!h.is_default, country: h.country,
      region: h.region, city: h.city, hemisphere: h.hemisphere,
      latBand: h.lat_band, altitude: h.altitude
    })),
    caregivers: caregivers.map(c => ({
      id: c.id, name: c.name, emoji: c.emoji, userId: c.user_id
    })),
    currentSeq: getCurrentSeq(householdId)
  };
}

// Compact sync log: keep last 10000 per household
function compactSyncLog(householdId) {
  run(
    'DELETE FROM sync_log WHERE household_id = ? AND seq < (SELECT MAX(seq) - 10000 FROM sync_log WHERE household_id = ?)',
    [householdId, householdId]
  );
}

module.exports = {
  addSSEClient, removeSSEClient, broadcastToHousehold,
  logSync, getChangesSince, getCurrentSeq, getFullState, compactSyncLog
};
