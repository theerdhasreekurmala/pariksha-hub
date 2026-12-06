// Drizzle schema for the results database. Every service carries the shared outbox/inbox tables.
// Add tables here, then run `npm run db:generate -w @ph/results` to create a migration in ../drizzle.
export { outboxTable, inboxTable } from "@ph/shared";
