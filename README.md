# ParikshaHub

ParikshaHub runs exam admissions, answer-sheet intake and scoring, and results publication. The gateway is the only published service.

- **Live demo URL** pending
- **Walkthrough video URL** pending

## Local setup

Run from the repository root with Docker and Compose running.

```sh
docker compose up --build -d --wait
```

The gateway is at [http://localhost:8080](http://localhost:8080). Check readiness at [http://localhost:8080/health](http://localhost:8080/health).

For a demo that hides test hooks, start Compose with the gateway override.

```sh
docker compose -f docker-compose.yml -f deploy/public-demo.compose.yml up --build -d --wait
```

### Seed demo admit cards

If the admissions database has no active exam centres, load the demo centre fixture once after startup. This command uses a POSIX shell. In PowerShell, pipe `Get-Content -Raw deploy/demo-centres.sql` to the same `docker compose exec` command.

```sh
docker compose exec -T postgres psql -U admissions -d admissions -v ON_ERROR_STOP=1 < deploy/demo-centres.sql
```

Run the seed with Node 22.6 or later. It submits the five candidate applications, starts and confirms payment, allocates seats, and waits for the admit cards through the gateway. A rerun reuses applications created through the public API, along with their existing seats and ready cards.

```sh
npm --prefix deploy run demo:seed
```

The seed uses `http://localhost:8080` by default. Set `GATEWAY_URL` to target another demo gateway.

## Tests and worker scaling

Install host dependencies with `npm ci`. Keep the local Compose stack running for live scenario tests and replace `N` with the scenario number.

```sh
npm test
npm run scenario -- N --seed 42
```

Scale the admissions worker to three replicas.

```sh
docker compose up -d --scale admissions-worker=3
```

## Demo logins

Use password `Demo@2026` for every demo account.

| Username | Role |
| --- | --- |
| `candidate1`, `candidate2`, `candidate3`, `candidate4`, `candidate5` | Candidate |
| `board` | Examination board |
| `hub1` | Scan hub |
| `department1` | Department |
| `reviewer` | Reviewer |

## Documentation

- [Solution and scenario status](docs/solution.md)
- [Gateway API reference](docs/openapi.yaml)
- [Event contracts and delivery](docs/events.md)
- [Simulator API and fault controls](simulators/README.md)
- [Repository and service conventions](AGENTS.md)
