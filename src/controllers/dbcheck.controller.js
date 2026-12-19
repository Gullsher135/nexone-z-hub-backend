import mongoose from 'mongoose';
import { asyncHandler } from '../utils/helpers.js';
import { audit } from '../utils/audit.js';
import { User } from '../models/User.js';
import { Competition } from '../models/Competition.js';
import { Notification } from '../models/Notification.js';
import { PushSubscription } from '../models/PushSubscription.js';
import { DeviceToken } from '../models/DeviceToken.js';

// Records that point at a person who no longer exists (left behind by older versions of the delete).
async function orphans() {
  const ids = new Set((await User.find().select('_id').lean()).map((u) => String(u._id)));
  const gone = (id) => !ids.has(String(id));
  const comps = await Competition.find().select('participants.student').lean();
  const compRows = comps.reduce((n, c) => n + c.participants.filter((p) => gone(p.student)).length, 0);
  const owners = async (M) => (await M.distinct('user')).filter(gone);
  return {
    competitionParticipants: compRows,
    notifications: (await owners(Notification)).length,
    devices: (await owners(PushSubscription)).length + (await owners(DeviceToken)).length,
    _gone: gone,
  };
}
async function cleanOrphans() {
  const o = await orphans();
  const ids = new Set((await User.find().select('_id').lean()).map((u) => String(u._id)));
  const dead = async (M) => (await M.distinct('user')).filter((i) => !ids.has(String(i)));
  for (const c of await Competition.find().select('participants.student')) {
    const keep = c.participants.filter((p) => ids.has(String(p.student)));
    if (keep.length !== c.participants.length) { c.participants = keep; await c.save(); }
  }
  for (const M of [Notification, PushSubscription, DeviceToken]) await M.deleteMany({ user: { $in: await dead(M) } });
  const { _gone, ...rest } = o;
  return rest;
}

// Compares the indexes in the database with the ones the code expects. A leftover unique index (for example from an
// older version or another app using the same database) can block new records with "A record with this id already exists".
async function diffAll() {
  const out = [];
  for (const name of mongoose.modelNames()) {
    const M = mongoose.model(name);
    try {
      const d = await M.diffIndexes();
      if ((d.toDrop || []).length || (d.toCreate || []).length) out.push({ model: name, collection: M.collection.name, extra: d.toDrop || [], missing: (d.toCreate || []).map((i) => Object.keys(i[0] || i).join(', ')) });
    } catch {
      /* the collection does not exist yet: nothing to compare */
    }
  }
  return out;
}

export const check = asyncHandler(async (_req, res) => {
  const { _gone, ...left } = await orphans();
  res.json({ problems: await diffAll(), orphans: left });
});

// Drops the stray indexes and creates the missing ones (Mongoose syncIndexes). Only for the models with a difference.
export const fix = asyncHandler(async (req, res) => {
  const problems = await diffAll();
  for (const p of problems) await mongoose.model(p.model).syncIndexes();
  await audit(req, 'db.indexes.fix', { summary: `Fixed indexes: ${problems.map((p) => `${p.collection} (-${p.extra.join('|') || 'none'})`).join('; ') || 'nothing to fix'}` });
  const cleaned = await cleanOrphans();
  res.json({ fixed: problems, problems: await diffAll(), cleaned });
});
