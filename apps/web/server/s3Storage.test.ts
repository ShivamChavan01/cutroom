import { describe, expect, it } from "vitest";
import { presign, s3ConfigFromEnv, signHeaders, uriEncode } from "./s3Storage";

// Examples from the AWS Signature Version 4 documentation for Amazon S3.
const aws = {
  host: "examplebucket.s3.amazonaws.com",
  region: "us-east-1",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  date: new Date(Date.UTC(2013, 4, 24)),
};

describe("S3 request signing", () => {
  it("matches the documented presigned URL", () => {
    const url = new URL(presign({ ...aws, method: "GET", path: "/test.txt", expiresSeconds: 86400 }));
    expect(url.searchParams.get("X-Amz-Signature")).toBe("aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
    expect(url.searchParams.get("X-Amz-Credential")).toBe("AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request");
  });

  it("matches the documented header-signed GET", () => {
    const headers = signHeaders({
      ...aws, method: "GET", path: "/test.txt", headers: { Range: "bytes=0-9" },
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
      "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
      "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  it("encodes keys the way S3 expects", () => {
    expect(uriEncode("a b/c(d)!*'", true)).toBe("a%20b/c%28d%29%21%2A%27");
    expect(uriEncode("video/mp4")).toBe("video%2Fmp4");
  });

  it("reads storage settings and the region from a B2 endpoint", () => {
    expect(s3ConfigFromEnv({})).toBeNull();
    expect(s3ConfigFromEnv({
      SHARE_S3_ENDPOINT: "https://s3.us-east-005.backblazeb2.com", SHARE_S3_BUCKET: "b",
      SHARE_S3_ACCESS_KEY_ID: "id", SHARE_S3_SECRET_ACCESS_KEY: "secret",
    })).toMatchObject({ region: "us-east-005", bucket: "b" });
  });
});
