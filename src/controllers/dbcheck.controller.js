import mongoose from 'mongoose';
import { asyncHandler } from '../utils/helpers.js';
import { audit } from '../utils/audit.js';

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
  res.json({ problems: await diffAll() });
});

// Drops the stray indexes and creates the missing ones (Mongoose syncIndexes). Only for the models with a difference.
export const fix = asyncHandler(async (req, res) => {
  const problems = await diffAll();
  for (const p of problems) await mongoose.model(p.model).syncIndexes();
  await audit(req, 'db.indexes.fix', { summary: `Fixed indexes: ${problems.map((p) => `${p.collection} (-${p.extra.join('|') || 'none'})`).join('; ') || 'nothing to fix'}` });
  res.json({ fixed: problems, problems: await diffAll() });
});
