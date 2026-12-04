const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** Memory for a card: "300 MB" below 1 GiB, "1.2 GB" from there (powers of 1024). */
export const formatMemory = (bytes: number): string =>
  bytes < GIB ? `${Math.round(bytes / MIB)} MB` : `${(bytes / GIB).toFixed(1)} GB`;
