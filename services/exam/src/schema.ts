// Drizzle schema for the exam database. Every service carries the shared outbox/inbox tables.
// Add tables here, then run `npm run db:generate -w @ph/exam` to create a migration in ../drizzle.
export { outboxTable, inboxTable } from "@ph/shared";
