import type { BlogPost } from "../utils/blog";

export const deletionGuide = {
  title: "Data Deletion Engineering Guide",
  linkText: "Data Deletion Engineering Guide",
  url: "/blog/data-deletion/",
  description:
    "A guide to building a privacy deletion program: defining deletion, coordinating and verifying it across systems, and deleting safely in production.",
};

interface GuideHub {
  id: string;
  title: string;
  summary: string;
  posts: { slug: string; summary: string }[];
}

interface LifecycleStep {
  name: string;
  summary: string;
  posts: { slug: string; label: string }[];
}

export const deletionLifecycle: LifecycleStep[] = [
  {
    name: "Discover",
    summary: "where personal data lives and how it flows",
    posts: [{ slug: "modeling-the-deletion-graph", label: "deletion graph" }],
  },
  {
    name: "Plan",
    summary: "what to delete, keep, or restrict",
    posts: [
      { slug: "why-deletion-means-different-things", label: "deletion patterns" },
      { slug: "deletion-is-not-always-deletion", label: "retention exceptions" },
    ],
  },
  {
    name: "Execute",
    summary: "deletion without disrupting production",
    posts: [
      { slug: "delete-without-breaking-prod", label: "live or scheduled" },
      { slug: "batching-privacy-deletions", label: "batching" },
      { slug: "deleting-customer-data-from-s3-data-lakes", label: "S3 data lakes" },
    ],
  },
  {
    name: "Verify",
    summary: "that the data is actually gone",
    posts: [
      {
        slug: "gaps-in-data-deletion-verification-auditability",
        label: "verification gaps",
      },
    ],
  },
  {
    name: "Keep it deleted",
    summary: "across replays, restores, and leftover copies",
    posts: [
      { slug: "mitigating-personal-data-resurrection", label: "resurrection" },
      { slug: "purging-deleted-data", label: "purging" },
    ],
  },
];

export const deletionHubs: GuideHub[] = [
  {
    id: "foundations",
    title: "Foundations and policy",
    summary: "What counts as deleted, what must be kept, and why it's hard to get right.",
    posts: [
      {
        slug: "why-data-deletion-is-still-unsolved",
        summary:
          "Why a simple request becomes a coordination problem across services, datasets, and teams. Start here if you're new to the topic.",
      },
      {
        slug: "why-deletion-means-different-things",
        summary:
          "Compare hard deletion, soft deletion, tombstones, anonymization, key destruction, and suppression, and what each is meant to achieve.",
      },
      {
        slug: "deletion-is-not-always-deletion",
        summary:
          "Handle legal holds and other retention requirements, and restrict how retained data is used.",
      },
    ],
  },
  {
    id: "orchestration-and-verification",
    title: "Orchestration and verification",
    summary: "How to coordinate deletion across systems, prove it happened, and keep data from coming back.",
    posts: [
      {
        slug: "modeling-the-deletion-graph",
        summary:
          "Map how personal data flows between systems, and find the few dependencies that really need strict ordering.",
      },
      {
        slug: "gaps-in-data-deletion-verification-auditability",
        summary:
          "Why a successful workflow doesn't prove data is gone, and what stronger verification looks like.",
      },
      {
        slug: "mitigating-personal-data-resurrection",
        summary:
          "How upstream systems, event replay, caches, and restored backups bring deleted data back, and the controls that prevent it.",
      },
    ],
  },
  {
    id: "production",
    title: "Production deletion and purging",
    summary: "How to meet deletion deadlines without disrupting databases or leaving copies behind.",
    posts: [
      {
        slug: "delete-without-breaking-prod",
        summary:
          "Choose between live and scheduled deletion for each data store, and work backwards from your deadline.",
      },
      {
        slug: "batching-privacy-deletions",
        summary:
          "Database-specific approaches to indexing, batch sizing, transactions, throughput, and backfills.",
      },
      {
        slug: "deleting-customer-data-from-s3-data-lakes",
        summary:
          "Delete from Parquet, Iceberg, and Delta Lake files that many customers share, without constant rewrites or leftover copies.",
      },
      {
        slug: "purging-deleted-data",
        summary:
          "Clear the copies a delete leaves in streams, materialized views, logs, replicas, and backups.",
      },
    ],
  },
];

export function isInDeletionGuide(post: BlogPost): boolean {
  return deletionHubs.some((hub) =>
    hub.posts.some(({ slug }) => slug === post.id),
  );
}
