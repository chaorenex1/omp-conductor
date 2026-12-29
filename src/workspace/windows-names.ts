import { dlopen } from 'bun:ffi';

/** Use the same ordinal name equivalence as the mounted Windows workspace. */
export function openWindowsNameOrder() {
  const library = dlopen('kernel32.dll', { CompareStringOrdinal: { args: ['ptr', 'i32', 'ptr', 'i32', 'i32'], returns: 'i32' } });
  return {
    compare(a: Buffer, b: Buffer) {
      const order = library.symbols.CompareStringOrdinal(a, a.length / 2, b, b.length / 2, 1);
      if (!order) throw new Error('Windows could not compare workspace names.');
      return order - 2;
    },
    close: () => library.close(),
  };
}
