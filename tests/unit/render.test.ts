import { describe, it, expect } from "@jest/globals";
import * as yaml from "yaml";
import {
  accessLogArgs,
  certNames,
  edgeCommand,
  edgeProofMiddleware,
  renderEdgeCompose,
  renderEdgeDynamic,
  routeUrl,
} from "../../src/edge/render.js";
import type { EdgeConfig } from "../../src/edge/types.js";

const edge: EdgeConfig = {
  org: "acme",
  domain: "acme.localhost",
  aliases: [],
  image: "traefik:v3.7.17",
  workspaces: ["main", "pr-12"],
  routes: {},
  ports: { http: 80, https: 443 },
  stateDir: "/tmp/x",
  tls: { strategy: "mkcert", ca: null },
  tlsFrom: "explicit",
  httpsRedirect: true,
  dockerLabels: null,
  include: null,
  mounts: {},
  networks: [],
  args: [],
};

describe("certificate names", () => {
  it("issues apex, wildcard and per-workspace wildcard names", () => {
    expect(certNames(edge)).toEqual([
      "acme.localhost",
      "*.acme.localhost",
      "*.main.acme.localhost",
      "*.pr-12.acme.localhost",
    ]);
  });
  it("adds a wildcard for a dotted route's zone (app.shop → *.shop)", () => {
    const cfg = {
      ...edge,
      subzones: ["webapp"],
      routes: {
        "app.shop": "http://host.docker.internal:5173",
        "api.shop": "http://host.docker.internal:3001",
        "app.webapp": "http://x",
        "webapp.main": "http://x",
        den: "http://x",
      },
    };
    expect(certNames(cfg)).toEqual([
      "acme.localhost",
      "*.acme.localhost",
      "*.main.acme.localhost",
      "*.pr-12.acme.localhost",
      "*.webapp.acme.localhost",
      "*.shop.acme.localhost",
    ]);
  });
  it("covers every alias domain", () => {
    const both = { ...edge, aliases: ["acme.internal"], workspaces: [] };
    expect(certNames(both)).toEqual([
      "acme.localhost",
      "*.acme.localhost",
      "acme.internal",
      "*.acme.internal",
    ]);
  });
});

describe("H1: the edge's proof on Den's own route", () => {
  const PROOF = "ab".repeat(32);
  const cfg = {
    ...edge,
    routes: {
      den: "http://host.docker.internal:7000",
      app: "http://host.docker.internal:3000",
    },
  };

  it("Den's own route (its port on this host) gets the proof header; other routes never do", () => {
    const doc = yaml.parse(
      renderEdgeDynamic(cfg, { proof: PROOF, ports: new Set([7000]) }),
    );
    expect(doc.http.routers["route-den"].middlewares).toEqual([
      edgeProofMiddleware(PROOF),
    ]);
    expect(doc.http.routers["route-app"].middlewares).toBeUndefined();
    expect(doc.http.middlewares[edgeProofMiddleware(PROOF)]).toEqual({
      headers: { customRequestHeaders: { "X-Den-Edge-Proof": PROOF } },
    });
  });

  it("with no proof, or no route to Den, nothing is added (as before)", () => {
    expect(renderEdgeDynamic(cfg)).toBe(
      renderEdgeDynamic(cfg, { proof: PROOF, ports: new Set([9]) }),
    );
    expect(renderEdgeDynamic(cfg)).not.toContain("den-edge-proof");
  });

  it("the access log keeps no request headers, so the proof never lands in it", () => {
    const args = accessLogArgs({
      ...cfg,
      accessLog: { enabled: true },
    } as unknown as EdgeConfig);
    expect(args).toContain("--accesslog=true");
    expect(args.join(" ")).not.toMatch(/fields\.headers|defaultmode=keep/i);
  });

  it("keeps the https redirect middleware beside it", () => {
    const doc = yaml.parse(
      renderEdgeDynamic(cfg, { proof: PROOF, ports: new Set([7000]) }),
    );
    expect(Object.keys(doc.http.middlewares).sort()).toEqual([
      edgeProofMiddleware(PROOF),
      "to-https",
    ]);
  });
});

