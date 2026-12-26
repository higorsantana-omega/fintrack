# fintrack

## Technologies

- React.js
- Nest
- Prisma
- PostgreSQL
- Docker
- JWT Authentication
- Radix UI
- Headless UI
- Tailwind CSS
- Cypress

## Screenshot
![screenshot1](https://github.com/higorsantana-omega/fintrack/assets/70420430/731358e8-fdd0-4232-968f-d101bca71115)
![screenshot2](https://github.com/higorsantana-omega/fintrack/assets/70420430/fda36501-1adf-4eec-b6d4-7ad3e7232f52)
![screenshot4](https://github.com/higorsantana-omega/fintrack/assets/70420430/a6042a72-07c3-4d35-b354-efbeb683a0c3)

## Application Entity Relationship Diagram
![ERD - fintrack(1)](https://github.com/higorsantana-omega/fintrack/assets/70420430/7189518b-3429-43b2-9fe4-f0480fbd98ea)

## Running Locally

#### Clone repository
```bash
git clone https://github.com/higorsantana-omega/fintrack.git
```

#### Install dependencies
```bash
cd web && npm ci

cd api && npm ci
```

#### Execute web application in development mode
```bash
cd web && npm run dev

cd api && npm run start:dev
```

## Deploying with Dokploy

1. Create a **Compose** service (type Docker Compose) from this repository, with `./compose.yaml` as the Compose Path.
2. In **Environment**, set the variables listed in `.env.example`.
3. In **Domains**, add the domain for the `web` service on port `80`, with HTTPS on.
4. Deploy.

Caddy serves the web app and forwards `/api` to the API. The API applies pending migrations when it starts.

#### Back up the database
Run it on the VPS, with the name of the `db` container shown by `docker ps`.
```bash
docker exec <db-container> pg_dump -U fintrack fintrack > backup.sql
```
