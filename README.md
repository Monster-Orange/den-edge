# den-edge

One local edge server per machine: HTTPS names, certificates and port leases for many apps.

- Runs once per machine. It owns ports 80 and 443 and runs Traefik underneath.
- An app registers and gets a leased port that stays the same across restarts.
- Anything else registers with a route file, a command or a small local API.
- A host name belongs to whoever claimed it first.

Status: early development. Nothing is published to npm yet.

## License

MIT, see [LICENSE](LICENSE).
