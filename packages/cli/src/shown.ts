const ONE_LINE = 120;

/** Text from a repository goes to a terminal: nothing that moves the cursor, turns the
 * reading direction round or can't be seen, and no more than a line of it. */
export function shown(text: string, max = ONE_LINE): string {
  const plain = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
}
