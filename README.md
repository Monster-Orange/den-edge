# den-edge

One local edge server per machine: HTTPS names, certificates and port leases for many apps.

- Runs once per machine. It owns ports 80 and 443 and runs Traefik underneath.
- An app registers and gets a leased port that stays the same across restarts.
- Anything else registers with a route file, a command or a small local API.
- A host name belongs to whoever claimed it first.

Status: early development. Nothing is published to npm yet. The server is tested on Linux against real Docker in CI. It has not been tried with real Docker on macOS yet.

## Folders

```
~/.config/den-edge/config.yml    settings, edited by a person
~/.config/den-edge/routes.d/     route files anyone can drop in
~/.local/share/den-edge/         registry.json, api.sock, certs/, dynamic/
```

Only the server writes `dynamic/`, the folder the proxy reads.

## Settings

```yaml
publish: true                 # false when a front proxy owns 80 and 443
ports: { http: 80, https: 443 }
port_pool: [7800, 7999]       # leases come from here
domains:
  - name: example.localhost
    tls: { strategy: mkcert }
include: []                   # folders of raw Traefik files
docker_labels: { network: apps-network }
networks: []                  # Docker networks the proxy joins
image: traefik:v3.7.17
```

A setting the server does not know is refused with its name. `access_log` is not supported yet (see the issues).

## Route files (`routes.d/`)

One owner per file:

```yaml
version: 1
owner: shop-app
routes:
  - host: shop.example.localhost
    to: { port: 3000 }
  - host: api.shop.example.localhost
    to: { container: shop-api-1, port: 8080, network: shop_default }
```

- A file that asks for a host someone else owns, or is not valid, is rejected whole and listed under `rejected` in `status`. The other files still serve.
- A file that was valid and is then edited into something invalid stops serving.
- Deleting a file removes its routes. Changes are picked up at the next apply and at the latest on the 30-second refresh.
- A host belongs to whoever claimed it first: a file that is already there when a registration asks for the same host keeps it.
- If the folder cannot be read (anything but a missing folder), what is served stays and `status` lists the folder as unreadable.

## Include folders (`include:`)

Folders of raw proxy files (middlewares, extra routers). Each file is checked, then copied in beside the generated routes:

- it must parse, and every router must name a service that exists;
- no name may start with `den-` or be one the server defines itself (`to-https`, `route-…`, `proof-…`);
- no edge proof header;
- no router rule may name a host (written as ``Host(`…`)``, compared in lower case) that another owner has;
- no name another included file already defines.

A file that fails is not served and is listed under `rejected`. Not checked: rules written with `HostRegexp`, and rules with no host at all. An include folder that cannot be read keeps its previous files.

## Docker labels

`docker_labels: { network: … }` turns on the Docker provider on that network, through a socket proxy. Routes made from labels are outside the claims above.

## License

MIT, see [LICENSE](LICENSE).
