import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { User } from '../models/User.js';
import { HttpError, asyncHandler } from '../utils/helpers.js';
import { internExpired } from '../utils/attendanceCalc.js';

export const signToken = (user) =>
  jwt.sign({ id: user._id, role: user.role, tv: user.tokenVersion || 0 }, env.jwtSecret, { expiresIn: env.jwtExpiresIn });

// Someone still on the temporary password may only change it. These few read-only calls stay open so the screen can load.
const OPEN_BEFORE_PASSWORD_CHANGE = [
  ['GET', '/auth/me'], ['POST', '/auth/change-password'], ['GET', '/notifications/unread'], ['GET', '/settings'], ['GET', '/push/key'],
];
const mayUseNow = (req) => {
  const path = req.originalUrl.split('?')[0].replace(/^\/api/, '').replace(/\/+$/, '');
  return OPEN_BEFORE_PASSWORD_CHANGE.some(([m, p]) => m === req.method && p === path);
};

export const protect = asyncHandler(async (req, _res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) throw new HttpError(401, 'Not authenticated');

  let payload;
  try {
    payload = jwt.verify(token, env.jwtSecret);
  } catch {
    throw new HttpError(401, 'Session expired, please log in again');
  }

  const user = await User.findById(payload.id);
  if (!user || !user.isActive) throw new HttpError(401, 'Account is inactive');
  if ((payload.tv || 0) !== (user.tokenVersion || 0)) throw new HttpError(401, 'Your password was changed. Please log in again.');
  if (internExpired(user)) throw new HttpError(403, 'Your internship period has ended');
  if (user.mustChangePassword && !mayUseNow(req)) {
    const err = new HttpError(403, 'Please choose your own password first (Account page).');
    err.code = 'PASSWORD_CHANGE_REQUIRED';
    throw err;
  }

  req.user = user;
  next();
});

export const requireRole = (...roles) => (req, _res, next) => {
  if (!roles.includes(req.user.role)) {
    return next(new HttpError(403, 'You do not have permission to do this'));
  }
  next();
};

export const adminOnly = requireRole('admin');
// Admin, or an employee the admin made an intern manager (NexoneZ Flow only).
export const flowCreator = (req, _res, next) => {
  const u = req.user;
  if (u.role === 'admin' || (u.role === 'employee' && u.internManager === true)) return next();
  return next(new HttpError(403, 'Only the admin or an intern manager can do this'));
};
export const staffOnly = requireRole('employee', 'intern');
// Everyone who can work in the Learn module (what they can touch is still limited to their own courses).
export const teachRoles = requireRole('admin', 'employee', 'intern', 'teacher');
