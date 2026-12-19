export const MIN_PASSWORD = 8;

// A password given by an admin (new person, reset). Must be text of a safe length.
export function cleanPassword(v, label = 'Password') {
  if (typeof v !== 'string') return { error: `${label} must be text` };
  if (v.length < MIN_PASSWORD) return { error: `${label} must be at least ${MIN_PASSWORD} characters` };
  if (v.length > 200) return { error: `${label} is too long` };
  return { value: v };
}
