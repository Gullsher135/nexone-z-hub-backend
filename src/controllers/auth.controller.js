import { User } from '../models/User.js';
import { signToken } from '../middleware/auth.js';
import { HttpError, asyncHandler } from '../utils/helpers.js';
import { internExpired } from '../utils/attendanceCalc.js';
import { audit } from '../utils/audit.js';
import { MIN_PASSWORD } from '../utils/passwords.js';

export const login = asyncHandler(async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) throw new HttpError(400, 'Email and password are required');
  // Only plain text is accepted: an object here would be read by the database as a search rule.
  if (typeof email !== 'string' || typeof password !== 'string') throw new HttpError(400, 'Email and password must be text');
  if (email.length > 160 || password.length > 200) throw new HttpError(400, 'Invalid email or password');

  const user = await User.findOne({ email: email.toLowerCase().trim() }).select('+password');
  if (!user || !(await user.comparePassword(password))) {
    throw new HttpError(401, 'Invalid email or password');
  }
  if (!user.isActive) throw new HttpError(403, 'Your account has been deactivated');
  if (internExpired(user)) throw new HttpError(403, 'Your internship period has ended');

  res.json({ token: signToken(user), user });
});

export const me = asyncHandler(async (req, res) => {
  res.json({ user: req.user });
});

export const changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) {
    throw new HttpError(400, 'Current and new password are required');
  }
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') throw new HttpError(400, 'Passwords must be text');
  if (newPassword.length < MIN_PASSWORD) {
    throw new HttpError(400, `New password must be at least ${MIN_PASSWORD} characters`);
  }
  if (newPassword.length > 200) throw new HttpError(400, 'New password is too long');
  const user = await User.findById(req.user._id).select('+password');
  if (!(await user.comparePassword(currentPassword))) {
    throw new HttpError(400, 'Current password is incorrect');
  }
  if (newPassword === currentPassword || (await user.comparePassword(newPassword))) {
    throw new HttpError(400, 'Choose a password that is different from the current one');
  }
  user.password = newPassword;
  user.mustChangePassword = false;
  await user.save(); // raises tokenVersion: every older login token stops working
  await audit(req, 'user.password-change', { entity: 'User', entityId: user._id, summary: `${user.name} changed their password` });
  // The caller gets a fresh token so this device stays logged in; all other devices must log in again.
  res.json({ message: 'Password updated', token: signToken(user) });
});
