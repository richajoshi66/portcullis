# Security policy

Portcullis is a portfolio project, not a certified security product. Do not rely on it to protect production systems.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's "Report a vulnerability" button on this repository's Security tab, not in a public issue. Include the version or commit, what you did, and what happened.

## Scope

In scope: authentication bypass, a client token reaching an upstream, audit records that can be changed or dropped without verification noticing, header-versus-body confusion that lets a request be routed or judged as something it is not, and anything that leaks tool-call arguments into logs or storage.

The known gaps are listed in [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md). Reports about those are still welcome if you can show a concrete exploit.
