import mongoose from 'mongoose';
import { env } from './env.js';

export async function connectDB() {
  mongoose.set('strictQuery', true);
  await mongoose.connect(env.mongoUri);
  console.log('MongoDB connected');
  // Batch names used to be unique across the whole system; now they only need to be unique inside a course.
  try {
    await mongoose.connection.collection('batches').dropIndex('name_1');
    console.log('Dropped old global batch-name index');
  } catch {
    /* index already gone, or collection does not exist yet */
  }
  // Projects no longer have an `id` field. Its old unique index treats missing values as the same value and blocks every new project.
  try {
    await mongoose.connection.collection('projects').dropIndex('id_1');
    console.log('Dropped old projects id index');
  } catch {
    /* index already gone, or collection does not exist yet */
  }
  // Letters: the old plain unique index on `code` allowed only one letter without a code (so only one warning ever). The new partial index replaces it.
  try {
    const letters = mongoose.connection.collection('letters');
    const old = (await letters.indexes()).find((i) => i.name === 'code_1' && !i.partialFilterExpression);
    if (old) {
      await letters.dropIndex('code_1');
      console.log('Dropped old letters code index');
    }
  } catch {
    /* collection does not exist yet */
  }
}
