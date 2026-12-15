const STATUS = {
  name_taken: 409,
  domain_conflict: 409,
  already_running: 409,
  port_pool_full: 409,
  token_mismatch: 403,
  route_invalid: 422,
  cert_failed: 500,
  docker_down: 503,
  network_missing: 503,
  bad_request: 400,
  not_found: 404,
  internal: 500,
} as const;

export type EdgeErrorCode = keyof typeof STATUS;

export interface EdgeErrorDetail {
  host?: string;
  owner?: string;
  reason?: string;
  token?: string;
}

export class EdgeError extends Error {
  readonly status: number;
  readonly host?: string;
  readonly owner?: string;
  readonly reason?: string;
  readonly token?: string;

  constructor(
    readonly code: EdgeErrorCode,
    detail: EdgeErrorDetail = {},
  ) {
    super([code, detail.reason, detail.host, detail.owner && `(${detail.owner})`].filter(Boolean).join(" "));
    this.status = STATUS[code] ?? 500;
    Object.assign(this, detail);
  }

  body(): { error: EdgeErrorDetail & { code: EdgeErrorCode } } {
    const { code, host, owner, reason, token } = this;
    return { error: { code, host, owner, reason, token } };
  }
}
