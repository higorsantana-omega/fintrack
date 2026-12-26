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

## Deploying to a VPS

Needs Docker with the Compose plugin, ports 80 and 443 open, and a domain pointing to the VPS.

```bash
cp .env.example .env   # fill in the values
docker compose up -d --build
```

Caddy serves the web app, forwards `/api` to the API and issues the HTTPS certificate. The API applies pending migrations when it starts. Run the same `docker compose up` command after a `git pull` to deploy a new version.

#### Back up the database
```bash
docker compose exec -T db pg_dump -U fintrack fintrack > backup.sql
```
