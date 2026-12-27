export function notFound(req, res) {
  res.status(404).json({ message: `Route not found: ${req.method} ${req.originalUrl}` });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, _req, res, _next) {
  let status = err.status || 500;
  let message = err.message || 'Server error';

  if (err instanceof RangeError && /Invalid time value|Invalid Date/i.test(err.message)) {
    status = 400;
    message = 'One of the dates is not a real date. Use the format YYYY-MM-DD.';
  } else if (err.type === 'entity.parse.failed') {
    status = 400;
    message = 'The request body is not valid JSON';
  } else if (err.type === 'entity.too.large') {
    status = 413;
    message = 'The request is too large';
  } else if (err.name === 'ValidationError') {
    status = 400;
    message = Object.values(err.errors).map((e) => e.message).join(', ');
  } else if (err.name === 'CastError') {
    status = 400;
    message = `Invalid value for ${err.path}`;
  } else if (err.code === 11000) {
    status = 409;
    const field = Object.keys(err.keyPattern || {})[0] || 'field';
    const value = Object.values(err.keyValue || {})[0];
    // the database names the collection and index that clashed: showing it makes the cause easy to find
    const where = /collection: (\S+) index: (\S+)/.exec(String(err.message || ''));
    const detail = [where ? `${where[1].split('.').pop()}, index ${where[2]}` : '', value !== undefined && value !== null ? `value ${String(value).slice(0, 40)}` : value === null ? 'value empty' : ''].filter(Boolean).join(', ');
    message = `A record with this ${field === '_id' ? 'id' : field} already exists${detail ? ` (${detail})` : ''}`;
    console.error('Duplicate key:', err.message);
  }

  if (status >= 500) console.error(err);
  res.status(status).json({ message, ...(['PASSWORD_CHANGE_REQUIRED', 'QUOTA_EXCEEDED', 'MANAGER_PENDING'].includes(err.code) ? { code: err.code } : {}) });
}
