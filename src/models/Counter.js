import mongoose from 'mongoose';

const counterSchema = new mongoose.Schema({
  _id: String,
  seq: { type: Number, default: 0 },
});

export const Counter = mongoose.model('Counter', counterSchema);

export async function nextSeq(name) {
  // Two requests can create a brand new counter at the very same moment and one of them gets a duplicate key error.
  // The counter exists after that, so trying again simply increments it.
  for (let attempt = 0; ; attempt++) {
    try {
      const doc = await Counter.findOneAndUpdate({ _id: name }, { $inc: { seq: 1 } }, { new: true, upsert: true });
      return doc.seq;
    } catch (e) {
      if (e.code !== 11000 || attempt >= 4) throw e;
    }
  }
}
