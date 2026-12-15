export type Exec = (
  cmd: string,
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; input?: Buffer | string; timeout?: number; inherit?: boolean },
) => { code: number; out: string; err: string };
