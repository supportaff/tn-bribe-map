# TN Bribe & Civic Issue Portal

Anonymous bribe and civic issue reporting platform for Tamil Nadu, India.

**Live:** http://34.47.194.169:3000/

## Features

- **Bribe Reports** — Anonymous reporting by constituency & department
- **Civic Issues** — Report potholes, garbage, water leakage, sewage, and more
- **Interactive Map** — Google Maps with constituency polygons
- **Rankings** — Constituencies & departments ranked by reports
- **Department Analytics** — Breakdown charts by department
- **Transparency Scores** — Department-wise transparency ratings
- **Admin Portal** — Hidden at `/admin-login` for report management

## Tech Stack

- Frontend: HTML/CSS/JS Single Page Application
- Backend: Node.js + Express
- Database: SQLite (better-sqlite3)
- Maps: Google Maps JavaScript API

## Run Locally

    cd backend && npm install && node server.js

Server runs on http://localhost:3000

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | /api/reports/bribes | List all bribe reports |
| POST | /api/reports/bribes | Submit bribe report |
| GET | /api/reports/civic | List all civic issues |
| POST | /api/reports/civic | Submit civic issue |
| GET | /api/constituencies | List 234 TN constituencies |
| GET | /api/stats/bribes | Bribe statistics |
| GET | /api/stats/civic | Civic issue statistics |
| GET/POST/DELETE | /api/admin/* | Admin CRUD (X-Admin-Key header) |

## Data

- No dummy data — 100% real user-submitted reports only
- Rate limited: 10 submissions per hour per IP
- 234 TN Assembly Constituencies (post-2011 delimitation)
- 11 Bribe departments, 10 Civic issue categories
