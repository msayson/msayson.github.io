---
layout: post
title: "How to delete customer data from S3 data lakes without constant rewrites"
date: 2026-12-28 20:30:00 -0800
categories: privacy-engineering
excerpt: "Deleting one customer from an S3 data lake can mean deleting a few files or rewriting most of the lake. Which one depends on how the files are partitioned. Here's how to delete from each layout, size batches, and make sure the data is really gone."
---

Deleting a customer from an S3 data lake can be as simple as deleting a few files, if the files are partitioned by customer ID. When they aren't, S3 data deletion is often expensive and easy to get wrong, and it can mean rewriting most of the lake.

That's because S3 has no index on what's inside your files. If they're partitioned by something else, such as date, each file usually mixes many customers. File statistics rarely help: Parquet, Iceberg, and Delta Lake typically track only the minimum and maximum customer ID per file or row group, and in mixed files that range covers almost everyone. Rewriting those files while other jobs are using them is also an easy way to corrupt or duplicate data.

You may have some of each layout, so this post covers both. It builds on [batching privacy deletions]({% post_url 2026-12-26-batching-privacy-deletions %}), which covers DynamoDB, PostgreSQL, MySQL, and Redshift.

![Diagram comparing the same customer's rows in two layouts. Partitioned by customer ID, they fill 3 files that can be deleted without rewriting anything. Partitioned by date, they are scattered across 11 of 12 files, which all have to be rewritten](/images/20261228_SameDeleteTwoLayouts.svg)

## If files are partitioned by customer ID

For plain files, delete everything under each customer's partition. [Each S3 request can delete up to 1,000 objects](https://docs.aws.amazon.com/AmazonS3/latest/API/API_DeleteObjects.html), but check each response for per-key errors, since a request can return `200` when some deletes failed. For Iceberg or Delta Lake, run a `DELETE` that matches whole partitions, and never remove the files directly: the table metadata would still point to them, so queries could fail.

Nothing needs to be rewritten, and the cost follows the number of customers deleted, so small, frequent runs work well. Old object versions and table snapshots still hold the data until you [purge them](#purge-what-the-delete-leaves-behind).

Check two things first:

* **Is it one partition per customer, or a hash bucket?** With millions of customers, one partition each can create too many small files, so tables are often bucketed by a hash of the customer ID instead. Those files are still shared. A batch of 100 customers touches about 10% of 1,000 buckets, but a batch of 10,000 touches all of them, so treat large batches like the mixed files below.
* **Is the customer ID anywhere else?** Copies, exports, and derived tables are often partitioned differently.

Don't partition by customer ID just to make deletions cheaper. If most queries span all customers, they'd have to open many small files, which can make them much slower and more expensive. Partition by the few attributes most queries filter on, then batch deletions to make every rewrite count.

## If files are partitioned by something else

Let raw data expire where you can: files that are always removed before the deletion deadline never need to be rewritten.

The rest have to be rewritten without the deleted customers' rows. How many depends on the batch size and on how many customers share each file. For 10 million customers spread randomly across files, a batch touches about this share of them:

<table class="table-small-bordered">
  <thead>
    <tr><th>Customers per file</th><th>100 deleted</th><th>1,000 deleted</th><th>10,000 deleted</th></tr>
  </thead>
  <tbody>
    <tr><td>1,000</td><td>1%</td><td>10%</td><td>63%</td></tr>
    <tr><td>10,000</td><td>10%</td><td>63%</td><td>~100%</td></tr>
    <tr><td>100,000</td><td>63%</td><td>~100%</td><td>~100%</td></tr>
  </tbody>
</table>

If each customer's activity is concentrated in fewer files, a batch touches fewer of them. Measure a sample of your own data before you plan around these numbers.

### Run fewer, larger batches

Once a batch touches nearly every file, the cost depends on how much data is stored, not how many customers are deleted. If requests arrive every day, a nightly job can end up rewriting most of the shared files every night. With 5 PB of shared files, that's up to 150 PB a month, compared with about 22 PB for a weekly run that deletes the same customers.

For petabyte-scale lakes where each batch touches most shared files, running at most weekly is usually a good starting point. As stored data, request volume, or a backlog grows, add more requests to each run instead of running more often. Your deletion budget limits how far apart those runs can be. A weekly run deletes each request within 7 days, which fits the [30-day budget]({% post_url 2026-12-13-delete-without-breaking-prod %}#work-backwards-from-the-deadline) from an earlier post, as long as the data is hidden in the meantime.

Leave time for the purge too. With default settings, [S3 Tables](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-tables-considerations.html) can keep deleted data for another 15 days: 5 until snapshots expire, then 10 until the files are removed. With a weekly run, that's up to 22 days before counting run and compaction time. You can shorten these to as little as one hour and one day, but that leaves less time to recover from a bad delete, and the file removal setting applies to the whole table bucket. Delta Lake's [`VACUUM`](https://docs.delta.io/latest/delta-utility.html) keeps files for 7 days by default, and you have to schedule it yourself.

A backlog is where batching helps most: once a batch touches most files, adding thousands more customers costs little extra. If you're removing most of a table, copying the rows you're keeping into a new one may be cheaper, but plan for writes that arrive during the copy.

### Rewrite fewer files

* **If a batch touches few files, find them first.** Put the batch's customer IDs in a table and join to it, instead of listing thousands of IDs in the query. For Parquet, this reads only the customer ID column. In Athena, selecting [`"$path"`](https://repost.aws/knowledge-center/find-s3-source-file-athena-table-row) returns the files that contain matches, so you can rewrite only those. If any search query fails, stop, or you may record a deletion as complete without checking every file.
* **If it touches most files, skip the search.** Filter out every customer in the batch in one pass, and make that pass count by covering as many requests as the deletion budget allows.
* **To touch fewer files, sort by customer ID within larger partitions.** For 1 PB covering a year in 512 MB files, with 10 million customers active all year, a batch of 10,000 touches about 85% of files sorted within daily partitions, but about 6% within monthly ones. Queries for a single day would read more data, so test your main queries first.

## Delete without breaking pipelines

I'd be especially careful about updating rows in files while ingestion and ETL jobs are running. It's easy to corrupt or duplicate data this way: a rewrite can overwrite rows that just arrived, or a job can pick up both the old and new copies of a file.

**Protect:** compute budgets, S3 request capacity, and the pipelines that read and write the same files.

**Watch:** bytes and files read per run, run time against the batch window, S3 `503` errors, and for Iceberg and Delta Lake tables, commit conflicts and the number of delete files waiting for compaction.

**Avoid throttling:** cap how many requests the job makes at once, and ramp up gradually. S3 limits requests, not bytes, so rewriting many small files can cause temporary `503 Slow Down` errors, including for ingestion jobs on the same prefixes. Each partitioned prefix supports at least [3,500 writes or 11,000 reads per second](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html).

### Plain files

For Parquet, CSV, or JSON files without a table format, the simplest approach is to replace each file one for one. Write the new version to a staging location that no table reads, check it, then copy it over the original using S3's [`If-Match`](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) condition with the ETag from when you read the original, so the copy fails if the file has changed since. If it does, re-read the file and try again. If no rows remain, delete the file instead, with the [same condition](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-deletes.html). This avoids duplicate rows and leaves newly arrived files alone. Set the storage class, encryption, and permissions explicitly, since [the copy may not keep the original's](https://docs.aws.amazon.com/AmazonS3/latest/API/API_CopyObject.html).

![Timeline of a delete job reading version 1 of a file, then an ingestion job adding rows as version 2. Without a condition, the delete job overwrites version 2 with a cleaned copy of version 1, losing the new rows. With If-Match, that write is rejected, and the job reads version 2 and tries again](/images/20261228_ConcurrentWriteLostDuringRewrite.svg)

`If-Match` catches files that changed, but not a bug in your rewrite or the wrong customer in a batch. Keep the originals until you've checked the results, using S3 versioning or a restricted backup copy, and expire them within your deletion budget. If you have to restore a file, use `If-Match` again so you don't erase newer writes, then rerun the deletion.

Run the job in a quiet period, since queries can fail if a file is replaced while they're reading it.

Merge or sort files as a separate job, since S3 can't swap several files at once. Pause writers to the partition, write a complete copy to a new location, check it, then point the partition to it in the AWS Glue Data Catalog. Delete the old files once running queries finish. For Athena tables that use partition projection, or jobs that read S3 paths directly, pause readers and writers, then replace the files in place.

Stop pipelines from overwriting files with older data, or they can [bring the rows back]({% post_url 2026-08-30-mitigating-personal-data-resurrection %}). If files change constantly, consider moving to Iceberg or Delta Lake, which detect these conflicts for you.

Rewriting can also change the rows you keep. By default, Spark [trims whitespace in CSV](https://spark.apache.org/docs/latest/sql-data-sources-csv.html), drops null fields in JSON, and [writes Parquet timestamps as INT96](https://spark.apache.org/docs/latest/sql-data-sources-parquet.html#configuration). Before replacing files, compare the schema and surviving values, and check that the row count dropped only by the rows you deleted.

### Iceberg and Delta Lake

Run one set-based delete per table in each batch window. For Iceberg:

```sql
DELETE FROM lake.order_events
WHERE customer_id IN (SELECT customer_id FROM lake.deletion_batch);
```

Open-source Delta Lake doesn't support `IN` subqueries in `DELETE`, so use `MERGE`:

```sql
MERGE INTO lake.order_events t
USING (SELECT DISTINCT customer_id FROM lake.deletion_batch) d
ON t.customer_id = d.customer_id
WHEN MATCHED THEN DELETE;
```

Copy-on-write deletes rewrite the affected files immediately. Merge-on-read deletes, set with Iceberg's [`write.delete.mode`](https://iceberg.apache.org/docs/latest/configuration/) or Delta Lake's [deletion vectors](https://docs.delta.io/latest/delta-deletion-vectors.html), write small files that mark which rows to skip, which makes the delete cheaper but leaves the data in the original files. Athena [always uses merge-on-read](https://docs.aws.amazon.com/athena/latest/ug/querying-iceberg-updating-iceberg-table-data.html) for Iceberg, whatever the table settings say, and [can't delete from Delta Lake tables](https://docs.aws.amazon.com/athena/latest/ug/delta-lake-tables.html).

With merge-on-read, you can run deletes often and compact less often, but reads slow down while delete files build up. The time between compactions, plus the time old files are kept, must fit your deadline. If old files are kept for 15 days, compacting every two weeks can take 29 days, so compact weekly or shorten how long they're kept.

Large deletes are also more likely to conflict with ingestion or compaction jobs committing to the same partitions, so split them by partition if conflicts become frequent.

## Purge what the delete leaves behind

Until you purge them, old copies still hold the deleted data, and they cost money. After a large rewrite, you're storing the old and new copies of the data until the old one expires, at about $700 a day per PB in S3 Standard at US East list prices, so remove it soon after checking the results.

### Iceberg and Delta Lake

Deleted rows stay readable in older snapshots, and with merge-on-read, in the original data files. Compact the affected files, expire old snapshots, and remove orphan files, using Iceberg's maintenance procedures or Delta Lake's `REORG TABLE ... APPLY (PURGE)` and `VACUUM`. Until then, anyone who reads the Parquet files directly instead of through the table format will still see the deleted rows, so restrict direct access to the bucket.

Check that compaction picks up every affected file. By default, Iceberg's [`rewrite_data_files`](https://iceberg.apache.org/docs/latest/spark-procedures/#rewrite_data_files) can skip files where less than 30% of rows are deleted, which is common for privacy deletions. Setting `delete-file-threshold` to `1` includes any file with deletes.

### S3 versions, replicas, and backups

This applies to plain files, and to Iceberg and Delta Lake tables stored in your own buckets. In a versioned bucket, overwriting an object, or deleting it without a version ID, keeps the old copy as a noncurrent version. Add a [lifecycle rule](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lifecycle-mgmt.html) that expires noncurrent versions within your budget, and restrict who can read them in the meantime.

[Replication doesn't copy](https://docs.aws.amazon.com/AmazonS3/latest/userguide/replication-what-is-isnot-replicated.html) lifecycle actions or deletes of specific versions, so purge replica buckets separately. Lifecycle rules can also run late, and they [skip](https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-expire-general-considerations.html) locked noncurrent versions and objects whose replication is pending or failed. Check [backup retention]({% post_url 2026-12-27-purging-deleted-data %}#set-a-separate-schedule-for-backups), Object Lock, and Glacier copies too, since each can delay a purge or make it more expensive.

## Check that it worked

1. **After the delete,** query for the batch's customer IDs in every table and location, including exports and derived tables. They should return no rows.
2. **For plain files,** confirm that staging and backup copies are gone, and any originals left behind by a merge.
3. **After the purge,** confirm that table snapshots, replaced data files, and object versions from before the delete are gone, including in replica buckets. A table query can return no rows while the original files are still readable in S3.

## Checklist

1. For each bucket or table, are files partitioned by customer ID, a hash of it, or something else?
2. If files are shared, what share of them does a typical batch touch, and how much data does each run rewrite?
3. Does the number of requests per run grow with the data?
4. Which pipelines write to the same files, and how are they kept from bringing deleted rows back?
5. Does compaction include files with only a few deleted rows?
6. When do old object versions and table snapshots expire, and does that fit the deletion deadline?
7. Who adds new tables to this process, and how would you [prove that a request was completed everywhere]({% post_url 2026-06-12-gaps-in-data-deletion-verification-auditability %})?
