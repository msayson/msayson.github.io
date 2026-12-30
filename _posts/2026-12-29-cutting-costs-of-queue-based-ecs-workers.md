---
layout: post
title: "How to cut the cost of queue-based ECS workers by 78%"
date: 2026-12-29 15:00:00 -0800
categories: aws
excerpt: "In a simple SQS worker, publishing metrics can cost several times more than the compute. Here's how buffering metrics, processing messages concurrently, and scaling to zero can cut AWS bills by 78%."
---

A simple queue worker receives a message, processes it, publishes custom CloudWatch metrics, deletes the message, and repeats. It works, but when scaled to a million messages a day, I've seen the cost of publishing those metrics balloon to over three times the container compute costs.

This post covers the top design choices that influence cost and throughput, with sample code hosted in [this queue processing service template](https://github.com/msayson/queue_processing_service_template), which runs Kotlin workers on ECS Fargate. In the example below, they cut the monthly bill from about $482 to $104, or 78%.

## Where the savings come from

These are modeled costs, not a measured bill. The example is a service that:

* Receives 1 million messages a day, spread evenly over 8 busy hours.
* Spends 200 ms per message, almost all of it waiting on other services.
* Runs on Fargate tasks with 0.25 vCPU and 0.5 GB of memory, behind two NAT gateways.

The starting point handles one message at a time and makes one CloudWatch call per message. With 40 ms of SQS and CloudWatch calls, each message takes 240 ms, so keeping up takes 9 tasks, which run all day. Each row adds one change to the row above:

<table class="table-small-bordered">
  <thead>
    <tr><th>Monthly cost</th><th>Total</th><th>Compute</th><th>Metric calls</th><th>SQS</th><th>NAT</th></tr>
  </thead>
  <tbody>
    <tr><td>Starting point</td><td><strong>$482</strong></td><td>$81</td><td>$304</td><td>$24</td><td>$73</td></tr>
    <tr><td>Buffer metrics</td><td><strong>$184</strong></td><td>$81</td><td>$5</td><td>$24</td><td>$73</td></tr>
    <tr><td>Process on concurrent threads</td><td><strong>$117</strong></td><td>$18</td><td>$1</td><td>$24</td><td>$73</td></tr>
    <tr><td>Switch to ARM</td><td><strong>$113</strong></td><td>$14</td><td>$1</td><td>$24</td><td>$73</td></tr>
    <tr><td>Scale to zero (9 hours a day)</td><td><strong>$104</strong></td><td>$5</td><td>$1</td><td>$24</td><td>$73</td></tr>
  </tbody>
</table>

Prices are US East (N. Virginia) list prices in December 2026, before free tiers. I left out logs, metric storage, Container Insights, and data transfer. I assumed one message per SQS receive; full batches of 10 would cut SQS to about $13. Figures are rounded, so rows may not add up exactly.

Your savings depend on volume. At 10,000 messages a day, the same changes save only about 10%, because the NAT gateways are most of the bill.

## Buffer metrics and send them in batches

CloudWatch charges [$0.01 per 1,000 `PutMetricData` requests](https://aws.amazon.com/cloudwatch/pricing/), and [each request can hold up to 1,000 metrics](https://docs.aws.amazon.com/AmazonCloudWatch/latest/APIReference/API_PutMetricData.html). Sending one request per message pays full price for a nearly empty request, and makes the worker wait on a network call that has nothing to do with the message.

Instead, the template adds each measurement to an in-memory queue, and a background thread sends them every 15 seconds ([full code here](https://github.com/msayson/queue_processing_service_template/blob/main/service/src/main/kotlin/com/template/queue/MetricsPublisher.kt)).

```kotlin
val cloudWatchClient = CloudWatchClient { region = "us-east-1" }
val buffer = ArrayBlockingQueue<MetricDatum>(100_000)
val droppedCount = AtomicLong()

// Workers call this for each metric: never waits on the network
fun bufferMetric(metric: MetricDatum) {
    if (!buffer.offer(metric)) {
        // In production, periodically report dropped counter
        droppedCount.incrementAndGet()
    }
}

// A background thread calls this every 15 seconds
suspend fun sendBufferedMetrics() {
    while (buffer.isNotEmpty()) {
        val batch = mutableListOf<MetricDatum>()
        buffer.drainTo(batch, 1_000) // CloudWatch's limit per request
        cloudWatchClient.putMetricData {
            namespace = "QueueProcessingService"
            metricData = batch
        }
    }
}
```

With two metrics per message, one batched CloudWatch API request covers 500 messages. A quieter task sends at most four requests a minute, and an idle one sends none.

A few details make this safe to run:

* **Limit the buffer, and drop metrics when it's full.** `offer` returns immediately instead of blocking, so a CloudWatch outage can't stall message processing or use up all the memory. The template logs how many metrics it dropped. Its default limit of 100,000 metrics holds about 50,000 messages' worth, or 15 seconds at 3,300 messages per second.
* **Record the time when the event happens.** Otherwise, up to 15 seconds of activity would appear to happen at once.
* **Catch every error in the background job.** With Java's `ScheduledExecutorService`, one uncaught exception silently cancels all future runs.
* **Keep individual values.** You generally can't get percentiles such as p99 from pre-aggregated statistic sets. If you outgrow 1,000 metrics per request, `Values` and `Counts` arrays pack in more data and still support percentiles.
* **Don't use message or customer IDs as dimensions.** CloudWatch bills each unique combination of dimensions as a separate metric, which can cost far more than the requests.
* **Flush on shutdown.** Otherwise every deployment and scale-in loses the last few seconds of metrics.

The tradeoff is that a crash loses up to about 15 seconds of metrics, and a batch that still fails after the SDK's retries is discarded. That's usually fine for operational metrics, but not for billing or audit records.

If you'd rather not manage a buffer, the [embedded metric format](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Embedded_Metric_Format.html) lets you publish metrics as log lines. You pay for log ingestion and storage instead of requests, and custom metric charges still apply.

## Process many messages in each task

A worker that handles one message at a time spends most of its time waiting on databases and APIs while you pay for idle CPU.

Each template task runs four pollers. Each poller receives up to 10 messages and processes them concurrently, allowing each task to work on 40 messages at once. Simplified from the [full version](https://github.com/msayson/queue_processing_service_template/blob/main/service/src/main/kotlin/com/template/queue/QueuePoller.kt):

```kotlin
val sqsClient = SqsClient { region = "us-east-1" }
val logger = KotlinLogging.logger {}

// Each poller calls this in a loop
suspend fun pollOnce(sourceQueueUrl: String, processMessage: suspend (Message) -> Unit) {
    val response = sqsClient.receiveMessage {
        queueUrl = sourceQueueUrl
        maxNumberOfMessages = 10
        waitTimeSeconds = 20
    }

    coroutineScope {
        response.messages.orEmpty().map { message ->
            async {
                try {
                    processMessage(message)
                    sqsClient.deleteMessage {
                        queueUrl = sourceQueueUrl
                        receiptHandle = message.receiptHandle
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    // Caught here so one failure doesn't cancel the other messages.
                    // The message isn't deleted, so SQS will deliver it again.
                    logger.error(e) { "Failed to process message: ${message.messageId}" }
                }
            }
        }.awaitAll()
    }
}
```

Working on 40 messages at once instead of one means a task can, in theory, handle 40 times as many: over 160 per second instead of about 4. CPU, memory, or a downstream service will usually limit you sooner, so the example allows two tasks for its 35 messages per second. Load test with your own messages to find your real number.

Deleting each message as soon as it succeeds means that one failure doesn't cause the other messages to be processed again.

Compute drops from $81 to $18, at about $9 per task, and metric calls drop from $5 to $1 because fewer tasks are sending batches.

Watch for these limits:

* **Slow messages hold up their batch.** A poller doesn't receive more messages until its whole batch finishes, so one 30-second message leaves up to nine slots empty. Having several pollers helps. If processing times vary widely, refill each slot as it frees up.
* **Slow messages can be processed twice.** Set the queue's visibility timeout longer than your slowest message takes, with margin for retries and deletion. Otherwise, another worker may receive the message while the first is still processing it. The template uses five minutes.
* **CPU-heavy work won't speed up.** It needs more vCPU, not more concurrency.
* **Downstream services see the total.** Ten tasks can make 400 calls at once, so check connection pools and rate limits.

We can configure max running tasks, per-task concurrency via thread counts, and wait periods between messages to rate-limit ourselves and protect downstream services.

## Scale on backlog, and down to zero

CPU usage is a poor scaling signal for workers that mostly wait: a queue can be hours behind while CPU looks idle. The template scales on messages waiting per task instead, and shuts down completely after 10 quiet minutes.

Scaling to and from zero has some traps:

* **Count messages in progress before shutting down.** Messages being processed aren't "visible" in SQS, so a queue can look empty while tasks are still busy. Check that visible and in-flight messages add up to zero.
* **Handle zero tasks explicitly.** Backlog per task is undefined when there are no tasks. If messages are waiting and nothing is running, the template reports a value just above the target, which starts the service.
* **Count tasks that are still starting.** Otherwise the metric keeps asking for more tasks while the first ones start up, and you overshoot. The template uses the larger of the running and desired task counts.

Set the target from how long messages can wait:

```
target backlog per task = messages per second per task × acceptable wait in seconds
```

The template's default target backlog per task of 100 works for slower messages but would overscale for many low-latency workflows where each task can often process hundreds to thousands of messages per second across concurrent threads. Tune based on measured latencies for your use workflow.

Starting from zero usually takes a few minutes, since CloudWatch has to notice the backlog before ECS can start a task. If that's too slow, keep one task running. On ARM, an always-running task this size costs about $7 a month.

## Shut down without wasting work

The more often you scale in, the more often tasks are stopped mid-message. Interrupted messages wait for their visibility timeout, then get processed again, so you pay for them twice.

When ECS asks a task to stop, the template:

1. Stops receiving new messages, and waits up to 90 seconds for current ones to finish.
2. Spends up to 20 seconds sending the remaining metrics.
3. Flushes logs and exits, within Fargate's 120-second limit.

Set `stopTimeout` to 120 seconds in your container definition, as the template does. The default is 30 seconds, which would cut these steps short.

If your messages can take longer than 90 seconds, save progress as you go or use [task scale-in protection](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-scale-in-protection.html). Standard SQS queues can deliver a message more than once anyway, so make processing safe to repeat.

## Smaller changes that add up

* **Use ARM.** Fargate on Graviton costs [20% less](https://aws.amazon.com/fargate/pricing/) per vCPU and GB than x86. For most JVM services, it only takes an ARM base image and a task definition setting, but check native dependencies first. The saving looks small here because concurrency had already reduced compute costs. ARM can make a bigger difference for services running many tasks, particularly when they are CPU-bound.
* **Use long polling.** With a 20-second wait, four idle pollers make about 12 requests a minute. Without it, an idle worker calls SQS as fast as its loop runs.
* **Log per-message details at debug level.** CloudWatch Logs costs $0.50 per GB ingested. At a million messages a day, 1 KB of logs per message adds about $15 a month. Set a retention period too, since log groups keep data forever by default.
* **Add an S3 gateway endpoint.** It's free, and ECR stores image layers in S3, so image downloads skip NAT data charges. This matters more when you scale to zero, because tasks start more often.
* **Question each NAT gateway.** Each costs about $37 a month even when idle, and together they're 70% of the example bill after the other changes. Share gateways across services where you can, and consider using just one in development, as the template does. In production, a second gateway keeps you running if an availability zone fails. At low volumes, this can save more than any code change.

## What I'd improve next

The template leaves some savings on the table:

* **Delete messages in batches.** It batches receives but deletes one message at a time, so 10 messages take 11 requests. [`DeleteMessageBatch`](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_DeleteMessageBatch.html) would take 2, or 82% fewer. Check each response for messages that failed to delete. Long polling returns as soon as any message is available, so batches only fill up when there's a backlog.
* **Run on Fargate Spot.** It costs [up to 70% less](https://aws.amazon.com/fargate/pricing/), and tasks get a [two-minute warning](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-capacity-providers.html) before they're stopped, which the shutdown steps above already fit. Capacity isn't guaranteed, so keep some regular Fargate tasks if delays matter.
* **Back off after repeated errors.** If receiving fails instantly, such as after a permissions change, the polling loop retries immediately and writes an error log each time.
* **Try the free task count metric.** ECS now publishes [`LiveTaskCount`](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service_utilization.html) at no cost, which could remove the need for Container Insights. It doesn't count tasks that are still pending, so test that scaling doesn't overshoot.

## Where to start

1. **Look at your bill by usage type.** In Cost Explorer, filter to CloudWatch and look for `CW:Requests`. If it's significant, buffer metrics first: it's a small code change, and it was 79% of the savings here.
2. **Compare CPU usage with backlog.** If CPU is low while messages wait, add concurrency before adding tasks.
3. **Check how many hours a day the queue is empty.** If it's most of them, scale to zero.
4. **Then look at fixed costs,** such as NAT gateways, which may be most of what's left.

Measure cost per million successfully processed messages before and after each change, so you can tell real savings from a quiet week.
