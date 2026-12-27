---
layout: post
title: "How to batch privacy deletions in DynamoDB, PostgreSQL, MySQL, and Redshift"
date: 2026-12-26 20:30:00 -0800
categories: privacy-engineering right-to-be-forgotten
excerpt: "Batching makes privacy deletion more efficient, but the batch size that works for Redshift can cause an outage on PostgreSQL or MySQL. Here's how to index for deletion, size batches, plan backfills, and protect production in DynamoDB, PostgreSQL, MySQL, and Redshift."
---

Batching makes privacy deletion more efficient, but how much you can safely delete at once depends on the database. One large delete often works best on Redshift. On PostgreSQL or MySQL, the same delete can block writes and leave replicas far behind, so customers see slow requests, errors, or stale data.

This post covers how to batch deletions safely in DynamoDB, PostgreSQL, MySQL, and Redshift, including large backfills. For when to move from live to scheduled deletion, and how to meet your deadline, see ["Delete without breaking prod"]({% post_url 2026-12-13-delete-without-breaking-prod %}).

## Index the deletion key first

The deletion key is whatever you use to find a customer's data, usually a customer ID. Without an index on the deletion key, every lookup scans the whole table. During a backfill, those scans compete with production for I/O and memory.

**Don't start a backfill on a large PostgreSQL, MySQL, or DynamoDB table until lookups by deletion key use an index.** Batching reduces the number of scans, but an index avoids them for both the backfill and every request that follows.

