# Live demo

## Start

Run from this folder. Replace the `--env-file` path if your API key file is elsewhere.

```bash
docker compose --env-file ../../../engine/.env -f deploy/docker-compose.yml -f deploy/docker-compose.embedder.yml up -d --wait
make demo-site
```

Open http://127.0.0.1:8090. Stop with Ctrl+C, then `make down`.

## What to show (about 5 minutes)

| # | Do this | What happens |
|---|---|---|
| 1 | Food tab: add dishes, Place order | Steps complete one by one |
| 2 | Press "Permanent" next to Find driver, then order | That step fails; kitchen, ingredients and payment are undone |
| 3 | Order, then Crash the server with the most shards | Another server takes over after about 30 s. Press Start afterwards |
| 4 | Flight tab: send a request, then Approve | One seat, one ticket |
| 5 | Tick "Agent forgets it already booked", send again | The agent asks to book twice. The engine stops it, or asks you |

## Be honest about

- Flights, payments and drivers are simulated. The AI model, the engine, the failures and the duplicate check are real.
- "Forgets" is switched on by us. The new wording comes from the real model.
- The duplicate check can miss a reworded repeat. The page then says the seat was booked twice.
- This demo uses the `generic-v2-places` check and holds unsure cases for a person. The engine's defaults differ, so do not quote this demo as the measured results.
- A crash only delays orders on the crashed server. Orders on other servers carry on at once.
