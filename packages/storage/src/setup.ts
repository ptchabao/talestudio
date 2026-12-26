import { CreateBucketCommand, HeadBucketCommand, PutBucketCorsCommand, PutBucketLifecycleConfigurationCommand } from "@aws-sdk/client-s3";
import { BUCKET, s3 } from "./index";

/** Creates the bucket on a self-hosted S3 (idempotent), with the lifecycle and CORS rules of infra/terraform/storage.tf. */
try {
  await s3.send(new HeadBucketCommand({ Bucket: BUCKET }));
} catch (err) {
  if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw err;
  await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
}

const optional = (what: string, run: Promise<unknown>) => run.then(() => console.log(`[storage] ${what} set`), (err: Error) => console.warn(`[storage] ${what} not supported: ${err.message}`));
await optional(
  "lifecycle",
  s3.send(
    new PutBucketLifecycleConfigurationCommand({
      Bucket: BUCKET,
      LifecycleConfiguration: {
        Rules: [7, 14].map((days) => ({ ID: `raw-${days}d`, Status: "Enabled" as const, Filter: { And: { Prefix: "raw/", Tags: [{ Key: "retention", Value: String(days) }] } }, Expiration: { Days: days } })),
      },
    }),
  ),
);
await optional(
  "cors",
  s3.send(new PutBucketCorsCommand({ Bucket: BUCKET, CORSConfiguration: { CORSRules: [{ AllowedOrigins: [process.env.NEXT_PUBLIC_APP_URL ?? "*"], AllowedMethods: ["GET", "HEAD", "PUT"], AllowedHeaders: ["*"] }] } })),
);
console.log(`[storage] bucket ${BUCKET} ready`);
