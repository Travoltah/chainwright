import type { Kysely } from 'kysely';

/**
 * Run results (build plan slice 1.7): the JUnit report and a message for runs that end in `error` on `runs`,
 * and the dataset row number on `run_steps`.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('runs').addColumn('message', 'text').execute();
  await db.schema.alterTable('runs').addColumn('junit_xml', 'text').execute();
  await db.schema.alterTable('run_steps').addColumn('row_number', 'integer').execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable('run_steps').dropColumn('row_number').execute();
  await db.schema.alterTable('runs').dropColumn('junit_xml').execute();
  await db.schema.alterTable('runs').dropColumn('message').execute();
}
