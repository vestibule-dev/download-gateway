export function check(condition, status, message, retry) {
  if (!condition) throw Object.assign(new Error(message), { status, retry })
}
