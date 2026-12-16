export const USAGE =
  "usage: den-edge serve | up | down | status | claims | release <host|id> | trust | adopt <edge state folder> | adopt --undo | import <edge state folder> | --version | --help";

export function quick(args: string[], version: string): { out: string; code: number } | null {
  const [command] = args;
  if (command === "--version" || command === "-v" || command === "version") return { out: version, code: 0 };
  if (command === "--help" || command === "-h" || command === "help") return { out: USAGE, code: 0 };
  return null;
}
