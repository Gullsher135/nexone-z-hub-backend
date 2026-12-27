import mongoose from 'mongoose';
import { DATE_RE } from '../utils/time.js';

const leaveSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: { type: String, enum: ['casual', 'sick', 'other'], default: 'casual' },
    fromDate: { type: String, required: true, match: DATE_RE },
    toDate: { type: String, required: true, match: DATE_RE },
    reason: { type: String, required: true, trim: true },
    // part of one day: half = first or second half of the shift, hours = startTime to endTime
    part: { type: String, enum: ['full', 'half', 'hours'], default: 'full' },
    half: { type: String, enum: ['first', 'second'] },
    startTime: String,
    endTime: String,
    fraction: { type: Number, default: 1 }, // share of a working day, counted against the quota
    // first step, only when the person has a leave manager; the admin still gives the final answer
    manager: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
    managerStatus: { type: String, enum: ['pending', 'approved', 'rejected'] },
    managerNote: { type: String, trim: true },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
      index: true,
    },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reviewNote: { type: String, trim: true },
    reviewedAt: Date,
  },
  { timestamps: true }
);

export const Leave = mongoose.model('Leave', leaveSchema);
