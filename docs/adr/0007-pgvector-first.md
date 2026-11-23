# 0007: pgvector before a dedicated vector database

- Status: Accepted
- Date: 2026-11-22

## Context

Agents need similarity search over the application model, element fingerprints and past failures.

## Decision

Use the pgvector extension in the main Postgres database until measured scale requires a dedicated
vector store.

## Consequences

- One database to run, back up and secure.
- Revisit when vector queries become a measurable bottleneck.

## Alternatives considered

- **Qdrant, Pinecone or Weaviate now:** another service to operate before we need it.