describe("renderEdgeDynamic", () => {
  it("routes <name>.<domain> (and aliases) to its upstream over TLS", () => {
    const cfg = {
      ...edge,
      aliases: ["acme.internal"],
      routes: { "webapp.main": "http://host.docker.internal:3000" },
    };
    const doc = yaml.parse(renderEdgeDynamic(cfg));
    const r = doc.http.routers["route-webapp-main"];
    expect(r.rule).toBe(
      "Host(`webapp.main.acme.localhost`) || Host(`webapp.main.acme.internal`)",
    );
    expect(r.tls).toEqual({});
    expect(
      doc.http.services["route-webapp-main"].loadBalancer.servers[0].url,
    ).toBe("http://host.docker.internal:3000");
    expect(doc.http.routers.dashboard).toBeUndefined();
  });
  it("#67: every route's service uses one transport that drops idle upstream connections first", () => {
    const doc = yaml.parse(
      renderEdgeDynamic({
        ...edge,
        routes: { a: "http://a:1", b: "http://b:2" },
        upstreamIdleSeconds: 3,
      }),
    );
    for (const k of ["route-a", "route-b"])
      expect(doc.http.services[k].loadBalancer.serversTransport).toBe(
        "den-upstream",
      );
    expect(doc.http.serversTransports).toEqual({
      "den-upstream": { forwardingTimeouts: { idleConnTimeout: "3s" } },
    });
    expect(
      yaml.parse(renderEdgeDynamic({ ...edge, routes: { a: "http://a:1" } }))
        .http.serversTransports["den-upstream"].forwardingTimeouts
        .idleConnTimeout,
    ).toBe("1s");
  });
  it("#67: the edge's default transport has the same idle limit, for routes Den didn't write (Docker labels)", () => {
    expect(edgeCommand({ ...edge, upstreamIdleSeconds: 3 })).toContain(
      "--serversTransport.forwardingTimeouts.idleConnTimeout=3s",
    );
    expect(edgeCommand(edge)).toContain(
      "--serversTransport.forwardingTimeouts.idleConnTimeout=1s",
    );
  });
  it("keeps a non-443 published port in the HTTPS redirect", () => {
    const redirect = (ports: EdgeConfig["ports"]) =>
      yaml.parse(renderEdgeDynamic({ ...edge, ports })).http.middlewares[
        "to-https"
      ].redirectScheme;
    expect(redirect({ http: 8080, https: 8443 }).port).toBe("8443");
    expect(redirect({ http: 80, https: 443 }).port).toBeUndefined();
    expect(redirect(null).port).toBeUndefined();
  });
  it("rejects reserved and malformed route names", () => {
    expect(() =>
      renderEdgeDynamic({ ...edge, routes: { edge: "http://x" } }),
    ).toThrow(/reserved/);
    expect(() =>
      renderEdgeDynamic({ ...edge, routes: { "Bad Name": "http://x" } }),
    ).toThrow(/lowercase/);
  });
  it("leaves plain HTTP alone when https_redirect is off", () => {
    const doc = yaml.parse(
      renderEdgeDynamic({ ...edge, httpsRedirect: false }),
    );
    expect(doc.http).toBeUndefined();
  });
  it("has no TLS store of its own when it issues no certificate", () => {
    const doc = yaml.parse(
      renderEdgeDynamic({ ...edge, tls: { strategy: "files", ca: null } }),
    );
    expect(doc.tls).toBeUndefined();
    expect(doc.http.routers["to-https"]).toBeDefined();
  });
});