* **PostgreSQL:** use [`CREATE INDEX CONCURRENTLY`](https://www.postgresql.org/docs/current/sql-createindex.html), which doesn't block writes. Verify completion since this can fail and leave an invalid index that must be cleaned up before retrying.
* **MySQL:** InnoDB can [add a secondary index while allowing concurrent table writes](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/innodb-online-ddl-operations.html).
* **DynamoDB:** if the customer ID isn't the partition key, add a GSI on it so that you can query instead of [scanning the entire table](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-query-scan.html).
* **Redshift:** there are no indexes, so cover many requests in each statement to share one scan. Don't change a table's sort key just for deletion.

Building an index also adds load, so schedule it for a quiet period and confirm with `EXPLAIN` that your SQL deletes use it. Indexes add some cost to every write, but for a table with ongoing deletion requests, that's usually better than repeated scans.

Check child tables too. If a table can only be reached through another one, such as order items through orders, index the column that links them.

## Batch many requests, but size transactions for the engine

**For Redshift,** cover many requests in each run, and delete all of their rows in one statement. Commits are expensive and each delete blocks other writes to the same table, so one transaction covering thousands of customers is usually better than thousands of small transactions. Schedule it away from loads, or [split it up](#redshift) if loads can't wait.

**For PostgreSQL and MySQL,** cover many requests in each run, but delete only a few hundred rows per transaction. Finding many customers' rows together saves work, while short transactions release locks quickly and give replicas time to keep up. One huge transaction can [slow down or take down production]({% post_url 2026-12-13-delete-without-breaking-prod %}#why-live-deletion-is-often-a-poor-fit-for-sql-databases-warehouses-and-data-lakes).

![Timeline comparing one large delete transaction, where a conflicting write waits until the whole delete commits, with many short transactions, where the same write waits only briefly](/images/20261226_TransactionSizeAndLocks.svg)

**For DynamoDB,** the delete rate matters more than the batch size. Grouping deletes into a batch request saves round trips, but [each delete consumes the same write capacity](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_BatchWriteItem.html) either way.

![Diagram showing many deletion requests grouped so their rows are found together, then deleted in many short transactions for PostgreSQL and MySQL, one large statement for Redshift, or rate-limited deletes for DynamoDB](/images/20261226_BatchRequestsThenSizeTransactions.svg)

### Choose a starting size

For PostgreSQL and MySQL, start with a few hundred to a thousand rows per transaction, or fewer if deletes cascade to other tables. Then adjust based on how long transactions take and how well replicas keep up. Reasonable starting targets are to:

* Finish each transaction within about half a second.
* Pause while replicas are more than about a second behind, or the primary is under strain.
* Rest between transactions for about as long as the last one took.

The right size varies by workload. GitLab [caps each PostgreSQL cleanup query at 1,000 rows](https://docs.gitlab.com/development/database/loose_foreign_keys/#change-the-batch-size), and advises fewer when rows are expensive to delete.

For DynamoDB, start at around 100 items per second for each table, and raise it while nothing is throttled.

### Track each request, not just each batch

A batch that finishes doesn't prove that every request in it did, since new rows may have arrived while it ran. The job must record the deletion status of each request in each data store:

1. **Before deleting,** recheck legal holds and retention exceptions, then record which customers have rows. Once the rows are gone, you can't tell a completed deletion from one that never matched anything.
2. **Delete** in batches.
3. **After deleting,** mark a request as successful only if no rows remain, and every replica serving reads has caught up.

Keep each request's result outside the job's working tables: deleted, no data found, or failed, with the time and row count. Investigate if "no data found" is unusually common, since it can mean the job is using the wrong key.

The SQL examples in this post use a `deletion_batch` table, which holds the request ID and customer ID for each request in the current run.

```sql
-- Requests in this batch with nothing left to delete in order_events
SELECT b.request_id
FROM deletion_batch b
WHERE NOT EXISTS (
  SELECT 1 FROM order_events o WHERE o.customer_id = b.customer_id
);
```

Leave everything else pending so that the next run picks it up, and alert on requests that stay pending too long.

Check that the job can also [delete rows faster than new requests add them](https://docs.gitlab.com/development/database/batching_best_practices/#batching-in-background-jobs), even at peak. Otherwise, the backlog grows even though every run succeeds.

## Guidance by engine

For each engine, this section covers what to protect, what to watch, and how to delete.

<table class="table-small-bordered top-bottom-padded">
  <thead>
    <tr><th>Engine</th><th>How to batch</th><th>Slow down on</th></tr>
  </thead>
  <tbody>
    <tr><td>DynamoDB</td><td>Rate-limited deletes, up to 25 per request</td><td>Write throttling</td></tr>
    <tr><td>PostgreSQL, MySQL</td><td>Many short transactions</td><td>Replica lag, lock waits</td></tr>
    <tr><td>Redshift</td><td>One large statement per table, or a few medium ones</td><td>Commit queue, blocked loads</td></tr>
  </tbody>
</table>

### DynamoDB

**Protect:** partitions and global secondary indexes (GSIs). Each partition supports up to [1,000 write units per second](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-partition-key-design.html), and a delete uses [one unit per KB of the deleted item](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/read-write-operations.html), rounded up, plus the writes to each GSI that contains it. A GSI without enough capacity can [throttle writes to the base table](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/gsi-throttling.html). Deleting one very large customer can do this through a GSI on customer ID, since every write goes to the same key.

**Watch:** `WriteThrottleEvents` for the table and each of its GSIs.

**Delete:** query the GSI for the customer's primary keys, one page at a time, then delete them with [`BatchWriteItem`](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_BatchWriteItem.html), which allows up to 25 deletes per request.

* **Set a rate limit for each table.** Start around 100 deletes/second/table (about 100 deletes/second for items up to 1 KB), across all workers, to leave room for production traffic even if every delete hits the same partition. Use lower limits for tables with large items or tune based on provisioned write capacity.
* **Retry what wasn't deleted.** A successful response can still list deletes that didn't happen in `UnprocessedItems`. Resend only those, after a randomized wait that grows with each attempt, so that workers don't all retry at once.
* **Cap the retries.** If items still fail, leave the request pending for the next run.

**Verify:** GSI reads are [eventually consistent](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.ReadConsistency.html), so allow a short delay before checking that no items remain.

If you use Time to Live (TTL), allow at least a week before the deletion deadline, since DynamoDB TTL deletion is [best effort and can take days](https://repost.aws/knowledge-center/dynamodb-expired-ttl-not-deleted).

### PostgreSQL

**Protect:** concurrent writes, replicas, and autovacuum. Watch out for cascading deletes: removing one parent row can remove thousands of child rows, and the write-ahead log (WAL) traffic can [leave replicas far behind](https://planetscale.com/blog/dealing-with-large-tables-in-postgres).

**Watch:** `replay_lag` for replicas, and `n_dead_tup` and `last_autovacuum` for each table, all available in the [statistics views](https://www.postgresql.org/docs/current/monitoring-stats.html).

**Delete:** join to `deletion_batch` to find matching rows, and delete them in small transactions.

```sql
-- Repeat until it deletes 0 rows, committing after each batch.
DELETE FROM order_events
WHERE id IN (
  SELECT o.id
  FROM order_events o
  JOIN deletion_batch b ON b.customer_id = o.customer_id
  LIMIT 500
);
```

Delete from child tables first, or count the child rows before relying on a cascade. Index foreign key columns too, since Postgres [doesn't create those indexes automatically](https://www.postgresql.org/docs/current/ddl-constraints.html).

### MySQL

**Protect:** concurrent writes, replicas, and undo history.

* **Row locks:** InnoDB generally locks [every index record scanned by a DELETE](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/innodb-locks-set.html), and at the default isolation level it holds those locks until the transaction ends.
* **Gap locks:** deleting through a non-unique index can also lock adjacent index gaps, blocking inserts for other customers. Running the deletion session under [`READ COMMITTED`](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/innodb-transaction-isolation-levels.html) avoids most of these. New rows for that customer can still arrive mid-delete, so rely on the final check and reruns to catch them.
* **Replication:** with row-based replication, a large delete sends [each row to the replicas separately](https://www.percona.com/blog/how-to-identify-and-cure-mysql-replication-slave-lag/). A replica that falls behind keeps serving the rows you just deleted.

**Watch:** replication lag, lock waits, and the InnoDB [history list length](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/proactive-insights.history-list.html), which grows when old row versions can't be cleaned up.

**Delete:** look up primary keys with an ordinary read, which doesn't take row locks, then delete by primary key in a separate short transaction.

```sql
-- 1. Find up to 10,000 matching rows.
SELECT id
FROM order_events
WHERE customer_id IN (SELECT customer_id FROM deletion_batch)
LIMIT 10000;

-- 2. Delete them by primary key, up to 500 IDs at a time, committing after each delete.
DELETE FROM order_events WHERE id IN (:ids);

-- Repeat steps 1-2 until step 1 finds no rows.
```

`:ids` stands for each group of up to 500 IDs from step 1. Pass it using your database driver's list or placeholder syntax. Looking up more IDs than you delete at once saves repeated lookups while keeping each transaction short.

Commit after each batch, and run the lookup on the primary, since a lagging replica can return rows that you've already deleted. Keep the two steps separate: at the default isolation level, combining them into `INSERT ... SELECT` or a joined delete makes [the read take locks too](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/innodb-locks-set.html).

### Redshift

**Protect:** loads and other writes to the same table, and the commit queue. [Commits are expensive](https://aws.amazon.com/blogs/big-data/top-9-best-practices-for-high-performance-etl-processing-using-amazon-redshift/) in Redshift, so one transaction per deletion request can slow down everyone else's work.

**Watch:** the [`CommitQueueLength`](https://docs.aws.amazon.com/redshift/latest/mgmt/metrics-listing.html) metric in CloudWatch, and `lock_wait_time` in [`SYS_QUERY_HISTORY`](https://docs.aws.amazon.com/redshift/latest/dg/SYS_QUERY_HISTORY.html) for deletes and loads. Users see only their own queries there by default, so the owner of the loads may need to check theirs.

**Delete:** load `deletion_batch` as a staging table, then join to it:

```sql
DELETE FROM order_events
USING deletion_batch
WHERE order_events.customer_id = deletion_batch.customer_id;
```

How much to cover in each statement depends on the table:

* **One statement per run** is often the best starting point. It allows Redshift to optimize the deletion as a single operation and avoids repeated transaction commits.
* **A few medium statements** suit tables with frequent loads, or deletes too long for one batch window. Loads can run in between, and a failure only repeats part of the work, but each statement may scan the table again. Run them one at a time, since they block each other.

Schedule large deletions away from periods of high load where possible, since they can conflict with concurrent writes to the same table and delay other operations.

Check two things before trusting the result:

* **Text matching:** Redshift [ignores trailing spaces](https://docs.aws.amazon.com/redshift/latest/dg/r_Character_types.html) when comparing `VARCHAR` values, and [ignores case](https://docs.aws.amazon.com/redshift/latest/dg/r_COLLATE.html) where a case-insensitive collation is set. If `bob` and `Bob` are different customers, a delete could remove both. If your IDs are case-sensitive, wrap them in `COLLATE(customer_id, 'case_sensitive')` in both the delete and the final check, and create new ID columns with `COLLATE CASE_SENSITIVE`.
* **Row-level security:** the deletion job needs to see every row. If a [policy](https://docs.aws.amazon.com/redshift/latest/dg/t_rls.html) hides some from it, both the delete and the check afterwards will miss them without an error.

Note: Redshift marks deleted rows for removal but doesn't immediately reclaim their storage. Monitor deleted-row accumulation and automatic vacuum activity after large deletion runs. If necessary, schedule VACUUM during a low-traffic period.

## Plan backfills as their own workload

Efficient batching matters most during a backfill. When a service [onboards to deletion]({% post_url 2026-06-12-gaps-in-data-deletion-verification-auditability %}), it may need to process every earlier request at once, which can be far more than it would normally see in months. [Index the deletion key](#index-the-deletion-key-first) before you begin.

![Diagram of a backfill running separately from new requests: a small run is timed, and the backfill scales up only while the data store is healthy, while new requests keep reserved capacity](/images/20261226_BackfillSeparateFromNewRequests.svg)

* **Keep new requests separate.** Give them their own queue or reserved capacity so that the backfill doesn't make them late too.
* **Measure before scaling up.** Time a small run, use it to estimate how long the full backlog will take, and increase the number of requests per run while production metrics stay healthy. If the estimate runs past your deadline, raise it with your privacy team early, and process the oldest requests first.
* **Pause when production is under strain.** Shopify [deleted over 5 billion MySQL records](https://shopify.engineering/how-an-intern-released-3-terabytes-worth-of-storage-before-bfcm) with a job that worked in small chunks, checked database health after each one, and paused automatically until the database recovered. At its peak, it deleted about six million records a minute.

## Checklist for each batch job

Before running a batch job in production:

1. Index the deletion key, and confirm with the query plan that the job uses it. For Redshift, group requests to share a scan instead.
2. Set how many requests each run covers, and how many rows each transaction deletes. For DynamoDB, set a rate limit.
3. Choose which metrics pause the job, and the levels at which it pauses and resumes.
4. Recheck legal holds and retention exceptions just before each delete.
5. Test that the job can stop halfway and safely run again.
6. Delete and check child rows before their parents.
7. Track each request until a check confirms that no rows remain.
8. Give backfills their own capacity, separate from new requests.

Group requests to share the work of finding rows, then size each delete for what the engine can safely handle.

## Posts in this series

1. [Why data deletion is still an unsolved infrastructure problem]({% post_url 2026-05-30-why-data-deletion-is-still-unsolved %})
2. [Why deletion means different things in different systems]({% post_url 2026-06-03-why-deletion-means-different-things %})
3. [Gaps in data deletion verification and auditability]({% post_url 2026-06-12-gaps-in-data-deletion-verification-auditability %})
4. [Deletion is not always deletion: retention exceptions and competing obligations]({% post_url 2026-06-20-deletion-is-not-always-deletion %})
5. [Deleted and back again: mitigating unintended data resurrection]({% post_url 2026-08-30-mitigating-personal-data-resurrection %})
6. [Model a deletion graph, but don't execute it]({% post_url 2026-09-26-modeling-the-deletion-graph %})
7. [Delete without breaking prod: when to stop deleting live and start scheduling]({% post_url 2026-12-13-delete-without-breaking-prod %})
8. (Current post) How to batch privacy deletions in DynamoDB, PostgreSQL, MySQL, and Redshift
9. [How to purge deleted personal data from databases and backups]({% post_url 2026-12-27-purging-deleted-data %})
