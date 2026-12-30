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
  // `image` is a file in src/assets/images/, shown as the post's thumbnail.
  // `crop` fills the thumbnail from this object-position instead of fitting the
  // whole image, for diagrams too tall to read at thumbnail size.
  posts: { slug: string; summary: string; image: string; crop?: string }[];
}

interface LifecycleStep {
  name: string;
  summary: string;
  posts: { slug: string; label: string }[];
}

interface GuideTerm {
  // Public anchor: posts can link to /blog/data-deletion/#id
  id: string;
  term: string;
  // Keep to a line or two; the linked post section has the detail
  definition: string;
  post: { slug: string; anchor?: string };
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

// Terms that several posts rely on, in alphabetical order.
export const deletionTerms: GuideTerm[] = [
  {
    id: "data-resurrection",
    term: "Data resurrection",
    definition:
      "Deleted data unintentionally coming back, such as from an event replay or restored backup.",
    post: {
      slug: "mitigating-personal-data-resurrection",
      anchor: "common-sources-of-unintended-data-resurrection",
    },
  },
  {
    id: "deletion-aware-access-controls",
    term: "Deletion-aware access controls",
    definition:
      "Checks that stop services from reading or sharing the data of customers who have requested deletion, except where retention is required. They contain data that hasn't been deleted yet, but don't replace deletion.",
    post: {
      slug: "mitigating-personal-data-resurrection",
      anchor: "control-2-deletion-aware-access-controls",
    },
  },
  {
    id: "deletion-backfill",
    term: "Deletion backfill",
    definition:
      "Applying past deletion requests to a system that missed them, often because it was just onboarded. Run it separately so that new requests aren't delayed.",
    post: {
      slug: "batching-privacy-deletions",
      anchor: "plan-backfills-as-their-own-workload",
    },
  },
  {
    id: "deletion-budget",
    term: "Deletion budget",
    definition:
      "The time you allow to delete, rerun failures, purge, verify, and fix issues. Set it within your legal deadline, counting from the day your company receives the request.",
    post: {
      slug: "delete-without-breaking-prod",
      anchor: "work-backwards-from-the-deadline",
    },
  },
  {
    id: "purge",
    term: "Purge",
    definition:
      "Removing the copies a delete leaves behind, such as table history and stale views. If other teams can still read a copy, purge it within the deletion budget.",
    post: { slug: "purging-deleted-data" },
  },
  {
    id: "retention-exception",
    term: "Retention exception",
    definition:
      "A documented reason to keep specific data after a deletion request, such as a legal hold. It covers only that purpose, and needs an end date or event.",
    post: { slug: "deletion-is-not-always-deletion" },
  },
  {
    id: "verified-deletion",
    term: "Verified deletion",
    definition:
      "Evidence that no service or team can still access a customer's data, except under a retention exception. A job reporting success isn't enough.",
    post: {
      slug: "modeling-the-deletion-graph",
      anchor: "asynchronous-doesnt-mean-fire-and-forget",
    },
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
        image: "20260530_TypicalDataFlowBehindDeletionRequestExcalidraw.svg",
        crop: "50% 72%",
        summary:
          "Why a simple request becomes a coordination problem across services, datasets, and teams. Start here if you're new to the topic.",
      },
      {
        slug: "why-deletion-means-different-things",
        image: "20260608_SoftDeletionComplianceGapExcalidraw.svg",
        summary:
          "Compare hard deletion, soft deletion, tombstones, anonymization, key destruction, and suppression, and what each is meant to achieve.",
      },
      {
        slug: "deletion-is-not-always-deletion",
        image: "20260620_OneDeletionRequestMultipleRetentionOutcomes.svg",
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
        image: "20260926_WhereDeletionOrderMatters.svg",
        summary:
          "Map how personal data flows between systems, and find the few dependencies that really need strict ordering.",
      },
      {
        slug: "gaps-in-data-deletion-verification-auditability",
        image: "20260612_WhatDeletionSuccessActuallyMeasures.svg",
        crop: "50% 65%",
        summary:
          "Why a successful workflow doesn't prove data is gone, and what stronger verification looks like.",
      },
      {
        slug: "mitigating-personal-data-resurrection",
        image: "20260831_OutOfOrderDeletion.svg",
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
        image: "20261213_ChooseADeletionMode.svg",
        summary:
          "Choose between live and scheduled deletion for each data store, and work backwards from your deadline.",
      },
      {
        slug: "batching-privacy-deletions",
        image: "20261226_TransactionSizeAndLocks.svg",
        summary:
          "Database-specific approaches to indexing, batch sizing, transactions, throughput, and backfills.",
      },
      {
        slug: "deleting-customer-data-from-s3-data-lakes",
        image: "20261228_SameDeleteTwoLayouts.svg",
        summary:
          "Delete from Parquet, Iceberg, and Delta Lake files that many customers share, without constant rewrites or leftover copies.",
      },
      {
        slug: "purging-deleted-data",
        image: "20261227_WhenEachCopyIsGone.svg",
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
