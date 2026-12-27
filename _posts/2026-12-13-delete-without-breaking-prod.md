---
layout: post
title: "Delete without breaking prod: when to stop deleting live and start scheduling"
date: 2026-12-13 20:30:00 -0800
categories: privacy-engineering right-to-be-forgotten
excerpt: "Deleting data as soon as a request arrives is simple, but on busy SQL databases and data warehouses those deletes compete with customer traffic, and a backfill or burst of requests can cause an outage."
---

In October 2022, a Slack customer removed a large number of users from their workspace. Each removal started an asynchronous "forget user" job, which fanned out into more jobs to unsubscribe that user from every channel and thread they followed.

One shard held 6% of the affected data. Its primary ran out of memory, a promoted replica did the same, and the cycle repeated. Slack recovered by fixing the job, provisioning larger replicas, and temporarily disabling Thread View, as described in ["The Query Strikes Again"](https://slack.engineering/the-query-strikes-again/).

Slack's job was removing users from a workspace, not handling privacy requests, but a privacy deletion program creates the same pattern: each customer deletion request fans out to many writes across production tables. Running deletion asynchronously keeps callers from waiting, but does nothing to protect the database.

Now picture dozens of services, most deleting data as soon as a request arrives. That's simple, keeps the exposure window short, and holds up well for a key-value store with capacity to spare. On busy SQL databases and data warehouses, it's often a poor choice: deletes compete with customer traffic for I/O, replication, and sometimes locks, and a backlog of older requests multiplies the load.

This post covers how to recognize when live deletion is the wrong fit, and how to move services to scheduled batches while keeping data inaccessible and deadlines intact.

## When to stop deleting live

Whether live deletion works depends on the data store, so choose a mode for each one:

![Flowchart for choosing a deletion mode for each data store. The same steps are listed below.](/images/20261213_ChooseADeletionMode.svg)

Ask these questions in order, and stop at the first yes:

1. **Is it a backfill of older requests?** Run scheduled batches, separately from new requests.
2. **Is it a data warehouse or data lake?** Run scheduled batches, with many requests per statement.
3. **Is it a busy SQL table, or are a customer's rows expensive to find?** Run scheduled batches, committing in short transactions.
4. **Do deletes push replica lag, lock waits, or throttling past your alert levels?** Queue deletes and drain them based on database health. If requests still fall behind, switch to scheduled batches.

If none apply, delete live with a rate limit. For every mode except live deletion, [hide the data first](#hide-first-when-deletion-will-be-delayed).

### Why live deletion is often a poor fit for SQL databases, warehouses, and data lakes

The usual way to avoid row deletes at scale is to [drop whole tables or partitions](https://planetscale.com/blog/the-only-scalable-delete) instead. That rarely helps here: most tables are organized around how each service reads its data, not by customer, so a customer's rows sit alongside everyone else's.

The worst case is a missing index. If a PostgreSQL or MySQL table has no index on customer ID, 1,000 deletion requests can mean 1,000 full table scans, enough to slow down production before any rows are deleted. Even with an index, each delete touches many pages and every index on the table.

Data warehouses and data lakes are built for large scans, not for finding a few rows. Deleting a customer from Parquet or JSON files in S3 typically means reading every file that might contain their rows and rewriting the ones that do. Apache Iceberg and Delta Lake tables can instead write small delete files that mark which rows to skip, but the data stays in the original files until they're compacted. Deleting 1,000 customers one at a time from 1 TB of shared files can mean reading up to 1 PB, compared with 1 TB in one batch, so cover many requests in each pass.

Deletes also cause replica lag and lock waits. [PostgreSQL](https://www.postgresql.org/docs/current/explicit-locking.html) blocks other writers to the deleted rows, [MySQL](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/innodb-locks-set.html) can also block other customers' inserts, and [Redshift](https://repost.aws/knowledge-center/prevent-locks-blocking-queries-redshift) blocks other writes to the whole table until the transaction ends. Both problems have caused public incidents. At PlanetScale, a client's cascading deletes [kept timing out and retrying](https://planetscale.com/blog/dealing-with-large-tables-in-postgres). The write load made replicas lag, so reads moved to an already busy primary, and the result was an outage. In April 2026, a background cleanup job at Harness ran a large, non-batched delete in a single transaction, and the [lock contention](https://status.harness.io/incidents/bsp454fy2v0p) slowed its Feature Flags APIs and SDK initialization.

DynamoDB avoids most of this, since it doesn't lock rows, and deleting by partition key is cheap. If a customer owns multiple items under one partition key, query the partition key and delete matches in batches. The remaining risks are throttling since deletes use write capacity across the table and each global secondary index (GSI), and tables not keyed by customer, where finding the items requires a GSI or table scan.

## Define "done" by who can still read the data

Before moving a service off live deletion, agree on what it means to be "done" deleting. For this post, a system is done when data that is subject to deletion is inaccessible to every service and team, except where there are [documented retention exemptions]({% post_url 2026-06-20-deletion-is-not-always-deletion %}).

A `DELETE` statement that succeeded isn't proof that the data is inaccessible. Teams may take up to three steps to reach that point.

1. **Hide:** block reads, exports, and events for the customer.
2. **Delete:** remove the rows from the live tables.
3. **Purge:** remove whatever the engine keeps after a delete, such as old row versions, table history, and expired items.

Hiding doesn't replace deleting: hidden data still has to be deleted later.

### Hide first when deletion will be delayed

Scheduling deletion gives downstream systems longer to copy data that should be gone. Hiding data pending deletion closes that window.

Exposing a `deleted` flag that each consumer has to remember to check isn't enough. Enforce access controls in query layers, exports, and event streams. I cover these deletion-aware access controls in ["Deleted and back again: mitigating unintended data resurrection"]({% post_url 2026-08-30-mitigating-personal-data-resurrection %}).

For example, give other teams access to a view that excludes customers in a central deletion registry, and remove their direct access to the underlying table. If you use row-level security instead, check who can bypass it: in PostgreSQL, [table owners and superusers typically can](https://www.postgresql.org/docs/current/ddl-rowsecurity.html).

The registry is itself personal data. Store only internal IDs, restrict who can read it, decide how long each entry needs to stay, and keep it small and indexed so that filtering every query against it stays cheap.

Meta's deletion framework follows a similar sequence: it [hides the object immediately](https://engineering.fb.com/2020/08/12/security/delf/), then deletes the underlying data asynchronously.

### Decide whether the purge belongs in the budget

In many data stores, deleting a row doesn't immediately remove it. PostgreSQL leaves dead rows until vacuum, and table formats such as Apache Iceberg and Delta Lake keep older data files for time travel. A **purge** removes what the delete left behind. Some engines purge in the background, some need you to run it, and others such as DynamoDB don't expose one for explicit deletes.

Not every purge has to finish before a request is done. Ask:

> After the delete commits, can another team still read the data through any allowed access path?

If so, the purge is part of the deletion request and must finish within the budget. If not, it's engine maintenance: it still needs an owner and a schedule, but it doesn't hold up the request.

![Diagram showing that after a delete commits, the live table no longer returns the rows, but lagging replicas, materialized views, table history, and expired TTL items can still be read by other teams](/images/20261213_WhereDeletedDataIsStillReadable.svg)

<table class="table-small-bordered top-bottom-padded">
  <thead>
    <tr>
      <th>What remains after a delete</th>
      <th>Can other teams read it?</th>
      <th>What to do</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td>Dead rows awaiting vacuum or undo purge (PostgreSQL, MySQL, Redshift)</td>
      <td>Not through new queries once the delete is visible</td>
      <td>Treat as maintenance, and monitor it for performance and storage</td>
    </tr>
    <tr>
      <td>Replicas that haven't applied the delete</td>
      <td>Yes, until they catch up</td>
      <td>Confirm every replica has caught up before verifying</td>
    </tr>
    <tr>
      <td>Expired DynamoDB TTL items</td>
      <td>Yes, until DynamoDB removes them</td>
      <td>Filter on every read path, or delete explicitly within the budget</td>
    </tr>
    <tr>
      <td>Materialized views and derived tables</td>
      <td>Yes, until refreshed or rebuilt</td>
      <td>Refresh within the budget</td>
    </tr>
    <tr>
      <td>Table history and time travel (such as Iceberg tables in Athena or S3 Tables)</td>
      <td>Yes, by querying an older version</td>
      <td>Purge within the budget</td>
    </tr>
    <tr>
      <td>Backups and snapshots</td>
      <td>Only if restored or shared</td>
      <td>Restrict access, set an expiry, and reapply deletions on restore</td>
    </tr>
  </tbody>
</table>

Purges can have their own delays. On AWS, you're most likely to see this with Apache Iceberg tables in Athena or S3 Tables, where older snapshots stay readable through time travel queries until they expire. Both expire snapshots after 5 days by default (configurable), but Athena only does so when you run [`VACUUM`](https://docs.aws.amazon.com/athena/latest/ug/vacuum-statement.html), while [S3 Tables](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-maintenance.html) does it automatically. Delta Lake's `VACUUM` defaults to 7 days. With defaults like these, a delete that runs on day 28 of a 30-day budget will miss it.

Inaccessible doesn't always mean erased, either. GDPR's definition of processing [includes storage](https://gdpr-info.eu/art-4-gdpr/), and CCPA regulations require businesses to [permanently and completely erase](https://www.law.cornell.edu/regulations/california/11-CCR-7022) personal data, with more flexibility for backups. Agree with your privacy team on how long physical remnants and backups can remain, even when nobody can query them.

## Work backwards from the deadline

Start with the external limits. GDPR requires erasure ["without undue delay"](https://gdpr-info.eu/art-17-gdpr/), and a response on the action taken [within one month](https://gdpr-info.eu/art-12-gdpr/), which can be extended by up to two months where the complexity or number of requests makes it necessary. CCPA regulations require a response [within 45 calendar days](https://www.law.cornell.edu/regulations/california/11-CCR-7021), extendable to 90 with notice. From January 1, 2027, California's Delete Act [gives data brokers 30 days](https://cppa.ca.gov/regulations/pdf/data_broker_reg_delete_act_statute_eff_20270101.pdf), down from 45, for requests made through the state's Delete Request and Opt-out Platform (DROP).

Then set an internal budget that leaves room for failure. Count from the day your company receives the request, not the day it reaches each service. Here's an example for a 30-day budget:

![Timeline of a 30-day deletion budget: hide the data by day 1, delete rows by day 7, rerun failed deletes by day 14, escalate on day 14 if reruns still fail, wait for table history to expire by day 21, verify by day 23, and reserve the remaining 7 days to fix what verification finds](/images/20261213_ThirtyDayDeletionBudget.svg)

These dates are the latest each step should finish, so aim to be earlier. To set your own, start from the deadline and subtract the time reserved for fixes, verification time, longest purge delay, and time for reruns. What's left is the latest day the delete can run. If the result is too tight, shorten the history retention or run batches more often.

If reruns are still failing on day 14, escalate to the service owner and your privacy team. That leaves more than half the budget to fix the cause, and time to decide on an extension, which GDPR requires you to [tell the person about within the first month](https://gdpr-info.eu/art-12-gdpr/).

## Moving a service from live to scheduled deletion

For each data store, move in small steps:

1. **Index the key you delete by.** Where the engine supports indexes, confirm that deletes use one instead of scanning the table. Build it online, such as with `CREATE INDEX CONCURRENTLY` in PostgreSQL, since the build adds its own load.
2. **Queue the deletes, but keep draining them immediately.** This separates receiving a request from running it, without changing how soon data is deleted.
3. **Hide the data and verify it.** Confirm that other teams can't read it before adding any delay.
4. **Add a rate limit and a health check.** For some key-value stores and low-traffic tables, this is enough, and they can stop here.
5. **Switch to scheduled batches.** Start with one table, and compare production metrics and request age before and after.
6. **Maintain a way to run a batch on demand.** Use it for requests close to their deadline, or if a batch run fails. It reuses the same job, rate limit, and health checks.

When a service switches modes, and for any delayed delete:

* Keep the original deadline for requests already in progress.
* Make deletes safe to run twice, since the old and new paths may both pick up the same request.
* Just before a delayed delete runs, recheck legal holds, and find rows by the IDs captured with the request.

## Throttle without missing the deadline

Pausing deletion during high customer traffic can be the right call in production. Netflix treats deletes as [low-priority work that yields to live traffic](https://www.infoq.com/presentations/architecting-deletion-system), and privacy deletions can do the same, but only until their deadline. If each retry runs into another busy period, those pauses can add up to a missed deadline.

![Diagram of a deletion scheduler that slows down when the data store reports lag or throttling and alerts an owner when a request falls behind its budget](/images/20261213_BalancingHealthAndDeadline.svg)

* Pause and resume based on several signals, such as replica lag, primary load, write throttling, and lock waits. In September 2026, a background data clean-up job at GitHub [slowed its writes only when replicas fell behind](https://github.blog/news-insights/company-news/github-availability-report-september-2026/), so it kept writing while the primary database was overloaded. Issues, pull requests, Actions, and signups were disrupted for about two hours.
* Start slowly, and increase the rate as you gain confidence.
* Spread requests out so that they don't all land in the same nightly run.
* Process requests closest to their deadline first, so pauses delay the newest requests instead of the oldest.
* Back off between retries. Many teams underestimate how quickly simple retries add to throttling and turn a slowdown into a production incident.
* Alert on the oldest unfinished request, since a short queue can still hide one that has been stuck for weeks. Notify its owner when it misses a milestone in the budget, while there's still time to fix the cause or find a quieter period.

## Verify what other teams can read

The deletion job can tell you that it ran. To know whether the data is inaccessible, check from the perspective of the teams who shouldn't see it.

Using the same kind of role that another team would have, query for a sample of deleted customers through each read path: primary tables, replicas, search indexes, materialized views, table history, and exports. The only results should be those covered by documented retention exemptions.

Sampling shows that the process works, not that a specific request was completed. For that, keep a per-request record of which batch deleted the data in each system and when, so that you can still [show what happened]({% post_url 2026-06-12-gaps-in-data-deletion-verification-auditability %}).

## Who should own deletion decisions

Most teams and business leaders underestimate the effort of building a custom deletion workflow for each service. Each one has to handle the usual scenarios correctly, avoid affecting customers, and meet compliance deadlines. With many services and separate engineering teams to onboard, that effort is repeated for every one of them.

It's no longer reasonable to ask each engineering team to own every decision about how to delete data and meet compliance requirements. Instead, privacy teams should provide standard guidance and tooling that's extremely simple to onboard to. Ideally:

* Each service owner chooses from a small set of settings that can be understood in seconds.
* Auditability, proof of deletion, throttling, and retries are handled by central tooling, rather than implemented by every team.

Before onboarding a dataset at all, ask whether the service needs the personal data in it. Where it isn't business-critical, dropping it is often cheaper than deleting it on request. For the datasets that do need personal data, the checklist below is a starting point for that guidance.

## Checklist for each data store

1. What hides the data, and which read paths does it cover?
2. Which health signal slows deletion down?
3. After a delete, what can other teams still query, and what removes it?
4. What is the latest day the delete can run and still leave time for reruns, purging, and verification?
5. Who is alerted when a request falls behind, and what can they do about it?
6. Who owns purges, backups, and recovery copies, and when does each expire?
7. Is the key you delete by indexed, or do requests share a scan?
8. What is rechecked just before the delete runs?

If live deletion is cheap for a data store and doesn't cause contention, start there since it's simplest to build. Everywhere else, hide the data first and move deletions to scheduled batches that back off when throttled, so production stays healthy and you still meet the deadline.

In the next post, I'll look at [how to batch privacy deletions in DynamoDB, PostgreSQL, MySQL, and Redshift]({% post_url 2026-12-26-batching-privacy-deletions %}).

## Posts in this series

1. [Why data deletion is still an unsolved infrastructure problem]({% post_url 2026-05-30-why-data-deletion-is-still-unsolved %})
2. [Why deletion means different things in different systems]({% post_url 2026-06-03-why-deletion-means-different-things %})
3. [Gaps in data deletion verification and auditability]({% post_url 2026-06-12-gaps-in-data-deletion-verification-auditability %})
4. [Deletion is not always deletion: retention exceptions and competing obligations]({% post_url 2026-06-20-deletion-is-not-always-deletion %})
5. [Deleted and back again: mitigating unintended data resurrection]({% post_url 2026-08-30-mitigating-personal-data-resurrection %})
6. [Model a deletion graph, but don't execute it]({% post_url 2026-09-26-modeling-the-deletion-graph %})
7. (Current post) Delete without breaking prod: when to stop deleting live and start scheduling
8. [How to batch privacy deletions in DynamoDB, PostgreSQL, MySQL, and Redshift]({% post_url 2026-12-26-batching-privacy-deletions %})
9. [How to purge deleted personal data from databases and backups]({% post_url 2026-12-27-purging-deleted-data %})
