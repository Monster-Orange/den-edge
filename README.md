# den-edge

One local edge server per machine: HTTPS names, certificates and port leases for many apps.

- Runs once per machine. It owns ports 80 and 443 and runs Traefik underneath.
- An app registers and gets a leased port that stays the same across restarts.
- Anything else registers with a route file, an include folder, or the small local API (HTTP over a Unix socket) that Den and other tools use. There is no command that registers a route.
- A host name belongs to whoever claimed it first.

Status: early (0.1.x). The server is tested on Linux against real Docker in CI. It has not been tried with real Docker on macOS yet.

## Install and run

Needs Node 22.13 or newer, Docker, and [mkcert](https://github.com/FiloSottile/mkcert) (for local certificates).

```
npm install --global @monster-orange/den-edge
den-edge up        # installs and starts it as a user service (launchd or systemd)
den-edge status    # what is running, and what was rejected
den-edge claims    # host names and who holds them
den-edge release <host|id>
den-edge trust     # install the local certificate authority
den-edge down      # stop and remove the service
den-edge serve     # run in the foreground
den-edge --version  # print the version
den-edge --help     # print the usage
```


## Undo a takeover

**People sign in again only on a Den whose web port changes.** Den's sign-in cookie is named after its web port, and the undo can move a Den back to another port. A Den that keeps its port keeps people signed in.

`den-edge adopt <edge state folder>` takes over an edge that Den was running. Undoing it puts that folder and den-edge's settings file back as they were before the takeover, so Den can run the edge again.

1. Stop den-edge and its proxy, then put Den's files back:

   ```
   den-edge down
   den-edge adopt --undo
   ```

2. Tell Den to stop using den-edge. A Den that registered with den-edge keeps a lease from it, and while it does, `stack up` refuses and requests through Den's own edge are not believed. In the Den's folder, put this in `config/local/user.yml` (add `server: off` under `edge:` if that block is already there):

   ```yaml
   edge:
     server: off
   ```

   If you skip this step, the lease stays in force: `stack up` refuses, Den doesn't trust requests through its own edge, and everyone has to sign in, every time.

3. Restart Den's web server, then start its edge. Do it in this order, because the restart can move Den to another port and the edge has to be told:

   ```
   den web restart
   den edge up
   ```

From `den-edge down` until `den edge up` finishes, no host name behind the edge answers. Run the steps one after the other.

If your Den has its own command name, use that instead of `den`.

If you added more Dens with `den-edge import <edge state folder>`, the undo gives each of those folders back to its Den too, and den-edge stops serving them. Do steps 2 and 3 for each of those Dens as well. Their host names don't answer until you do.

The undo refuses while the den-edge server is running (`server_running`). Claims made through den-edge after the takeover are not carried back: start those stacks again, each from its own Den.

To take over again later, remove the `server: off` line from each Den.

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
networks: []                  # Docker networks the proxy joins; each must exist
# docker_labels: { network: apps-network }   # turns the Docker provider on; the network must exist
image: traefik:v3.7.17
container: den-edge          # the proxy container's name; must end in -edge
service_label: com.den-edge.server # macOS: the login service's launchd label
```

`container` names the proxy container and the Docker network, project and socket proxy built from it (`<name>-edge`, `<name>-edge-live`, `<name>-edge-docker`). To run a second edge on one machine, give it its own home folder and its own `container`, ports and port pool: it then never touches the first edge's container. A server that adopted an edge under another name refuses to start when `container` disagrees with it.

`service_label` names the launchd job that `up` installs and `down` removes, so a second den-edge on one Mac can have its own. Run `den-edge down` before changing it, or the job under the old label stays. Linux ignores it.

The edge gives a whole request 10 minutes to arrive (`respondingTimeouts.readTimeout=600s` on web and websecure; Traefik's own default is 60s, which cuts off a slow upload). A `readTimeout` for an entrypoint in `args:` replaces it for that entrypoint. The edge restarts once, the first time it gets the flag.

The settings file is read when the server starts: after changing it, restart the service (`den-edge down`, then `den-edge up`). A setting the server does not know is refused with its name. A network in `networks` or `docker_labels` that does not exist stops the proxy from starting and the error is `network_missing`, naming it. `access_log` is not supported yet (see the issues).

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

Folders of raw proxy files (extra routers with their services, plus any middlewares they use). Each file is checked, then copied in beside the generated routes:

- it must parse and have at least one router and one service; a file with only middlewares is refused (`no_routers`). Every router must name a service that exists;
- no name may start with `den-` or be one the server defines itself (`to-https`, `route-…`, `proof-…`);
- no edge proof header;
- no router rule may name a host (written as ``Host(`…`)``, compared in lower case) that another owner has;
- no name another included file already defines.

A file that fails is not served and is listed under `rejected`. Not checked: rules written with `HostRegexp`, rules with no host at all, and the `tcp`, `udp` and `tls` sections, which are copied as written. An include folder that cannot be read keeps its previous files.

## Docker labels

`docker_labels: { network: … }` turns on the Docker provider on that network, through a socket proxy. Routes made from labels are outside the claims above.

## License

MIT, see [LICENSE](LICENSE).