describe("renderEdgeCompose", () => {
  it("publishes host ports when standalone", () => {
    const doc = yaml.parse(renderEdgeCompose(edge));
    expect(doc.services.edge.ports).toEqual(["80:80", "443:443"]);
    expect(doc.services.edge.networks).toEqual(["acme-edge"]);
    expect(JSON.stringify(doc)).not.toContain("docker.sock");
  });
  it("labels the edge container with the state dir and org that own it (0.3.0-dev.40)", () => {
    const doc = yaml.parse(renderEdgeCompose(edge, "/real/edge-dir"));
    expect(doc.services.edge.labels).toEqual({
      "den.edge.root": "/real/edge-dir",
      "den.edge.org": "acme",
    });
    expect(
      yaml.parse(renderEdgeCompose(edge)).services.edge.labels["den.edge.root"],
    ).toBe(edge.stateDir);
  });
  it("publishes nothing when fronted by another proxy", () => {
    const doc = yaml.parse(renderEdgeCompose({ ...edge, ports: null }));
    expect(doc.services.edge.ports).toBeUndefined();
  });

  describe("docker_labels", () => {
    const labelled = {
      ...edge,
      dockerLabels: { network: "apps-network" },
    };
    const doc = yaml.parse(renderEdgeCompose(labelled));
    const cmd: string[] = doc.services.edge.command;
    const proxy = doc.services["docker-proxy"];

    it("reads labels through a read-only socket proxy, never the socket", () => {
      expect(doc.services.edge.volumes.join(" ")).not.toContain("docker.sock");
      expect(proxy.volumes).toEqual([
        "/var/run/docker.sock:/var/run/docker.sock:ro",
      ]);
      expect(proxy.environment).toMatchObject({ CONTAINERS: "1", POST: "0" });
      expect(cmd).toContain(
        "--providers.docker.endpoint=tcp://acme-edge-docker:2375",
      );
    });
    it("exposes nothing by default and routes on the apps network", () => {
      expect(cmd).toContain("--providers.docker.exposedbydefault=false");
      expect(cmd).toContain("--providers.docker.network=apps-network");
      expect(doc.services.edge.networks).toEqual([
        "acme-edge",
        "acme-edge-docker",
        "apps-network",
      ]);
      expect(doc.networks["apps-network"]).toEqual({ external: true });
    });
    it("keeps the socket proxy off every network but its own", () => {
      expect(proxy.networks).toEqual(["acme-edge-docker"]);
      expect(doc.networks["acme-edge-docker"]).toEqual({ internal: true });
    });
    it("is off unless asked for", () => {
      const plain = yaml.parse(renderEdgeCompose(edge));
      expect(plain.services["docker-proxy"]).toBeUndefined();
      expect(plain.services.edge.command.join(" ")).not.toContain(
        "providers.docker",
      );
    });
  });

  it("adds mounts, networks and extra args, and drops ./certs when it issues none", () => {
    const doc = yaml.parse(
      renderEdgeCompose({
        ...edge,
        tls: { strategy: "files", ca: null },
        mounts: { "/host/certs": "/etc/traefik/dynamic/certs" },
        networks: ["more-net"],
        args: ["--accesslog=true"],
      }),
    );
    const svc = doc.services.edge;
    expect(svc.volumes).toEqual([
      "./dynamic:/etc/edge/dynamic:ro",
      "live:/etc/edge/live",
      "/host/certs:/etc/traefik/dynamic/certs:ro",
    ]);
    expect(svc.networks).toEqual(["acme-edge", "more-net"]);
    expect(svc.command).toContain("--accesslog=true");
    expect(doc.networks["more-net"]).toEqual({ external: true });
  });
});

describe("routeUrl", () => {
  it("omits :443 and keeps other ports", () => {
    expect(routeUrl("ui", edge)).toBe("https://ui.acme.localhost");
    expect(routeUrl("ui", { ...edge, ports: null })).toBe(
      "https://ui.acme.localhost",
    );
    expect(
      routeUrl("ui", { ...edge, ports: { http: 8080, https: 8443 } }),
    ).toBe("https://ui.acme.localhost:8443");
  });
});

