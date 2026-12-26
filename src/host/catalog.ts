// Capture OMP's effective catalog before installing the same-name task wrapper.
export function catalog(description: string) {
  const lines = description.split('# Available Agents').at(-1) ?? '';
  return Object.fromEntries(Array.from(lines.matchAll(/^- `([\w.-]+)`(.*)$/gm), m => [m[1], m[2].trim()]));
}
