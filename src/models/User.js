import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import { DATE_RE, TIME_RE } from '../utils/time.js';
import { EMAIL_RE } from '../utils/validate.js';
import { nextSeq } from './Counter.js';
import { env } from '../config/env.js';

export const ROLES = ['admin', 'employee', 'intern', 'student', 'teacher'];
export const STAFF_ROLES = ['employee', 'intern']; // roles tracked with entry/exit time
const PREFIX = { admin: 'ADM', employee: 'EMP', intern: 'INT', student: 'STD', teacher: 'TCH' };

const dateField = { type: String, match: DATE_RE };
const timeField = (def) => ({ type: String, match: TIME_RE, default: def });

const userSchema = new mongoose.Schema(
  {
    code: { type: String, unique: true, index: true },
    name: { type: String, required: true, trim: true },
    role: { type: String, enum: ROLES, required: true, index: true },
    email: { type: String, lowercase: true, trim: true, match: EMAIL_RE },
    // A real mailbox for notifications (the login email may be an ID like nz-std-0008@nexonez.com, which is not a mailbox).
    contactEmail: { type: String, lowercase: true, trim: true, match: /^[^\s@]+@[^\s@]+\.[^\s@]+$/ },
    emailNotifications: { type: Boolean, default: true },
    // An employee who runs the interns in NexoneZ Flow: makes projects for interns and manages their cards (nothing else).
    internManager: { type: Boolean, default: false },
    phone: { type: String, trim: true },
    cnic: { type: String, trim: true },
    password: { type: String, select: false },
    mustChangePassword: { type: Boolean, default: false },
    // Raised on every password change or reset: login tokens made before that stop working at once.
    tokenVersion: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true, index: true },

    // An employee or intern who also teaches keeps their own login and gets the teacher portal on top.
    // (People who are only teachers have role 'teacher' instead.)
    isTeacher: { type: Boolean, default: false },

    // staff (employee / intern / admin)
    designation: { type: String, trim: true },
    department: { type: String, trim: true },
    joiningDate: dateField,
    shift: {
      start: timeField('09:00'),
      end: timeField('18:00'),
      graceMinutes: { type: Number, default: 15, min: 0, max: 120 },
    },

    leaveManager: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, // approves this person's leave before the admin

    // contact details the person can keep up to date themselves
    address: { type: String, trim: true, maxlength: 300 },
    emergencyContact: { name: { type: String, trim: true, maxlength: 80 }, phone: { type: String, trim: true, maxlength: 30 } },

    // intern only
    internship: {
      startDate: dateField,
      endDate: dateField,
      mentor: { type: String, trim: true },
    },

    // student only
    batch: { type: mongoose.Schema.Types.ObjectId, ref: 'Batch', index: true },
    rollNo: { type: String, trim: true },
    admissionDate: dateField,
    guardianName: { type: String, trim: true },
    guardianPhone: { type: String, trim: true },
  },
  { timestamps: true }
);

// email must be unique when present (students may have none)
userSchema.index(
  { email: 1 },
  { unique: true, partialFilterExpression: { email: { $type: 'string' } } }
);

userSchema.pre('validate', async function assignCode(next) {
  if (!this.code) {
    const n = await nextSeq(`user-${this.role}`);
    this.code = `NZ-${PREFIX[this.role]}-${String(n).padStart(4, '0')}`;
  }
  // Every new person gets a login automatically: NZ-STD-0008 -> nz-std-0008@nexonez.com, starting password nz123.
  // An email typed in by the admin is kept; the person must choose their own password on first login.
  if (this.role !== 'employee') this.internManager = false; // only employees can be intern managers
  if (this.isNew && !this.email) this.email = `${this.code.toLowerCase()}@${env.loginDomain}`;
  if (this.isNew && !this.password) {
    this.password = env.defaultPassword;
    this.mustChangePassword = true;
  }
  next();
});

userSchema.pre('save', async function hashPassword(next) {
  if (this.isModified('password') && this.password) {
    this.password = await bcrypt.hash(this.password, 10);
    if (!this.isNew) this.tokenVersion = (this.tokenVersion || 0) + 1;
  }
  next();
});

userSchema.methods.comparePassword = function comparePassword(plain) {
  return this.password ? bcrypt.compare(plain, this.password) : false;
};

userSchema.set('toJSON', {
  transform: (_doc, ret) => {
    delete ret.password;
    delete ret.tokenVersion;
    delete ret.__v;
    return ret;
  },
});

export const User = mongoose.model('User', userSchema);
