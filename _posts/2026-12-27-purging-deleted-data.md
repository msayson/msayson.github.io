---
layout: post
title: "How to purge deleted personal data from databases and backups"
date: 2026-12-27 18:30:00 -0800
categories: privacy-engineering right-to-be-forgotten
excerpt: "Deleted customer data can remain in backups, logs, streams, and views. Here's how to purge it in DynamoDB, PostgreSQL, MySQL, and Redshift."
---

A `DELETE` that commits doesn't remove every copy of a customer's data. The rows can remain in streams, materialized views, transaction logs, and backups, and some are kept past a 30-day deadline by default.

In ["How to batch privacy deletions"]({% post_url 2026-12-26-batching-privacy-deletions %}), I covered how to delete rows without disrupting production. This post covers what to clear afterwards in DynamoDB, PostgreSQL, MySQL, and Redshift.

A **purge** is the follow-up step that removes what a delete leaves behind. It [counts toward your deletion budget]({% post_url 2026-12-13-delete-without-breaking-prod %}#decide-whether-the-purge-belongs-in-the-budget) if other teams could still read that data. This post is about removing readable and restorable copies. Vacuuming a table reclaims space, but doesn't guarantee that the data can't be recovered from the underlying storage.

The examples in this post use a 30-day deadline for live systems. That fits within CCPA's standard 45 days and the 30 days that California's Delete Act gives data brokers [starting January 1, 2027](https://cppa.ca.gov/regulations/pdf/data_broker_reg_delete_act_statute_eff_20270101.pdf). GDPR requires erasure ["without undue delay"](https://gdpr-info.eu/art-17-gdpr/), and a response [within one month](https://gdpr-info.eu/art-12-gdpr/). Backups may follow a [separate schedule](#set-a-separate-schedule-for-backups).

![Timeline of when each copy is gone: live rows are deleted and materialized views refreshed by day 14, including reruns, streams expire by day 21, checks and fixes finish by the day 30 deadline for live systems, and the last backup copy expires by day 44](/images/20261227_WhenEachCopyIsGone.svg)

Here's what to check in each engine:

<table class="table-small-bordered top-bottom-padded">
  <thead>
    <tr><th>Engine</th><th>Live-system follow-up</th><th>Backups to check</th><th>Default to watch for</th></tr>
  </thead>
  <tbody>
    <tr><td>DynamoDB</td><td>Expired TTL items, streams</td><td>Point-in-time recovery, on-demand backups</td><td>Point-in-time recovery keeps 35 days</td></tr>
    <tr><td>PostgreSQL</td><td>Materialized views, replication slots, replicas</td><td>Base backups, write-ahead log (WAL) archives, snapshots</td><td>WAL archives and <code>pg_dump</code> files don't expire on their own</td></tr>
    <tr><td>MySQL</td><td>Lagging and delayed replicas</td><td>Backups, binary logs, snapshots</td><td>Self-managed binary logs keep deleted rows for 30 days</td></tr>
    <tr><td>Redshift</td><td>Materialized views, derived tables</td><td>Automated and manual snapshots</td><td>Manual snapshots are kept indefinitely by default</td></tr>
  </tbody>
</table>

## Set a separate schedule for backups

A backup taken just before the delete still contains the data until that backup expires. Fitting that inside a 30-day deadline can leave too little history to recover from a problem found late, so align with your privacy and legal teams on whether backups can follow [their own schedule](#what-the-law-says-about-backups).

If they can, work out when the last copy expires:

> Last backup copy expires = latest day any copy in the database is cleared + longest backup retention

A practical starting point is to finish deleting from live systems by day 14, including reruns, and keep backups for 30 days. The last backup copy then expires by day 44, or about a month and a half after the request.

**Aim to refresh materialized views and derived tables by day 14.** Database backups can include the data stored in them, so a backup taken before the refresh can still contain deleted records. Refresh materialized views and derived tables that store personal data on a schedule, ideally weekly, rather than after each deletion. A weekly refresh clears anything deleted by day 7 in time. Refreshing every two weeks can still meet the 30-day live deadline, but backups may last up to two weeks longer. Anything cleared after day 14 pushes the last backup expiry back by the same number of days.

Ensure deletion workflows cover copies across regions and accounts, access to backups is restricted, and retention settings are configured to meet your privacy or legal team's guidelines including for backups managed by separate services such as AWS Backup, which have their own retention settings.

### Rerun deletions after a restore

Restoring a backup brings back data that may have been previously deleted. Finish rerunning recent deletion requests against the restored copy before opening access to other teams, production traffic, or downstream consumers:

> Rerun requests received since: backup creation time − longest time a live delete can take

If you restore to a point in time, use that time instead of the backup creation time.

Starting from the backup itself isn't enough. A request that arrived shortly before it may not have been processed yet, so the backup still contains that customer's data.

For example, if live deletes take up to 14 days and the backup was taken at time T, rerun every request received since T − 14 days, even if it's marked complete. Older requests should have finished before the backup was taken, so rerun only the ones that hadn't.

![Timeline of a backup taken at time T and restored later: every request received from T minus 14 days, the longest time a live delete can take, up to the restore must be rerun. An example request was still being deleted at time T, so its data is in the backup](/images/20261227_RequestsToRerunAfterRestore.svg)

After the rerun, refresh materialized views and rebuild derived tables in the restored copy, since they can bring back deleted records too.

**Keep the request log in one central system, not in each team's service.** Teams should be able to ask it to rerun requests for a restored data store from a given date, instead of each building their own log. A central log also isn't rolled back when a team restores its database. Keep requests in it for at least the longest backup retention any team uses plus the longest time a live delete can take, or 44 days here, plus time to finish a rerun.

Test how long the rerun takes, since restoring the oldest backup just before it expires adds that time to the 44 days.

### What the law says about backups

None of the sources below sets a number of days for backups, so the schedule in this post is an example, not a legal standard. This is not legal advice: ask your privacy or legal team what timelines and deletion methods are acceptable for your use cases.

In practice, these steps follow the general guidance:

* Give every backup a fixed expiry, restrict access, and use it only for recovery.
* After restoring a backup, [rerun deletion requests](#rerun-deletions-after-a-restore) that it may have undone, and finish before anyone uses the restored copy.
* Align on allowed retention periods with your legal team, and document why you need them. If a contract or policy counts backups toward a shorter deadline, that deadline still applies.

These steps are based on:

* **CCPA and the Delete Act:** both the [CCPA](https://www.law.cornell.edu/regulations/california/11-CCR-7022) regulations and those for the state's [deletion platform (DROP)](https://cppa.ca.gov/regulations/pdf/data_broker_drop_reg_eff_20270101.pdf) let you delay deleting data in backups until the backup is restored to an active system, or accessed or used for a sale, disclosure, or commercial purpose. Live deletion is still due within [45 days](https://cppa.ca.gov/regulations/pdf/20270101_ccpa_statute.pdf), which can be extended once by another 45 with notice, or [30 days](https://cppa.ca.gov/regulations/pdf/data_broker_reg_delete_act_statute_eff_20270101.pdf) for data brokers' DROP requests from 2027. Plan from when a DROP request is submitted, unless your legal team confirms a later start.
* **GDPR:** [Article 17](https://gdpr-info.eu/art-17-gdpr/) doesn't mention backups. A [2026 European Data Protection Board report](https://www.edpb.europa.eu/system/files/2026-02/edpb_cef-report_2025_right-to-erasure_en.pdf) says it "might not always be advisable" to modify or delete data in them, but that organizations should track erasure requests and apply them to restored systems as much as possible. The report is non-binding and doesn't create an exemption.
* **UK GDPR:** the regulator's [guidance](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/individual-rights/individual-rights/right-to-erasure/) says erasure covers backups too. Data that can't be overwritten immediately should be put "beyond use" until it's replaced on an established schedule.

## DynamoDB

**Purge:** the table itself doesn't need one after an explicit delete. Reads can be [eventually consistent](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.ReadConsistency.html), and GSI reads always are, so allow for a short delay before verifying.

Time to Live (TTL) is different. DynamoDB typically deletes expired items [within a few days](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html), but doesn't guarantee when, and they still appear in reads until then. The right expiry depends on:

* **When items are created,** as a general retention limit: expire them at least a week before the deadline. With a 30-day budget, 21 days is a reasonable default, while you should take care that updates don't continually extend TTLs after a deletion request. Items that expire this late also stay in backups for longer: with 30-day retention, until around day 54. Delete them directly by day 14 if you need to keep to the day 44 schedule.
* **In response to a deletion request:** use any time from now to a few days ahead. Deleting the item directly is more efficient, though, since setting a TTL costs a write of its own and you still have to wait for DynamoDB to delete the item later.

Either way, filter expired items out of reads, or use direct deletes if other teams can query the table without that filter. TTL skips items whose expiry is missing or in the wrong format, so check for leftovers before the deadline and delete any you find.

**Streams:** if the table has a stream, deleted items can be read from it for longer. You don't need a job to clear them, since records expire on their own. DynamoDB Streams has a fixed 24-hour retention period, but Kinesis Data Streams is configurable, so check that it fits the deletion budget:

> Longest stream retention = deletion deadline − latest day a delete can finish − time to verify and fix

With a 30-day deadline, deletes that finish by day 14, and [9 days reserved to verify and fix]({% post_url 2026-12-13-delete-without-breaking-prod %}#work-backwards-from-the-deadline), that's 7 days. Count from the delete rather than the request, since the delete's own stream record can contain the full item.

* **DynamoDB Streams** removes records [after 24 hours](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Streams.html), so allow one extra day in the budget. If consumers don't need the old values, use the `KEYS_ONLY` or `NEW_IMAGE` view type so that a delete doesn't write the full item to the stream. Changing the type means creating a new stream.
* **Kinesis Data Streams** keeps records for 24 hours by default, but [can be set to as long as 365 days](https://docs.aws.amazon.com/streams/latest/dev/kinesis-extended-retention.html). Check for streams set above your limit, and lower them.
* **Stream archives and failure queues** don't follow the stream's retention. If they store full records, such as in S3 or SQS, give them their own expiry within the same limit.

Stream retention only clears the stream. Each consumer needs its own deletion logic for the data it stores, plus periodic backfills to delete data that arrives after it has already processed a deletion request. Checking incoming data against a central deletion list also helps [keep deleted records from being recreated]({% post_url 2026-08-30-mitigating-personal-data-resurrection %}).

**Backups:** point-in-time recovery keeps [35 days of history by default](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Point-in-time-recovery.html), which outlasts the 30-day backup schedule above. Reduce it to 30 days or less, so that these backups expire on schedule by default and only restores need extra deletion logic. For global tables, set point-in-time recovery separately in each region, since [replicas don't share the setting](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/V2globaltables_HowItWorks.html). On-demand backups don't follow that setting: give them their own expiry, such as through AWS Backup, or delete them. Deleting a table that has point-in-time recovery enabled also [creates a system backup that's kept for 35 days](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/PointInTimeRecovery_Howitworks.html), slightly longer than the schedule above. If you restore it, [rerun deletions](#rerun-deletions-after-a-restore) as you would for any other backup.

## PostgreSQL

**Purge:** new queries stop seeing deleted rows once the delete commits, or once it's replayed on a replica. You don't need to wait for vacuum to call the data inaccessible, but you do need to:

* Limit how long transactions can stay open, since an old one can keep reading deleted rows and prevent vacuum from removing them. End idle ones automatically by setting [`idle_in_transaction_session_timeout`](https://www.postgresql.org/docs/current/runtime-config-client.html) for each application role, and alert on active ones that run for hours. You don't need to check for them on every deletion request.
* Alert on replication slots that fall behind. A slot is a bookmark that tells Postgres which changes a replica or change data capture tool still needs. If that consumer stops reading, Postgres [keeps every change since then by default](https://www.postgresql.org/docs/current/runtime-config-replication.html), which can include deleted customers' data. On AWS, set a CloudWatch alarm on `OldestReplicationSlotLag`, available for both [RDS](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-metrics.html) and [Aurora](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.AuroraMonitoring.Metrics.html). When it fires, fix the consumer, or drop the slot if nothing uses it anymore.
* Refresh [materialized views](https://www.postgresql.org/docs/current/rules-materializedviews.html), which keep serving old data until you do. Do this [by day 14](#set-a-separate-schedule-for-backups), so that later backups don't include it.
* Confirm that every replica serving reads has caught up, including those feeding analytics. On AWS, set a CloudWatch alarm on [`ReplicaLag`](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-metrics.html) for RDS read replicas, or [`AuroraReplicaLag`](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.AuroraMonitoring.Metrics.html) for Aurora replicas.

Tune vacuum to keep the table healthy. By default, autovacuum waits until roughly 20% of a table's rows are dead, up to [100 million rows in Postgres 18 and later](https://www.postgresql.org/docs/18/runtime-config-vacuum.html). Lower `autovacuum_vacuum_scale_factor` on large tables with frequent deletes.

**Backups:** base backups taken before the delete contain the rows, and [archived WAL](https://www.postgresql.org/docs/current/continuous-archiving.html) can too, so both need to expire. Postgres doesn't do this for you: set the retention in your backup tool, and look for old `pg_dump` files. On Amazon RDS, automated backups can be kept for [up to 35 days](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_WorkingWithAutomatedBackups.BackupRetention.html), so set them to 30 days or less to match the schedule above. [Manual snapshots never expire](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_CreateSnapshot.html) unless you delete them.

## MySQL

**Purge:** InnoDB marks a row as deleted, then [physically removes it in the background](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/innodb-multi-versioning.html). New transactions won't return it in the meantime. As in Postgres, a long-running transaction can still read the old version and hold up the purge, so alert on those rather than checking for each request.

Before calling a request done, confirm that every replica serving reads has applied the delete. Include those feeding analytics, and any [delayed replicas](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/replication-delayed.html), which apply changes late on purpose. On AWS, set a CloudWatch alarm on [`ReplicaLag`](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-metrics.html) for RDS read replicas, [`AuroraReplicaLag`](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.AuroraMonitoring.Metrics.html) for replicas within an Aurora cluster, or `AuroraBinlogReplicaLag` for Aurora clusters that replicate through binary logs.

**Backups:** full backups and binary logs both need to expire. With row-based logging, MySQL 8.4 records [every column of a deleted row by default, and keeps binary logs for 30 days](https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/replication-options-binary-log.html). A row deleted on day 14 can stay in the logs until day 44, which matches a 30-day backup schedule. Expired logs are only removed when the server starts or flushes its logs, so check that old files are actually gone. If you keep backups for less time, lower `binlog_expire_logs_seconds` too, but not below what replicas, change data capture, or point-in-time recovery need. If other teams can read the logs directly, retention needs to fit the deletion budget instead.

Amazon RDS [removes binary logs as soon as it can by default](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/mysql-stored-proc-configuring.html), and keeps them for at most 7 days if you raise `binlog retention hours`. Aurora MySQL usually removes them within a day by default, but [allows up to 90 days](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/mysql-stored-proc-configuring.html), so check for clusters set above your backup schedule. RDS automated backups and manual snapshots work the same way as [for PostgreSQL](#postgresql).

## Redshift

**Purge:** deleted rows stay on disk until they're vacuumed, but new queries don't return them. Other copies are the bigger risk: [materialized views](https://docs.aws.amazon.com/redshift/latest/dg/materialized-view-overview.html) that haven't been refreshed, derived tables, and files unloaded to S3. Include all of these in the budget, and refresh views and derived tables [by day 14](#set-a-separate-schedule-for-backups), so that later snapshots don't include the old data.

If your policy also sets a deadline for clearing deleted rows from table storage, don't rely on the background vacuum, which [pauses under high load](https://docs.aws.amazon.com/redshift/latest/dg/t_Reclaiming_storage_space202.html). Instead:

1. **Refresh dependent materialized views.** Vacuum [keeps deleted rows that out-of-date views still need](https://docs.aws.amazon.com/redshift/latest/dg/r_VACUUM_command.html). You can use `FORCE` instead if you can accept a full recompute of those views.
2. **Run `VACUUM DELETE ONLY` with `TO 100 PERCENT`.** The default can leave up to 5% of the remaining rows marked for deletion.
3. **Check the result.** Compare `reclaimed_rows` with `reclaimable_rows` in [`SYS_VACUUM_HISTORY`](https://docs.aws.amazon.com/redshift/latest/dg/SYS_VACUUM_HISTORY.html), where regular users can see vacuums they ran. To estimate all deleted rows still stored, compare `tbl_rows` with `estimated_visible_rows` in [`SVV_TABLE_INFO`](https://docs.aws.amazon.com/redshift/latest/dg/r_SVV_TABLE_INFO.html), which needs a superuser or a `SELECT` grant.
4. **Rebuild the table if deleted rows remain.** `TO 100 PERCENT` should clear them all, but [Wealthfront found](https://eng.wealthfront.com/?p=4175) that repeated vacuums reclaimed little space when deleted and live rows were interleaved.

**Backups:** manual snapshots are [kept indefinitely by default](https://docs.aws.amazon.com/redshift/latest/mgmt/working-with-snapshots.html), even after the cluster is deleted. Set a default retention period for new ones, and fix or delete those you already have. Automated snapshots are kept for one day by default and up to 35 days, so if you raise that, stay at 30 days or less. Redshift Serverless recovery points are kept [for 24 hours](https://docs.aws.amazon.com/redshift/latest/mgmt/serverless-snapshots-recovery-points.html). Snapshots copied to another region have their own retention settings.

## Checklist for each data store

1. After the delete, what could other teams still read, and when is it removed?
2. Do all backups, logs, and snapshots expire on the schedule agreed with your privacy and legal teams, including copies in other regions and accounts?
3. How long do streams keep deleted data, and does each consumer delete its own copies?
4. Are long-running transactions limited or alerted on, and could a lagging replica or materialized view still return deleted rows?
5. After a restore, are deletion requests rerun from the backup or restore point minus the longest time a live delete can take, before anyone can use the restored copy?

## Posts in this series

1. [Why data deletion is still an unsolved infrastructure problem]({% post_url 2026-05-30-why-data-deletion-is-still-unsolved %})
2. [Why deletion means different things in different systems]({% post_url 2026-06-03-why-deletion-means-different-things %})
3. [Gaps in data deletion verification and auditability]({% post_url 2026-06-12-gaps-in-data-deletion-verification-auditability %})
4. [Deletion is not always deletion: retention exceptions and competing obligations]({% post_url 2026-06-20-deletion-is-not-always-deletion %})
5. [Deleted and back again: mitigating unintended data resurrection]({% post_url 2026-08-30-mitigating-personal-data-resurrection %})
6. [Model a deletion graph, but don't execute it]({% post_url 2026-09-26-modeling-the-deletion-graph %})
7. [Delete without breaking prod: when to stop deleting live and start scheduling]({% post_url 2026-12-13-delete-without-breaking-prod %})
8. [How to batch privacy deletions in DynamoDB, PostgreSQL, MySQL, and Redshift]({% post_url 2026-12-26-batching-privacy-deletions %})
9. (Current post) How to purge deleted personal data from databases and backups
