export async function getRandomBytesAsync(count: number) {
  const out = new Uint8Array(count);
  for (let i = 0; i < count; i++) out[i] = (i * 17 + 31) & 0xff;
  return out;
}
export function getRandomBytes(count: number) {
  const out = new Uint8Array(count);
  for (let i = 0; i < count; i++) out[i] = (i * 17 + 31) & 0xff;
  return out;
}
export default { getRandomBytesAsync, getRandomBytes };
